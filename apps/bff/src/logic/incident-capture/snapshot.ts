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

import { createHash } from 'node:crypto';
import type { IncidentCaptureReadout } from '@skywalking-horizon-ui/api-client';
import { esSearch, type EsRequestOptions, type EsSearchResponse } from '../../client/elasticsearch.js';
import { parseLogQuery, toEsQuery } from '../../logs/query.js';
import type { LogSourceStore } from '../../logs/sources.js';
import type { LogSourceRecord } from '../../logs/types.js';
import { timeFilter } from '../log-search/query-context.js';
import { runtimeOf } from '../log-search/search.js';
import { LogRuleValidationError } from '../log-rules/model.js';
import type { ActiveRule, LogRuleStore } from '../log-rules/rule-store.js';
import { ruleSource } from '../log-rules/source.js';
import { ruleGroupScope } from '../log-rules/group-scope.js';
import type { CaptureJob } from './store.js';

const SAMPLE_LIMIT = 10;
const HIT_LIMIT = 10_000;
const REQUEST_MS = 5_000;
const UNAVAILABLE: IncidentCaptureReadout = { status: 'unavailable', reason: 'log_read_failed' };

function searchBody(rule: ActiveRule, record: LogSourceRecord, job: CaptureJob): Record<string, unknown> {
  const { query, condition } = rule.spec;
  const expressions = condition.metric === 'ratio' ? [query, condition.denominatorQuery] : [query];
  const filters = expressions.flatMap((expression) => {
    const node = parseLogQuery(expression);
    return node ? [toEsQuery(node, record.messageFields)] : [];
  });
  const { filters: scopeFilters } = ruleGroupScope(rule.spec.groupBy, job.groupKey);
  const metricField = condition.aggregation?.field;
  const metricFilters = metricField ? [{ exists: { field: metricField } }] : [];
  return {
    _source: false, size: SAMPLE_LIMIT, track_total_hits: HIT_LIMIT, timeout: '3s',
    sort: [{ [record.timeField]: { order: 'desc', unmapped_type: 'date', format: 'epoch_millis' } }],
    query: { bool: { filter: [timeFilter(record.timeField, job), ...scopeFilters, ...filters, ...metricFilters] } },
  };
}

function summarize(result: EsSearchResponse, job: CaptureJob): IncidentCaptureReadout {
  const { total, hits } = result.hits;
  const matches = typeof total === 'number' ? total : total?.value;
  const relation = typeof total === 'number' ? 'eq' : total?.relation;
  if (result.terminated_early || !Number.isSafeInteger(matches) || matches < 0 || (relation !== 'eq' && relation !== 'gte')) {
    return UNAVAILABLE;
  }
  const samples = hits.slice(0, SAMPLE_LIMIT).flatMap((hit) => {
    if (typeof hit._index !== 'string' || typeof hit._id !== 'string') return [];
    const fingerprint = createHash('sha256').update(JSON.stringify([job.incidentId, hit._index, hit._id])).digest('hex');
    const sort = hit.sort?.[0];
    const at = typeof sort === 'number' || (typeof sort === 'string' && /^\d+$/.test(sort)) ? Number(sort) : NaN;
    const atMs = Number.isSafeInteger(at) && at >= job.startMs && at < job.endMs ? at : null;
    return [{ fingerprint, atMs }];
  });
  return { status: 'saved', relation, matches, samples };
}

export async function readCaptureSnapshot(
  rules: LogRuleStore, sources: LogSourceStore, job: CaptureJob, options: EsRequestOptions,
): Promise<IncidentCaptureReadout> {
  if (job.generation === null || rules.activeGeneration(job.ruleId, job.ruleVersion) !== job.generation) {
    return { status: 'skipped', reason: 'rule_inactive' };
  }
  const rule = rules.getVersion(job.ruleId, job.ruleVersion);
  try {
    const source = ruleSource(sources, rule.spec.sourceId);
    if (source.ref !== rule.sourceRef) return { status: 'skipped', reason: 'source_changed' };
    const response = await esSearch(runtimeOf(source.record), searchBody(rule, source.record, job), {
      ...options, timeoutMs: REQUEST_MS, requireIndices: true,
    });
    if (rules.activeGeneration(job.ruleId, job.ruleVersion) !== job.generation) return { status: 'skipped', reason: 'rule_inactive' };
    if (ruleSource(sources, rule.spec.sourceId).ref !== source.ref) return { status: 'skipped', reason: 'source_changed' };
    return summarize(response, job);
  } catch (error) {
    if (error instanceof LogRuleValidationError) return { status: 'skipped', reason: 'source_changed' };
    throw error;
  }
}
