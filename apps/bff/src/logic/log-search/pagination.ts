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

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  assertCompleteEsSearch, EsHttpError, EsPitExpiredError, EsPitUnsupportedError, esClosePit, esOpenPit, esSearchAtPit,
  type EsRequestOptions, type EsSearchResponse, type EsSourceRuntime,
} from '../../client/elasticsearch.js';
import { logger } from '../../logger.js';
import type { LogSearchRequest, LogSearchResponse, LogSourceRecord } from '../../logs/types.js';
import { ES_SEARCH_TIMEOUT, searchQuery, type SearchWindow } from './query-context.js';
import {
  buildSearchBody, emptySearchResponse, LogSearchPageError, MAX_RESULT_WINDOW, resolvePageSize,
  resolveWindow, runLogSearch, runtimeOf, toRow, totalOf,
} from './search.js';

export const PIT_TTL_MS = 120_000;
const MAX_LIVE_PITS = 128;
const PIT_CLOSE_TIMEOUT_MS = 1_000;
const CURSOR_PATTERN = /^([A-Za-z0-9_-]{32})\.([A-Za-z0-9_-]{43})$/;
export const MAX_LOG_CURSOR_LENGTH = 76;

export class LogCursorError extends Error {
  constructor(readonly expired = false) {
    super(expired ? '检索快照已过期或关闭，请重新检索' : '游标无效，或与当前用户、权限和查询不匹配');
    this.name = 'LogCursorError';
  }
}

export interface LogCursorAuthority {
  /** 仅用于服务端匹配，不会回传给客户端。 */
  principal: string;
  sourceRevision: number;
}

type SearchAfter = readonly [string | number, number];
type SortOrder = 'asc' | 'desc';

interface SearchContext {
  source: LogSourceRecord;
  request: LogSearchRequest;
  pageSize: number;
  startedAt: number;
  sortOrder: SortOrder;
  window: SearchWindow;
  query: Record<string, unknown>;
  binding: string;
}

interface PitLease {
  expiresAt: number;
  id: string;
}

interface CursorState extends PitLease {
  binding: string;
  window: SearchWindow;
  page: number;
  after: SearchAfter;
  inFlight: boolean;
}

function buildContext(
  source: LogSourceRecord, request: LogSearchRequest, authority: LogCursorAuthority, startedAt: number, anchor: number,
): SearchContext {
  const window = resolveWindow(source, request, anchor);
  const query = searchQuery(source, request, window);
  const pageSize = resolvePageSize(request, source);
  const sortOrder = request.sort ?? 'desc';
  const binding = createHash('sha256').update(JSON.stringify([
    authority.principal, authority.sourceRevision, source.id, source.url, source.index, source.timeField,
    sortOrder, pageSize, window, query,
  ])).digest('hex');
  return { source, request, pageSize, startedAt, sortOrder, window, query, binding };
}

function buildPitSearch(context: SearchContext, after?: SearchAfter): Record<string, unknown> {
  const { source, pageSize, sortOrder, query } = context;
  return {
    size: pageSize + 1,
    track_total_hits: MAX_RESULT_WINDOW,
    timeout: ES_SEARCH_TIMEOUT,
    sort: [
      { [source.timeField]: { order: sortOrder, unmapped_type: 'date', numeric_type: 'date_nanos', format: 'strict_date_optional_time_nanos' } },
      { _shard_doc: 'asc' },
    ],
    query,
    ...(after ? { search_after: after } : {}),
  };
}

function searchAfterOf(sort: unknown[] | undefined): SearchAfter {
  const [timestamp, shardDoc] = sort ?? [];
  const validDate = typeof timestamp === 'string' && timestamp.length > 0 && timestamp.length <= 128;
  if (sort?.length !== 2 || (!validDate && !Number.isSafeInteger(timestamp))
    || typeof shardDoc !== 'number' || !Number.isSafeInteger(shardDoc)) {
    throw new EsHttpError(200, 'Elasticsearch 未返回可用于稳定翻页的排序位置');
  }
  return [timestamp as string | number, shardDoc];
}

function pitResult(result: EsSearchResponse, base: LogSearchResponse, record: LogSourceRecord): LogSearchResponse {
  assertCompleteEsSearch(result);
  if (result.terminated_early) throw new EsHttpError(200, 'Elasticsearch 提前结束检索，未返回完整结果');
  return {
    ...base,
    total: totalOf(result.hits.total),
    truncated: typeof result.hits.total === 'object' && result.hits.total.relation === 'gte',
    tookMs: result.took,
    hasNext: result.hits.hits.length > base.pageSize,
    logs: result.hits.hits.slice(0, base.pageSize).map((hit) => toRow(hit, record)),
  };
}

function readFailure(base: LogSearchResponse, error: unknown, elapsedMs: number): LogSearchResponse {
  if (error instanceof EsPitExpiredError) throw new LogCursorError(true);
  if (error instanceof EsHttpError) return { ...base, reachable: false, tookMs: elapsedMs, error: error.message };
  throw error;
}

