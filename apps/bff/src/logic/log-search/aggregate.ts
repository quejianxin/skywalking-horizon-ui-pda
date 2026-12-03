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

import type { EsLogAggregateRequest, EsLogAggregateResponse } from '@skywalking-horizon-ui/api-client';
import { esSearch, EsHttpError } from '../../client/elasticsearch.js';
import type { LogSourceRecord } from '../../logs/types.js';
import { objectOf, readFieldCaps } from './fields.js';
import { ES_SEARCH_TIMEOUT, searchQuery } from './query-context.js';
import { resolveWindow, runtimeOf, type LogSearchDeps } from './search.js';

const MAX_TIME_BUCKETS = 50;
const MIN_INTERVAL_MS = 1000;
const MAX_TERMS = 20;

export class EsLogFieldError extends Error {}

function invalidAggregation(): EsHttpError {
  return new EsHttpError(200, 'Elasticsearch 未返回完整的统计结果');
}

function int(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw invalidAggregation();
  return value;
}

function buckets(data: unknown): Record<string, unknown>[] {
  const rows = objectOf(data)?.buckets;
  if (!Array.isArray(rows)) throw invalidAggregation();
  return rows.map((row: unknown) => {
    const value = objectOf(row);
    if (!value) throw invalidAggregation();
    return value;
  });
}

function termBucket(row: Record<string, unknown>): { value: string | number | boolean; count: number } {
  const { key, key_as_string: label, doc_count: count } = row;
  if (typeof key !== 'number' && typeof key !== 'string' && typeof key !== 'boolean') throw invalidAggregation();
  const value = typeof key === 'number' && !Number.isSafeInteger(key) && typeof label === 'string' ? label : key;
  return { value, count: int(count) };
}

function termsOf(field: string, value: unknown): NonNullable<EsLogAggregateResponse['terms']> {
  const data = objectOf(value);
  return {
    field,
    buckets: buckets(data).map(termBucket),
    otherCount: int(data?.sum_other_doc_count),
    countErrorUpperBound: int(data?.doc_count_error_upper_bound),
  };
}

export async function runLogAggregate(
  record: LogSourceRecord, request: EsLogAggregateRequest, deps: LogSearchDeps,
): Promise<EsLogAggregateResponse> {
  const window = resolveWindow(record, request, deps.now?.() ?? Date.now());
  const query = searchQuery(record, request, window);
  const { groupBy } = request;
  if (groupBy) {
    const capabilities = await readFieldCaps(record, deps, [groupBy]);
    if (!capabilities.some((field) => field.name === groupBy && field.aggregatable)) {
      throw new EsLogFieldError('字段不可分组，或在索引之间有类型冲突');
    }
  }
  const intervalMs = Math.max(MIN_INTERVAL_MS, Math.ceil((window.endMs - window.startMs) / (MAX_TIME_BUCKETS - 1)));
  const response = await esSearch(runtimeOf(record), {
    size: 0, track_total_hits: false, timeout: ES_SEARCH_TIMEOUT, query,
    aggs: {
      volume: { date_histogram: { field: record.timeField, fixed_interval: `${intervalMs}ms`, min_doc_count: 1 } },
      ...(groupBy ? { values: { terms: { field: groupBy, size: MAX_TERMS } } } : {}),
    },
  }, deps);
  if (response.terminated_early === true) throw invalidAggregation();
  const histogram = buckets(response.aggregations?.volume).map(({ key, doc_count: count }) => ({
    startMs: int(key), count: int(count),
  }));
  const terms = groupBy ? termsOf(groupBy, response.aggregations?.values) : undefined;
  return { window, intervalMs, histogram, terms, tookMs: int(response.took) };
}
