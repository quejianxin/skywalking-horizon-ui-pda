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
 * ES 日志检索的编排：时间窗与分页归一到服务端上限，查询解析交给
 * `logs/query.ts`，只读请求交给 `client/elasticsearch.ts`。
 *
 * 检索不可达不是 500：数据源返回 `reachable: false` 和一句可操作原因，页面
 * 据此显示错误横幅，不影响 OAP 侧页面。
 */

import type { FetchLike } from '@skywalking-horizon-ui/api-client';
import { esSearch, EsHttpError, type EsSearchResponse, type EsSourceRuntime } from '../../client/elasticsearch.js';
import { isLinkableTraceId, MAX_LOG_PAGE_SIZE } from '../../logs/types.js';
import { ES_SEARCH_TIMEOUT, searchQuery, type SearchWindow } from './query-context.js';
import { readLogField } from './field-value.js';
import type {
  LogSearchRequest,
  LogSearchResponse,
  LogSearchRow,
  LogSourceRecord,
} from '../../logs/types.js';

export type { SearchWindow } from './query-context.js';

export const MAX_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** ES 默认 `max_result_window` 是 10000，翻页不得越过。 */
export const MAX_RESULT_WINDOW = 10_000;
export const MAX_PAGE = 50;
export const DEFAULT_PAGE_SIZE = 50;

/** 时间窗反向或越界：路由按 400 返回，属于请求错误而非数据源故障。 */
export class LogSearchRangeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LogSearchRangeError';
  }
}

export class LogSearchPageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LogSearchPageError';
  }
}

export interface LogSearchDeps {
  fetch?: FetchLike;
  signal?: AbortSignal;
  now?: () => number;
  /** 仅可信调用方在服务端冻结的查询边界，不从请求体读取。 */
  scopeFilters?: readonly Record<string, unknown>[];
  requireIndices?: boolean;
}

/** 显式起止优先；否则用请求窗口，其次数据源默认窗口，统一夹在 7 天内。 */
export function resolveWindow(record: LogSourceRecord, request: LogSearchRequest, nowMs: number): SearchWindow {
  const hasExplicit = request.startMs !== undefined || request.endMs !== undefined;
  if (!hasExplicit) {
    const minutes = request.windowMinutes ?? record.defaultWindowMinutes;
    const span = Math.min(minutes, MAX_WINDOW_MS / 60_000) * 60_000;
    return { startMs: nowMs - span, endMs: nowMs };
  }
  const endMs = request.endMs ?? nowMs;
  const startMs = request.startMs ?? endMs - record.defaultWindowMinutes * 60_000;
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    throw new LogSearchRangeError('时间范围不是有效的时间戳');
  }
  if (startMs > endMs) throw new LogSearchRangeError('开始时间不能晚于结束时间');
  if (endMs - startMs > MAX_WINDOW_MS) throw new LogSearchRangeError('时间范围不能超过 7 天');
  return { startMs, endMs };
}

export function resolvePageSize(request: LogSearchRequest, record: LogSourceRecord): number {
  return Math.max(1, Math.min(request.pageSize ?? record.maxRows ?? DEFAULT_PAGE_SIZE, record.maxRows, MAX_LOG_PAGE_SIZE));
}

function resolvePaging(request: LogSearchRequest, record: LogSourceRecord): { page: number; pageSize: number; from: number } {
  const page = request.page ?? 1;
  if (page < 1 || page > MAX_PAGE) throw new LogSearchPageError(`页码必须在 1 到 ${MAX_PAGE} 之间`);
  const pageSize = resolvePageSize(request, record);
  const from = (page - 1) * pageSize;
  if (from + pageSize > MAX_RESULT_WINDOW) {
    throw new LogSearchPageError(`翻页深度超过 ${MAX_RESULT_WINDOW} 条，请缩小时间范围或提高过滤条件`);
  }
  return { page, pageSize, from };
}

/**
 * 组装 `_search` 请求体。排序只按时间字段，并声明 `unmapped_type`：索引模式
 * 覆盖多个索引时，缺该字段的索引不会让整次查询报错。
 */
export function buildSearchBody(
  record: LogSourceRecord,
  request: LogSearchRequest,
  window: SearchWindow,
  scopeFilters?: LogSearchDeps['scopeFilters'],
): { body: Record<string, unknown>; page: number; pageSize: number; from: number } {
  const { page, pageSize, from } = resolvePaging(request, record);
  const body = {
    from,
    size: pageSize,
    track_total_hits: MAX_RESULT_WINDOW,
    // 收集上限与 track_total_hits 对齐：命中量过大时提前结束，`truncated` 会
    // 告知页面这是有界样本。不能取页面大小——那会让排序只能看到采样内的文档。
    terminate_after: MAX_RESULT_WINDOW,
    timeout: ES_SEARCH_TIMEOUT,
    sort: [{ [record.timeField]: { order: request.sort === 'asc' ? 'asc' : 'desc', unmapped_type: 'date', format: 'epoch_millis' } }],
    query: searchQuery(record, request, window, scopeFilters),
  };
  return { body, page, pageSize, from };
}

