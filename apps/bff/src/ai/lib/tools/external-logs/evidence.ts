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

import type { FetchLike } from '@skywalking-horizon-ui/api-client';
import { esSearch, type EsSearchResponse } from '../../../../client/elasticsearch.js';
import { levelOf, signalsOf } from '../../../../logic/diagnosis/investigation-evidence.js';
import { runLogAggregate } from '../../../../logic/log-search/aggregate.js';
import { ES_SEARCH_TIMEOUT, searchQuery } from '../../../../logic/log-search/query-context.js';
import { buildSearchBody, runtimeOf, toRow, type SearchWindow } from '../../../../logic/log-search/search.js';
import type { LogSearchRow, LogSourceRecord } from '../../../../logs/types.js';
import { EXTERNAL_LOG_LIMITS, ExternalLogFailure, type ExternalLogSourceBinding } from './runtime.js';

const LEVEL_FIELDS = ['level', 'severity', 'log.level'];
const MAX_SIGNAL_CHARS = 4096;

export interface ExternalLogRead extends ExternalLogSourceBinding, SearchWindow {
  text?: string;
}

export interface ExternalLogCompareRead extends ExternalLogRead {
  baselineStartMs: number;
  baselineEndMs: number;
}

interface ReadOptions {
  signal: AbortSignal;
  fetch?: FetchLike;
  queryId: string;
}

function readScope(record: LogSourceRecord, { sourceId, sourceRevision, startMs, endMs, text }: ExternalLogRead) {
  const span = endMs - startMs;
  // 未配置消息字段时，通用查询会回退到 `*`，工具不允许这种隐式字段扩展。
  if (span <= 0 || span > EXTERNAL_LOG_LIMITS.windowMs || (text && record.messageFields.length === 0)) {
    throw new ExternalLogFailure('invalid-request');
  }
  return { scope: { sourceId, sourceRevision, startMs, endMs },
    request: { sourceId, startMs, endMs, mode: 'text' as const, query: text } };
}

function totalOf(response: EsSearchResponse): { value: number; relation: 'eq' | 'gte' } {
  const raw = response.hits.total;
  const total = typeof raw === 'number' ? { value: raw, relation: 'eq' as const } : raw;
  if (!total || !Number.isSafeInteger(total.value) || total.value < 0 || (total.relation !== 'eq' && total.relation !== 'gte')) {
    throw new ExternalLogFailure('source-unavailable');
  }
  return { value: total.value, relation: total.relation };
}

function projectRow(row: LogSearchRow, scope: SearchWindow, evidenceId: string) {
  const { timestamp } = row;
  if (timestamp === null || !Number.isSafeInteger(timestamp) || timestamp < scope.startMs || timestamp >= scope.endMs) return [];
  // 外部字符串只用于本机归类；不输出消息、原始字段、动态标签或文档定位值。
  return [{ evidenceId, timestamp, severity: levelOf(row.level), signals: signalsOf(row.message.slice(0, MAX_SIGNAL_CHARS)) }];
}

export async function searchEvidence(record: LogSourceRecord, input: ExternalLogRead, options: ReadOptions) {
  const { scope, request } = readScope(record, input);
  const { body, pageSize } = buildSearchBody(record, { ...request, pageSize: EXTERNAL_LOG_LIMITS.rows }, scope);
  const response = await esSearch(runtimeOf(record), {
    ...body, _source: [...new Set([record.timeField, ...LEVEL_FIELDS, ...record.messageFields])],
  }, options);
  const total = totalOf(response);
  const rows = response.hits.hits.slice(0, pageSize).flatMap((hit, index) =>
    projectRow(toRow(hit, record), scope, `${options.queryId}:row:${index + 1}`));
  const isPartial = response.terminated_early === true || total.relation === 'gte'
    || rows.length < total.value || rows.length !== response.hits.hits.length;
  return { status: isPartial ? 'partial' as const : 'ok' as const, scope, total, rows, capturedAt: Date.now() };
}

export async function aggregateEvidence(record: LogSourceRecord, input: ExternalLogRead, options: ReadOptions) {
  const { scope, request } = readScope(record, input);
  const { intervalMs, histogram } = await runLogAggregate(record, request, options);
  if (histogram.length > EXTERNAL_LOG_LIMITS.buckets) throw new ExternalLogFailure('source-unavailable');
  const buckets = histogram.map(({ startMs, count }, index) => {
    const start = Math.max(startMs, scope.startMs);
    const end = Math.min(startMs + intervalMs, scope.endMs);
    if (start >= end) throw new ExternalLogFailure('source-unavailable');
    return { evidenceId: `${options.queryId}:bucket:${index + 1}`, startMs: start, endMs: end, count };
  });
  return { status: 'ok' as const, scope, intervalMs, buckets, capturedAt: Date.now() };
}

function windowCount(bucket: unknown): number {
  const value = bucket && typeof bucket === 'object' && 'doc_count' in bucket ? bucket.doc_count : undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new ExternalLogFailure('source-unavailable');
  return value;
}

export async function compareEvidence(record: LogSourceRecord, input: ExternalLogCompareRead, options: ReadOptions) {
  const { scope, request } = readScope(record, input);
  const baseline = { startMs: input.baselineStartMs, endMs: input.baselineEndMs };
  if (baseline.endMs > scope.startMs || baseline.endMs - baseline.startMs !== scope.endMs - scope.startMs) {
    throw new ExternalLogFailure('invalid-request');
  }
  const filters = { current: searchQuery(record, request, scope), baseline: searchQuery(record, request, baseline) };
  // 同一请求的两个过滤桶共享一次读取，不把不同请求时间的结果合并为精确比较。
  const result = await esSearch(runtimeOf(record), {
    size: 0, track_total_hits: false, timeout: ES_SEARCH_TIMEOUT,
    query: { bool: { should: Object.values(filters), minimum_should_match: 1 } },
    aggs: { comparison: { filters: { filters } } },
  }, { ...options, requireIndices: true });
  const shards = result._shards;
  if (result.terminated_early || typeof shards?.total !== 'number' || !Number.isSafeInteger(shards.total)
      || shards.total < 1 || shards.failed !== 0) throw new ExternalLogFailure('source-unavailable');
  const aggregation = result.aggregations?.comparison as { buckets?: Record<string, unknown> } | undefined;
  const currentCount = windowCount(aggregation?.buckets?.current);
  const baselineCount = windowCount(aggregation?.buckets?.baseline);
  return { status: 'ok' as const, scope,
    current: { evidenceId: `${options.queryId}:current`, startMs: scope.startMs, endMs: scope.endMs, count: currentCount },
    baseline: { evidenceId: `${options.queryId}:baseline`, ...baseline, count: baselineCount },
    delta: currentCount - baselineCount, capturedAt: Date.now() };
}

