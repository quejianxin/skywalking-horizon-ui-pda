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

import type { EsLogQueryContext, EsLogQueryFilter } from '@skywalking-horizon-ui/api-client';
import { parseLogQuery, toEsQuery, type LogQueryNode } from '../../logs/query.js';
import type { LogSourceRecord } from '../../logs/types.js';

export const ES_SEARCH_TIMEOUT = '2s';
export const ES_LOG_FIELD_PATTERN = /^[A-Za-z0-9_.@-]{1,200}$/;

export interface SearchWindow {
  startMs: number;
  endMs: number;
}

export function resolveQueryAst(request: Pick<EsLogQueryContext, 'mode' | 'query'>): LogQueryNode | null {
  const text = request.query?.trim() ?? '';
  if (!text) return null;
  return request.mode === 'text' ? { kind: 'fulltext', value: text, phrase: false } : parseLogQuery(text);
}

export function timeFilter(field: string, window: SearchWindow): Record<string, unknown> {
  return { range: { [field]: { gte: window.startMs, lt: window.endMs, format: 'epoch_millis' } } };
}

function compileFilter(filter: EsLogQueryFilter): Record<string, unknown> {
  if (filter.op === 'exists') return { exists: { field: filter.field } };
  const term = { term: { [filter.field]: filter.value } };
  return filter.op === 'eq' ? term : { bool: { must_not: [term] } };
}

/** 读页、统计与模式必须使用同一时间边界、语法解释和过滤条件。 */
export function searchQuery(
  record: LogSourceRecord, request: EsLogQueryContext, window: SearchWindow, scopeFilters: readonly Record<string, unknown>[] = [],
): Record<string, unknown> {
  const ast = resolveQueryAst(request);
  return { bool: { filter: [
    timeFilter(record.timeField, window),
    ...(ast ? [toEsQuery(ast, record.messageFields)] : []),
    ...(request.filters ?? []).map(compileFilter),
    ...scopeFilters,
  ] } };
}
