/*
 * Licensed to the Apache Software Foundation (ASF) under one or more
 * contributor license agreements.  See the NOTICE file distributed with
 * this work for additional information regarding copyright ownership.
 * The ASF licenses this file to You under the Apache License, Version 2.0
 * (the "License"); you may not use this file except in compliance with
 * the License.  You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * Elasticsearch 日志检索页的状态。
 *
 * 一个数据源一次只跑一条查询：换数据源先清空上一批结果再读（级联清空），
 * 翻页沿用当前条件，重新检索则把页码归 1 并作废上一批串联结果——串联结果只
 * 对产生它的那批日志成立。
 *
 * 检索不可达不是异常：服务端以 200 返回 `reachable: false` 和一句原因，页面
 * 显示横幅而不是清空页面；只有请求本身非法（语法、窗口、分页）才是错误。
 */

import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import type { EsLogQueryContext, EsLogQueryFilter, EsLogQueryMode, SavedEsLogQuery } from '@skywalking-horizon-ui/api-client';
import {
  bff,
  BffApiError,
  describeApiError,
  type EsLogRow,
  type EsLogSearchRequest,
  type EsLogSearchResponse,
  type EsLogSourceSummary,
  type EsLogTraceLinkResponse,
} from '@/api/client';

export const PAGE_SIZES = [50, 100, 200] as const;

/** 时间窗预设，单位分钟；`10080` 分钟正好是服务端 7 天上限。
 *  label 沿用顶栏时间范围已有的文案键，两个入口的窗口名称保持一致。 */
export const WINDOW_PRESETS = [
  { minutes: 15, label: 'Last 15 minutes' },
  { minutes: 60, label: 'Last 1 hour' },
  { minutes: 360, label: 'Last 6 hours' },
  { minutes: 1440, label: 'Last 24 hours' },
  { minutes: 10_080, label: 'Last 7 days' },
] as const;

/** 字段侧栏的一行：这一页里有多少条日志带有该字段。 */
export interface FieldStat {
  key: string;
  rows: number;
}

/** 可以点进查询框的字段名：SLS 子集语法里不带引号即可写的键。 */
const QUERYABLE_FIELD = /^[A-Za-z0-9_.@-]+$/;

function toMs(value: string | null): number | undefined {
  if (!value) return undefined;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : undefined;
}