async function closePit(runtime: EsSourceRuntime, id: string, fetch: EsRequestOptions['fetch']): Promise<void> {
  try {
    // 即使客户端已取消，也尽力释放；失败后由 ES 的短期 keep_alive 回收。
    await esClosePit(runtime, id, { fetch, timeoutMs: PIT_CLOSE_TIMEOUT_MS });
  } catch (error) {
    if (!(error instanceof EsHttpError) || error.status !== 404) logger.warn('Elasticsearch PIT 未能主动关闭，将由 ES 到期回收');
  }
}

/** 一个签名句柄映射到服务端不可替换的查询及排序位置；不下发 PIT ID。 */
export class LogSearchPagination {
  private readonly key = randomBytes(32);
  private readonly cursors = new Map<string, CursorState>();
  private opening = 0;

  constructor(private readonly now: () => number = Date.now) {}

  async read(
    source: LogSourceRecord, request: LogSearchRequest, authority: LogCursorAuthority, opts: EsRequestOptions = {},
  ): Promise<LogSearchResponse> {
    const startedAt = this.now();
    if (!request.cursor) {
      const context = buildContext(source, request, authority, startedAt, startedAt);
      return this.firstPage(context, opts);
    }

    const { key, state } = this.verify(request.cursor, startedAt);
    const context = buildContext(source, request, authority, startedAt, state.window.endMs);
    if (context.binding !== state.binding || (request.page !== undefined && request.page !== state.page)) {
      throw new LogCursorError();
    }
    this.cursors.set(key, { ...state, inFlight: true });
    try {
      return await this.readPit(context, state, opts, state.page, state.after);
    } finally {
      this.cursors.delete(key);
    }
  }

  private async firstPage(context: SearchContext, opts: EsRequestOptions): Promise<LogSearchResponse> {
    const { source, request, startedAt, window, pageSize } = context;
    const page = request.page ?? 1;
    // 无游标的旧版页码先过现有深度限制，不对超界请求做能力探测。
    if (page !== 1) buildSearchBody(source, request, window);
    const base = emptySearchResponse(source, window, startedAt, page, pageSize, 'pit');
    for (const [key, state] of this.cursors) {
      if (!state.inFlight && state.expiresAt <= startedAt) this.cursors.delete(key);
    }
    if (this.cursors.size + this.opening >= MAX_LIVE_PITS) {
      return { ...base, reachable: false, error: '开放的检索快照过多，请稍后重新检索' };
    }

    this.opening += 1;
    try {
      const id = await esOpenPit(runtimeOf(source), `${PIT_TTL_MS}ms`, opts);
      if (page !== 1) {
        await closePit(runtimeOf(source), id, opts.fetch);
        throw new LogSearchPageError('PIT 续页必须使用上一页返回的游标');
      }
      return await this.readPit(context, { id, expiresAt: startedAt + PIT_TTL_MS }, opts, page);
    } catch (error) {
      if (error instanceof EsPitUnsupportedError) return runLogSearch(source, request, { ...opts, now: () => startedAt });
      return readFailure(base, error, this.now() - startedAt);
    } finally {
      this.opening -= 1;
    }
  }

  private async readPit(
    context: SearchContext, lease: PitLease, opts: EsRequestOptions, page: number, after?: SearchAfter,
  ): Promise<LogSearchResponse> {
    const { source, pageSize, window, startedAt, binding } = context;
    const runtime = runtimeOf(source);
    const base = emptySearchResponse(source, window, startedAt, page, pageSize, 'pit');
    let id = lease.id;
    let hasCursor = false;
    try {
      const keepAliveMs = lease.expiresAt - this.now();
      if (keepAliveMs <= 0) throw new LogCursorError(true);
      const upstream = await esSearchAtPit(runtime, { id, keep_alive: `${keepAliveMs}ms` }, buildPitSearch(context, after), opts);
      if (typeof upstream?.pit_id === 'string' && upstream.pit_id !== '') id = upstream.pit_id;
      opts.signal?.throwIfAborted();
      if (lease.expiresAt <= this.now()) throw new LogCursorError(true);
      const result = pitResult(upstream, base, source);
      if (!result.hasNext) return result;
      const nextAfter = searchAfterOf(upstream.hits.hits[pageSize - 1]?.sort);
      const nextCursor = this.issue({ id, binding, window, page: page + 1, after: nextAfter, expiresAt: lease.expiresAt, inFlight: false });
      hasCursor = true;
      return { ...result, nextCursor };
    } catch (error) {
      return readFailure(base, error, this.now() - startedAt);
    } finally {
      if (!hasCursor) await closePit(runtime, id, opts.fetch);
    }
  }

  private signature(key: string): Buffer {
    return createHmac('sha256', this.key).update(key).digest();
  }

  private issue(state: CursorState): string {
    const key = randomBytes(24).toString('base64url');
    this.cursors.set(key, state);
    return `${key}.${this.signature(key).toString('base64url')}`;
  }

  private verify(cursor: string, now: number): { key: string; state: CursorState } {
    const match = CURSOR_PATTERN.exec(cursor);
    const key = match?.[1];
    const signature = match?.[2];
    if (!key || !signature) throw new LogCursorError();
    const bytes = Buffer.from(signature, 'base64url');
    if (bytes.toString('base64url') !== signature || !timingSafeEqual(bytes, this.signature(key))) throw new LogCursorError();
    const state = this.cursors.get(key);
    if (!state || state.expiresAt <= now || state.inFlight) throw new LogCursorError(true);
    return { key, state };
  }
}
