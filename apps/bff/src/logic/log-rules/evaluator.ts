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

import type { LogRuleDataQuality, LogRuleSpec } from '@skywalking-horizon-ui/api-client';
import { esSearch, EsHttpError, type EsRequestOptions, type EsSearchResponse } from '../../client/elasticsearch.js';
import { parseLogQuery, toEsQuery } from '../../logs/query.js';
import type { LogSourceRecord } from '../../logs/types.js';
import { runtimeOf } from '../log-search/search.js';
import { RULE_LIMITS } from './model.js';

const COMPOSITE_SIZE = RULE_LIMITS.groupsPerWindow + 1;
const SEARCH_BUDGET_MS = 12_000;
const PERCENTILE = 95;
const PERCENTILE_KEY = PERCENTILE.toFixed(1);

export interface EvaluatedGroup {
  labels: Record<string, string>;
  count: number;
  metricValue?: number | null;
  /** 窗口总体文档数；比例规则只计分母查询匹配的文档。 */
  population: number;
}

export interface WindowEvaluation {
  dataQuality: LogRuleDataQuality;
  groups: EvaluatedGroup[];
  warnings: string[];
  tookMs: number;
}

type Window = { startMs: number; endMs: number };
type Metric = LogRuleSpec['condition']['metric'];
interface MatchBucket {
  doc_count?: unknown;
  samples?: { value?: unknown };
  estimate?: { values?: Record<string, unknown> };
}
interface Bucket {
  key: Record<string, unknown>;
  doc_count: unknown;
  matching?: MatchBucket;
}

function queryOf(text: string, fields: readonly string[]): unknown {
  const node = parseLogQuery(text);
  return node ? toEsQuery(node, fields) : { match_all: {} };
}

function searchBody(spec: LogRuleSpec, record: LogSourceRecord, window: Window): Record<string, unknown> {
  const filters = [{ range: { [record.timeField]: { gte: window.startMs, lt: window.endMs, format: 'epoch_millis' } } }];
  // 分子是分母所定义总体内的匹配数。反过来先按分子过滤会丢失零匹配的组。
  const base = spec.condition.metric === 'ratio'
    ? [...filters, queryOf(spec.condition.denominatorQuery, record.messageFields)]
    : filters;
  return { size: 0, timeout: '5s', query: { bool: { filter: base } } };
}

function countOf(value: unknown): number {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  throw new EsHttpError(200, 'Elasticsearch 未返回有效的精确计数');
}

function totalOf(result: EsSearchResponse): number {
  const total = result.hits.total;
  return countOf(typeof total === 'number' ? total : total?.relation === 'eq' ? total.value : undefined);
}

function matchingQuery(spec: LogRuleSpec, record: LogSourceRecord): unknown {
  const filter = queryOf(spec.query, record.messageFields);
  const field = spec.condition.aggregation?.field;
  if (!field) return { filter };
  return { filter, aggs: { samples: { value_count: { field } },
    estimate: { percentiles: { field, percents: [PERCENTILE], keyed: true } } } };
}

function matchingValue(metric: Metric, matching: MatchBucket | undefined): Pick<EvaluatedGroup, 'count' | 'metricValue'> {
  const matches = countOf(matching?.doc_count);
  if (metric !== 'p95') return { count: matches };
  const count = countOf(matching?.samples?.value);
  const estimate = matching?.estimate?.values?.[PERCENTILE_KEY];
  if (count === 0 && estimate === null) return { count, metricValue: null };
  if (count > 0 && matches > 0 && typeof estimate === 'number' && Number.isFinite(estimate)) return { count, metricValue: estimate };
  throw new EsHttpError(200, 'Elasticsearch 未返回有效的 P95 聚合');
}

function groupOf(fields: readonly string[], bucket: Bucket, metric: Metric): EvaluatedGroup {
  return {
    labels: Object.fromEntries(fields.flatMap((key) => {
      const value = bucket.key[key];
      if (value === null) return [];
      if (typeof value !== 'string' && typeof value !== 'boolean' &&
        (typeof value !== 'number' || !Number.isSafeInteger(value))) {
        throw new EsHttpError(200, 'Elasticsearch 返回了非法或超出精度的分组键');
      }
      const text = String(value);
      if (text.length > RULE_LIMITS.groupLabelChars) throw new EsHttpError(200, '分组值超过长度上限');
      return [[key, text]];
    })),
    ...matchingValue(metric, bucket.matching),
    population: countOf(bucket.doc_count),
  };
}

type Search = (body: Record<string, unknown>) => Promise<EsSearchResponse>;
async function readGroups(
  fields: string[], body: Record<string, unknown>, matching: unknown, search: Search, metric: Metric,
): Promise<EvaluatedGroup[] | null> {
  // 多次查询可能看到不同索引状态。用一组额外名额判定是否超限，不跨请求拼接分组。
  const sources = fields.map((field) => ({ [field]: { terms: { field, missing_bucket: true } } }));
  const composite = { size: COMPOSITE_SIZE, sources };
  const result = await search({ ...body, track_total_hits: false, aggs: { groups: { composite, aggs: { matching } } } });
  const agg = result.aggregations?.groups as { buckets?: unknown } | undefined;
  if (!Array.isArray(agg?.buckets)) throw new EsHttpError(200, 'Elasticsearch 未返回有效分组');
  if (agg.buckets.length > RULE_LIMITS.groupsPerWindow) return null;
  return (agg.buckets as Bucket[]).map((bucket) => groupOf(fields, bucket, metric));
}

async function readPopulation(
  body: Record<string, unknown>, matching: unknown, search: Search, metric: Metric,
): Promise<EvaluatedGroup[]> {
  const result = await search({ ...body, track_total_hits: true, aggs: { matching } });
  const bucket = result.aggregations?.matching as MatchBucket | undefined;
  return [{ labels: {}, ...matchingValue(metric, bucket), population: totalOf(result) }];
}

/** 任一分页失败或分组截断，都不能用剩余结果推进事件。 */
export async function evaluateWindow(
  spec: LogRuleSpec, record: LogSourceRecord, window: Window, opts: EsRequestOptions = {},
): Promise<WindowEvaluation> {
  const startedAt = Date.now();
  const budget = AbortSignal.timeout(SEARCH_BUDGET_MS);
  const signal = opts.signal ? AbortSignal.any([budget, opts.signal]) : budget;
  const source = runtimeOf(record);
  const search: Search = async (body) => {
    const result = await esSearch(source, body, { ...opts, signal, requireIndices: true });
    if (result.terminated_early) throw new EsHttpError(200, 'Elasticsearch 提前终止了聚合');
    return result;
  };
  try {
    const body = searchBody(spec, record, window);
    const matching = matchingQuery(spec, record);
    const { metric } = spec.condition;
    const groups = spec.groupBy.length
      ? await readGroups(spec.groupBy, body, matching, search, metric)
      : await readPopulation(body, matching, search, metric);
    const tookMs = Date.now() - startedAt;
    if (!groups) return { dataQuality: 'partial', groups: [], warnings: ['分组超过评估上限'], tookMs };
    return { dataQuality: 'complete', groups, warnings: [], tookMs };
  } catch (err) {
    opts.signal?.throwIfAborted();
    return {
      dataQuality: 'unknown', groups: [], tookMs: Date.now() - startedAt,
      warnings: [err instanceof EsHttpError ? err.message : 'Elasticsearch 聚合查询未完成'],
    };
  }
}