function localMinute(ms: number): string {
  const date = new Date(ms);
  return new Date(ms - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function isCancelled(err: unknown): boolean {
  return err instanceof BffApiError && err.cancelled === true;
}

function errorField(err: unknown, key: 'position' | 'code'): unknown {
  if (!(err instanceof BffApiError) || typeof err.body !== 'object' || err.body === null) return undefined;
  return (err.body as Record<string, unknown>)[key];
}

/** 这一页里出现过的顶层字段，按覆盖行数降序——不是索引的完整字段表。 */
export function fieldStatsOf(logs: EsLogRow[]): FieldStat[] {
  const counts = new Map<string, number>();
  for (const row of logs) {
    for (const [key, value] of Object.entries(row.fields)) {
      if (value === null || value === undefined || value === '') continue;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return [...counts].map(([key, rows]) => ({ key, rows }))
    .sort((a, b) => b.rows - a.rows || a.key.localeCompare(b.key));
}

export function useLogSearch() {
  /* ── 数据源 ──────────────────────────────────────────────────────── */
  const sources = ref<EsLogSourceSummary[]>([]);
  const sourcesLoading = ref(true);
  const sourcesError = ref('');
  const sourceId = ref('');

  /* ── 检索条件 ────────────────────────────────────────────────────── */
  const query = ref('');
  const mode = ref<EsLogQueryMode>('sls');
  const filters = shallowRef<EsLogQueryFilter[]>([]);
  const windowMinutes = ref(60);
  const customRange = ref(false);
  const customStart = ref<string | null>(null);
  const customEnd = ref<string | null>(null);
  const sort = ref<'asc' | 'desc'>('desc');
  const pageSize = ref<number>(50);
  const page = ref(1);

  /* ── 结果 ────────────────────────────────────────────────────────── */
  const result = ref<EsLogSearchResponse | null>(null);
  const running = ref(false);
  const error = ref('');
  const errorPosition = ref<number | null>(null);
  const cursorExpired = ref(false);
  const ranOnce = ref(false);

  /* ── 串联 ────────────────────────────────────────────────────────── */
  const link = ref<EsLogTraceLinkResponse | null>(null);
  const linking = ref(false);
  const linkError = ref('');

  const applied = shallowRef<EsLogSearchRequest | null>(null);
  const appliedContext = computed<EsLogQueryContext | null>(() => {
    const request = applied.value;
    if (!request) return null;
    const { sourceId, query, mode, filters, startMs, endMs } = request;
    return { sourceId, query, mode, filters, startMs, endMs };
  });
  const savedAbsolute = shallowRef<Extract<SavedEsLogQuery['time'], { kind: 'absolute' }>>();
  let searchController: AbortController | null = null;
  let linkController: AbortController | null = null;

  const canSearch = computed<boolean>(() => sourceId.value !== '' && !running.value);
  const hasMore = computed(() => {
    const data = result.value;
    return !!data?.reachable && data.hasNext && (data.paginationMode === 'offset' || !!data.nextCursor);
  });
  const hasPrevious = computed(() => result.value?.reachable === true && result.value.paginationMode === 'offset' && page.value > 1);
  const fields = computed<FieldStat[]>(() => fieldStatsOf(result.value?.logs ?? []));

  /** 自定义范围两端都能解析，且结束晚于开始；预设窗口永远成立。 */
  const rangeValid = computed<boolean>(() => {
    if (!customRange.value) return true;
    const start = savedAbsolute.value?.startMs ?? toMs(customStart.value);
    const end = savedAbsolute.value?.endMs ?? toMs(customEnd.value);
    return start !== undefined && end !== undefined && end > start;
  });

  function buildRequest(): EsLogSearchRequest {
    const endMs = customRange.value ? savedAbsolute.value?.endMs ?? toMs(customEnd.value) : Date.now();
    const startMs = customRange.value || endMs === undefined
      ? savedAbsolute.value?.startMs ?? toMs(customStart.value) : endMs - windowMinutes.value * 60_000;
    return {
      sourceId: sourceId.value,
      query: query.value.trim() || undefined,
      ...(mode.value === 'text' ? { mode: mode.value } : {}),
      ...(filters.value.length ? { filters: filters.value } : {}),
      page: 1,
      pageSize: pageSize.value,
      sort: sort.value,
      startMs,
      endMs,
    };
  }

  function resetLinkage(): void {
    linkController?.abort();
    linkController = null;
    linking.value = false;
    link.value = null;
    linkError.value = '';
  }

  async function readPage(request: EsLogSearchRequest): Promise<void> {
    searchController?.abort();
    const controller = new AbortController();
    searchController = controller;
    running.value = true;
    error.value = '';
    errorPosition.value = null;
    cursorExpired.value = false;
    result.value = null;
    resetLinkage();
    page.value = request.page ?? 1;
    try {
      const data = await bff.logSearch.search(request, controller.signal);
      if (controller.signal.aborted || searchController !== controller) return;
      page.value = data.page;
      result.value = data;
      ranOnce.value = true;
    } catch (err) {
      if (controller.signal.aborted || searchController !== controller || isCancelled(err)) return;
      ranOnce.value = true;
      cursorExpired.value = errorField(err, 'code') === 'LOG_CURSOR_EXPIRED';
      if (!cursorExpired.value) error.value = describeApiError(err);
      const position = errorField(err, 'position');
      errorPosition.value = typeof position === 'number' ? position : null;
    } finally {
      if (searchController === controller) running.value = false;
    }
  }

  async function run(): Promise<void> {
    if (!sourceId.value || !rangeValid.value) return;
    const request = buildRequest();
    applied.value = request;
    await readPage(request);
  }

  function nextPage(): void {
    if (!applied.value || !hasMore.value || running.value) return;
    const cursor = result.value?.nextCursor;
    void readPage({ ...applied.value, page: page.value + 1, ...(cursor ? { cursor } : {}) });
  }

  function previousPage(): void {
    if (!applied.value || !hasPrevious.value || running.value) return;
    void readPage({ ...applied.value, page: page.value - 1 });
  }

  function changePageSize(size: number): void {
    pageSize.value = size;
    if (!applied.value) return void run();
    const request = { ...applied.value, pageSize: size };
    applied.value = request;
    void readPage(request);
  }

  async function linkTraces(): Promise<void> {
    if (!result.value?.reachable || running.value || linking.value || link.value) return;
    const rowTraceIds = result.value.logs.map(({ traceId }) => traceId);
    if (!rowTraceIds.length) return;
    const controller = new AbortController();
    linkController = controller;
    linking.value = true;
    linkError.value = '';
    try {
      const data = await bff.logSearch.traceLink({ rowTraceIds }, controller.signal);
      if (controller.signal.aborted || linkController !== controller) return;
      link.value = data;
    } catch (err) {
      if (controller.signal.aborted || linkController !== controller || isCancelled(err)) return;
      linkError.value = describeApiError(err);
    } finally {
      if (linkController === controller) linking.value = false;
    }
  }

  let sourceController: AbortController | null = null;

  async function loadSources(): Promise<void> {
    sourceController?.abort();
    const controller = new AbortController();
    sourceController = controller;
    sourcesLoading.value = true;
    sourcesError.value = '';
    try {
      const list = await bff.logSearch.sources(controller.signal);
      if (controller.signal.aborted) return;
      sources.value = list.sources;
      if (!list.sources.some(({ id }) => id === sourceId.value)) sourceId.value = list.sources[0]?.id ?? '';
    } catch (err) {
      if (!controller.signal.aborted && !isCancelled(err)) sourcesError.value = describeApiError(err);
    } finally {
      if (sourceController === controller && !controller.signal.aborted) sourcesLoading.value = false;
    }
  }

  function clearSearch(): void {
    searchController?.abort();
    searchController = null;
    applied.value = null;
    running.value = false;
    result.value = null;
    ranOnce.value = false;
    error.value = '';
    errorPosition.value = null;
    cursorExpired.value = false;
    page.value = 1;
    resetLinkage();
  }

  // 条件一变立即撤下旧结果；仅切换数据源会自动重新检索。
  watch([customRange, customStart, customEnd], () => { savedAbsolute.value = undefined; }, { flush: 'sync' });
  watch([query, mode, filters, windowMinutes, customRange, customStart, customEnd, sort], clearSearch, { flush: 'sync' });
  watch(sourceId, (next) => {
    clearSearch();
    if (next) void run();
  }, { flush: 'sync' });

  onBeforeUnmount(() => {
    sourceController?.abort();
    searchController?.abort();
    linkController?.abort();
  });

  /** 把一个字段名补进查询框；不可直接键入的键（含空格、冒号等）原样返回 false。 */
  function appendField(key: string): boolean {
    if (mode.value !== 'sls' || !QUERYABLE_FIELD.test(key)) return false;
    const trimmed = query.value.trim();
    query.value = trimmed === '' ? `${key}:` : `${trimmed} ${key}:`;
    return true;
  }

  function captureView(): SavedEsLogQuery | null {
    if (!sourceId.value || !rangeValid.value) return null;
    const { startMs, endMs } = buildRequest();
    const time = customRange.value && startMs !== undefined && endMs !== undefined
      ? { kind: 'absolute' as const, startMs, endMs }
      : { kind: 'relative' as const, minutes: windowMinutes.value };
    return { sourceId: sourceId.value, mode: mode.value, query: query.value.trim(), filters: filters.value,
      time, sort: sort.value, pageSize: pageSize.value };
  }

  function applyView(view: SavedEsLogQuery): boolean {
    if (!sources.value.some(({ id }) => id === view.sourceId)) return false;
    mode.value = view.mode;
    query.value = view.query;
    filters.value = view.filters ?? [];
    sort.value = view.sort;
    pageSize.value = view.pageSize;
    customRange.value = view.time.kind === 'absolute';
    if (view.time.kind === 'relative') windowMinutes.value = view.time.minutes;
    else {
      customStart.value = localMinute(view.time.startMs);
      customEnd.value = localMinute(view.time.endMs);
      savedAbsolute.value = view.time;
    }
    if (sourceId.value === view.sourceId) void run();
    else sourceId.value = view.sourceId;
    return true;
  }

  return {
    sources, sourcesLoading, sourcesError, sourceId,
    query, mode, filters, windowMinutes, customRange, customStart, customEnd, sort, pageSize, page,
    result, appliedContext, running, error, errorPosition, cursorExpired, ranOnce,
    link, linking, linkError,
    canSearch, hasMore, hasPrevious, fields, rangeValid,
    run, cancel: clearSearch, nextPage, previousPage, changePageSize, linkTraces, loadSources, appendField, captureView, applyView,
  };
}