export function firstString(source: Record<string, unknown>, fields: readonly string[]): string | null {
  for (const field of fields) {
    const value = readLogField(source, field);
    if (typeof value === 'string' && value !== '') return value;
  }
  return null;
}

function indexedTimestamp(value: unknown): number | null {
  if (typeof value === 'number' || (typeof value === 'string' && /^-?\d+$/.test(value))) {
    const epoch = Number(value);
    return Number.isSafeInteger(epoch) && !Number.isNaN(new Date(epoch).getTime()) ? epoch : null;
  }
  const parsed = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isNaN(parsed) ? null : parsed;
}

/** 无排序值时才解读原始文档，日期别名不一定存在于原始文档。 */
function toEpochMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const milliseconds = Math.round(value < 1e12 ? value * 1000 : value);
    return Number.isNaN(new Date(milliseconds).getTime()) ? null : milliseconds;
  }
  if (typeof value === 'string' && /^-?\d{12,}$/.test(value)) return indexedTimestamp(value);
  if (typeof value === 'string' && value !== '') {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

const LEVEL_FIELDS = ['level', 'severity', 'log.level'] as const;
const SERVICE_FIELDS = ['service', 'serviceName', 'service_name', 'service.name'] as const;

export function toRow(
  hit: EsSearchResponse['hits']['hits'][number],
  record: LogSourceRecord,
): LogSearchRow {
  const fields = hit._source ?? {};
  const traceId = firstString(fields, record.traceIdFields);
  return {
    id: hit._id,
    index: typeof hit._index === 'string' && hit._index !== '' ? hit._index : null,
    timestamp: indexedTimestamp(hit.sort?.[0]) ?? toEpochMs(readLogField(fields, record.timeField)),
    message: firstString(fields, record.messageFields) ?? '',
    level: firstString(fields, LEVEL_FIELDS),
    service: firstString(fields, SERVICE_FIELDS),
    traceId: traceId && isLinkableTraceId(traceId) ? traceId : null,
    fields,
  };
}

export function totalOf(total: EsSearchResponse['hits']['total']): number {
  const value = typeof total === 'number' ? total : total?.value;
  if (!Number.isSafeInteger(value) || value < 0) throw new EsHttpError(200, 'Elasticsearch 未返回合法的命中总数');
  return value;
}

export function runtimeOf(record: LogSourceRecord): EsSourceRuntime {
  return {
    url: record.url,
    index: record.index,
    auth: record.auth,
    username: record.username,
    credential: record.credential,
    tlsVerify: record.tlsVerify,
  };
}

export function emptySearchResponse(
  record: LogSourceRecord,
  window: SearchWindow,
  generatedAt: number,
  page: number,
  pageSize: number,
  paginationMode: LogSearchResponse['paginationMode'],
): LogSearchResponse {
  return {
    generatedAt, source: { id: record.id, name: record.name, index: record.index },
    window, page, pageSize, paginationMode, hasNext: false, total: 0, truncated: false, tookMs: 0, reachable: true, logs: [],
  };
}

/** 有界的非快照读取；模式抽样等单次内部读取不必建立 PIT。 */
export async function runLogSearch(
  record: LogSourceRecord,
  request: LogSearchRequest,
  deps: LogSearchDeps = {},
): Promise<LogSearchResponse> {
  const nowMs = deps.now ? deps.now() : Date.now();
  const window = resolveWindow(record, request, nowMs);
  const { body, page, pageSize, from } = buildSearchBody(record, request, window, deps.scopeFilters);
  const base = emptySearchResponse(record, window, nowMs, page, pageSize, 'offset');
  const startedAt = Date.now();
  try {
    const res = await esSearch(runtimeOf(record), body, {
      fetch: deps.fetch,
      signal: deps.signal,
      timeoutMs: 8000,
      requireIndices: deps.requireIndices,
    });
    const total = totalOf(res.hits.total);
    return {
      ...base,
      total,
      tookMs: res.took ?? Date.now() - startedAt,
      truncated: res.terminated_early === true || (typeof res.hits.total === 'object' && res.hits.total.relation === 'gte'),
      hasNext: page < MAX_PAGE && from + 2 * pageSize <= MAX_RESULT_WINDOW && total > from + pageSize,
      logs: res.hits.hits.map((hit) => toRow(hit, record)),
    };
  } catch (err) {
    if (err instanceof EsHttpError) {
      return { ...base, reachable: false, error: err.message, tookMs: Date.now() - startedAt };
    }
    throw err;
  }
}
