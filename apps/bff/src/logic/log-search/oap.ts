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

import type { LogKeyValue, LogRow, LogsResponse, LogTagFilter } from '@skywalking-horizon-ui/api-client';
import type { GraphqlOptions } from '../../client/graphql.js';
import { readPage, type OapPaging, type PagedQuerySpec } from '../paging/read-page.js';

const LOG_ROW_SELECTION = `
        serviceName
        serviceId
        serviceInstanceName
        serviceInstanceId
        endpointName
        endpointId
        traceId
        timestamp
        contentType
        content
        tags { key value }`;

/** OAP's `Logs` type carries `errorReason` / `logs` / `debuggingTrace` — no
 *  total and no has-more, so paging facts come from the over-fetch seam. */
export const LOG_PAGE: PagedQuerySpec = {
  operationName: 'QueryLogs',
  conditionType: 'LogQueryCondition',
  field: 'queryLogs',
  rowsField: 'logs',
  rowsSelection: LOG_ROW_SELECTION,
  probeSelection: 'timestamp',
};

export interface OapLogRow {
  serviceName?: string | null;
  serviceId?: string | null;
  serviceInstanceName?: string | null;
  serviceInstanceId?: string | null;
  endpointName?: string | null;
  endpointId?: string | null;
  traceId?: string | null;
  timestamp: number;
  contentType: string;
  content: string;
  tags?: LogKeyValue[] | null;
}

export function mapLogRow(r: OapLogRow): LogRow {
  return {
    serviceName: r.serviceName ?? null,
    serviceId: r.serviceId ?? null,
    serviceInstanceName: r.serviceInstanceName ?? null,
    serviceInstanceId: r.serviceInstanceId ?? null,
    endpointName: r.endpointName ?? null,
    endpointId: r.endpointId ?? null,
    traceId: r.traceId ?? null,
    timestamp: r.timestamp,
    contentType: r.contentType,
    content: r.content,
    tags: r.tags ?? [],
  };
}

/** Entity ids the log query scopes by — all PRE-RESOLVED by the caller
 *  (no `listServices(layer)` lookup, no name → id resolution). The
 *  per-layer route resolves a name first; explore forwards ids it
 *  already minted. */
export interface LogFetchScope {
  serviceId?: string | null;
  serviceInstanceId?: string | null;
  endpointId?: string | null;
  traceId?: string | null;
  /** Narrow `traceId` to one native span; ignored without a trace id. */
  segmentId?: string | null;
  spanId?: number | null;
  /** Narrow `traceId` to one OTLP or Zipkin span. */
  otlpSpanId?: string | null;
  keywordsOfContent?: string[];
  tags?: LogTagFilter[];
  /** OAP orders by timestamp, newest first unless told otherwise. */
  queryOrder?: 'ASC' | 'DES';
}

/** `TraceScopeCondition`. Span id 0 is a span — a segment's first. */
function relatedTraceOf(traceId: string, scope: LogFetchScope): Record<string, unknown> {
  return {
    traceId,
    ...(scope.segmentId ? { segmentId: scope.segmentId } : {}),
    ...(typeof scope.spanId === 'number' ? { spanId: scope.spanId } : {}),
    ...(scope.otlpSpanId ? { otlpSpanId: scope.otlpSpanId } : {}),
  };
}

/** Build the `LogQueryCondition` for one paging pair. Curried over the
 *  already-resolved window so the page and its next-page probe read the same
 *  range — a second `defaultWindow()` call would drift by the round-trip. */
function logCondition(
  scope: LogFetchScope,
  window: { start: string; end: string },
  coldStage: boolean,
): (paging: OapPaging) => Record<string, unknown> {
  return (paging) => ({
    ...(scope.serviceId ? { serviceId: scope.serviceId } : {}),
    ...(scope.serviceInstanceId ? { serviceInstanceId: scope.serviceInstanceId } : {}),
    ...(scope.endpointId ? { endpointId: scope.endpointId } : {}),
    ...(scope.traceId ? { relatedTrace: relatedTraceOf(scope.traceId, scope) } : {}),
    ...(scope.keywordsOfContent && scope.keywordsOfContent.length > 0
      ? { keywordsOfContent: scope.keywordsOfContent }
      : {}),
    ...(scope.tags && scope.tags.length > 0 ? { tags: scope.tags } : {}),
    ...(scope.queryOrder ? { queryOrder: scope.queryOrder } : {}),
    queryDuration: {
      start: window.start,
      end: window.end,
      step: 'SECOND',
      ...(coldStage ? { coldStage: true } : {}),
    },
    paging,
  });
}

/** Run OAP's `queryLogs(LogQueryCondition)` for a pre-resolved scope +
 *  SECOND-precision window + page, and map the rows to {@link LogRow}.
 *  Shared by the per-layer Logs route and the cross-layer Log inspect
 *  branch. Soft-fails to `reachable: false` on any OAP error. */
export async function fetchLogs(
  opts: GraphqlOptions,
  scope: LogFetchScope,
  window: { start: string; end: string },
  paging: OapPaging,
  coldStage: boolean,
): Promise<LogsResponse> {
  try {
    const page = await readPage<OapLogRow>(
      opts,
      LOG_PAGE,
      logCondition(scope, window, coldStage),
      paging,
    );
    return {
      generatedAt: Date.now(),
      query: {},
      pageNum: page.pageNum,
      pageSize: page.pageSize,
      hasNext: page.hasNext,
      logs: page.rows.map(mapLogRow),
      reachable: true,
    };
  } catch (err) {
    return {
      generatedAt: Date.now(),
      query: {},
      pageNum: paging.pageNum,
      pageSize: paging.pageSize,
      hasNext: false,
      logs: [],
      reachable: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

