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

import type { EsLogContextRequest, EsLogContextResult } from '@skywalking-horizon-ui/api-client';
import { EsHttpError, esSearch } from '../../client/elasticsearch.js';
import type { LogSearchRow, LogSourceRecord } from '../../logs/types.js';
import { readLogField } from './field-value.js';
import { readFieldCaps } from './fields.js';
import { ES_LOG_FIELD_PATTERN, ES_SEARCH_TIMEOUT, timeFilter } from './query-context.js';
import { runtimeOf, toRow, type LogSearchDeps } from './search.js';

const RADIUS_MS = 5 * 60_000;
const ROWS_PER_SIDE = 20;
const MAX_KEY_LENGTH = 256;

function options(record: LogSourceRecord, request: EsLogContextRequest, row: LogSearchRow) {
  const fields = request.field ? [request.field] : record.traceIdFields;
  return fields.filter((field) => ES_LOG_FIELD_PATTERN.test(field)).flatMap((field) => {
    const sourceField = field.endsWith('.keyword') ? field.slice(0, -'.keyword'.length) : field;
    const value = readLogField(row.fields, field) ?? readLogField(row.fields, sourceField);
    if (typeof value !== 'string' || !value || value.length > MAX_KEY_LENGTH) return [];
    return [{ field, value }, ...(!field.endsWith('.keyword') ? [{ field: `${field}.keyword`, value }] : [])];
  });
}

async function resolveMatch(record: LogSourceRecord, row: LogSearchRow, request: EsLogContextRequest, deps: LogSearchDeps) {
  const candidates = options(record, request, row);
  if (!candidates.length) return null;
  const fields = await readFieldCaps(record, deps, candidates.map(({ field }) => field));
  const keywords = new Set(fields.filter(({ searchable, types }) => searchable && types.length === 1 &&
    (types[0] === 'keyword' || types[0] === 'constant_keyword')).map(({ name }) => name));
  return candidates.find(({ field }) => keywords.has(field)) ?? null;
}

function requestsFor(record: LogSourceRecord, request: EsLogContextRequest, match: { field: string; value: string }) {
  const index = { term: { _index: request.index } };
  const exact = { term: { [match.field]: match.value } };
  const position = { ids: { values: [request.id] } };
  const sides = [
    { order: 'desc', startMs: Math.max(0, request.timestamp - RADIUS_MS), endMs: request.timestamp },
    { order: 'asc', startMs: request.timestamp, endMs: request.timestamp + RADIUS_MS },
  ];
  const size = Math.min(ROWS_PER_SIDE, record.maxRows);
  return { size, bodies: sides.map(({ order, ...window }) => ({
    size: size + 1, track_total_hits: false, timeout: ES_SEARCH_TIMEOUT,
    sort: [{ [record.timeField]: { order, unmapped_type: 'date' } }],
    query: { bool: { filter: [index, exact, timeFilter(record.timeField, window)], must_not: [position] } },
  })) };
}

export async function runLogContext(record: LogSourceRecord, request: EsLogContextRequest, deps: LogSearchDeps): Promise<EsLogContextResult> {
  // 具体索引和文档 ID 只能收窄数据源的查询；不能拿它们替换 URL 中的索引/受限 alias。
  const runtime = runtimeOf(record);
  const found = await esSearch(runtime, {
    size: 1, track_total_hits: false, timeout: ES_SEARCH_TIMEOUT,
    query: { bool: { filter: [{ term: { _index: request.index } }, { ids: { values: [request.id] } },
      timeFilter(record.timeField, { startMs: request.timestamp, endMs: request.timestamp + 1 })] } },
  }, deps);
  if (found.terminated_early === true) throw new EsHttpError(200, 'Elasticsearch 未返回完整的上下文结果');
  const hit = found.hits.hits[0];
  if (!hit || hit._index !== request.index || hit._id !== request.id) return { status: 'missing' };
  const anchor = toRow(hit, record);
  if (anchor.timestamp !== request.timestamp) return { status: 'missing' };
  const field = await resolveMatch(record, anchor, request, deps);
  if (!field) return { status: 'unsupported' };
  const { bodies, size } = requestsFor(record, request, field);
  const responses = await Promise.all(bodies.map((body) => esSearch(runtime, body, deps)));
  if (responses.some((response) => response.terminated_early === true)) {
    throw new EsHttpError(200, 'Elasticsearch 未返回完整的上下文结果');
  }
  const [before = [], after = []] = responses.map(({ hits }) => hits.hits.map((row) => toRow(row, record)));
  return {
    status: 'ok', anchor, before: before.slice(0, size).reverse(), after: after.slice(0, size),
    hasMore: before.length > size || after.length > size,
    match: { kind: request.field ? 'field' : 'trace', field: field.field, radiusMs: RADIUS_MS },
  };
}
