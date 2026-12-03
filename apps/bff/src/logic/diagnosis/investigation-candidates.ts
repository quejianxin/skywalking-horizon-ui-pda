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
 * 下一轮查询只由本机根据已采证据生成，查询参数和窗口不会经过模型。
 */

import type {
  InvestigationReason, InvestigationSearch, InvestigationSignal, InvestigationWindow, LogTagFilter,
} from '@skywalking-horizon-ui/api-client';
import type { MappedRow } from './investigation-evidence.js';

export const NEARBY_WINDOW_MS = 5 * 60 * 1_000;

export interface InvestigationQueryPlan {
  reason: Exclude<InvestigationReason, 'initial'>;
  window: InvestigationWindow;
  /** 写入报告的查询摘要。 */
  display: {
    expression?: string;
    keywords?: string[];
    tags?: LogTagFilter[];
    traceId?: string;
    serviceId?: string;
    instanceId?: string;
    exactFields?: { field: string; value: string }[];
  };
  oap?: {
    serviceId: string | null;
    instanceId: string | null;
    traceId?: string;
    keywords?: string[];
    tags?: LogTagFilter[];
  };
  es?: { expression: string };
  requestKey?: string;
}

export interface CandidateInput {
  source: 'oap' | 'elasticsearch';
  initial: InvestigationSearch;
  /** ES 数据源的 trace id 字段；OAP 不需要。 */
  traceField?: string;
  evidence: readonly MappedRow[];
  intent: readonly InvestigationSignal[];
  used: ReadonlySet<InvestigationReason>;
}

const SIGNAL_ORDER: readonly InvestigationSignal[] = ['timeout', 'connection', 'resource', 'exception'];
const SYMPTOM_TERMS: Record<InvestigationSignal, string> = {
  timeout: 'timeout', connection: 'connection', resource: 'memory', exception: 'exception',
};

/** SLS 短语只认反斜杠转义，字段名已在来源侧校验过字符集。 */
function quote(value: string): string {
  return `"${value.replace(/[\\"]/g, '\\$&')}"`;
}

function scopedExpression(initial: InvestigationSearch, next: string): string {
  return initial.source === 'elasticsearch' && initial.query ? `(${initial.query}) AND (${next})` : next;
}

function clampWindow(startMs: number, endMs: number, bounds: InvestigationWindow): InvestigationWindow {
  const start = Math.max(startMs, bounds.startMs);
  const end = Math.min(endMs, bounds.endMs);
  return end > start ? { startMs: start, endMs: end } : { startMs: bounds.startMs, endMs: bounds.endMs };
}

function mostFrequent<T>(items: readonly T[], keyOf: (item: T) => string): T | null {
  const counts = new Map<string, { item: T; count: number }>();
  for (const item of items) {
    const key = keyOf(item);
    const entry = counts.get(key);
    counts.set(key, { item, count: (entry?.count ?? 0) + 1 });
  }
  let best: { item: T; count: number } | null = null;
  for (const entry of counts.values()) {
    if (!best || entry.count > best.count) best = entry;
  }
  return best?.item ?? null;
}

function traceCandidate(input: CandidateInput): InvestigationQueryPlan | null {
  if (input.used.has('exact-trace')) return null;
  const pool = input.evidence.map(({ log }) => log).filter((log) => log.traceId !== null);
  const picked = mostFrequent(pool, (log) => log.traceId ?? '');
  const traceId = picked?.traceId;
  if (!traceId) return null;
  const window = { startMs: input.initial.startMs, endMs: input.initial.endMs };
  if (input.source === 'oap') {
    return {
      reason: 'exact-trace', window, display: { traceId },
      oap: { serviceId: null, instanceId: null, traceId, tags: input.initial.source === 'oap' ? input.initial.tags : [] },
    };
  }
  if (!input.traceField) return null;
  const expression = scopedExpression(input.initial, `${input.traceField}:${quote(traceId)}`);
  return { reason: 'exact-trace', window, display: { expression, traceId }, es: { expression } };
}

function requestCandidate(input: CandidateInput): InvestigationQueryPlan | null {
  if (input.used.has('exact-request')) return null;
  const pool = input.evidence.filter(({ correlation, requestField }) => correlation.requestKey && requestField);
  const picked = mostFrequent(pool, ({ correlation }) => correlation.requestKey ?? '');
  const requestKey = picked?.correlation.requestKey;
  const namespace = picked?.correlation.requestNamespace;
  if (!picked?.requestField || !picked.log.requestId || !requestKey || !namespace) return null;
  const window = { startMs: input.initial.startMs, endMs: input.initial.endMs };
  const exactFields = [
    { field: picked.requestField, value: picked.log.requestId }, { field: 'request.namespace', value: namespace },
  ];
  if (input.initial.source === 'oap') {
    const tags = [...input.initial.tags, ...exactFields.map(({ field, value }) => ({ key: field, value }))];
    return { reason: 'exact-request', window, requestKey, display: { exactFields }, oap: { serviceId: null, instanceId: null, tags } };
  }
  const expression = scopedExpression(input.initial, exactFields.map(({ field, value }) => `${field}:${quote(value)}`).join(' AND '));
  return { reason: 'exact-request', window, requestKey, display: { expression, exactFields }, es: { expression } };
}

function nearbyCandidate(input: CandidateInput): InvestigationQueryPlan | null {
  if (input.source !== 'oap' || input.used.has('nearby-instance')) return null;
  const strong = input.evidence.map(({ log }) => log)
    .filter((log) => log.locator.kind === 'oap' && log.locator.instanceId && log.locator.serviceId)
    .filter((log) => log.level === 'error' || log.signals.length > 0)
    .sort((left, right) => left.timestamp - right.timestamp);
  const earliest = strong[0];
  if (!earliest || earliest.locator.kind !== 'oap' || !earliest.locator.instanceId || !earliest.locator.serviceId) return null;
  const window = clampWindow(
    earliest.timestamp - NEARBY_WINDOW_MS,
    earliest.timestamp + NEARBY_WINDOW_MS,
    { startMs: input.initial.startMs, endMs: input.initial.endMs },
  );
  const { serviceId, instanceId } = earliest.locator;
  return {
    reason: 'nearby-instance', window, display: { serviceId, instanceId },
    oap: { serviceId, instanceId, tags: input.initial.source === 'oap' ? input.initial.tags : [] },
  };
}

function observedSignal(input: CandidateInput): InvestigationSignal | null {
  const counts = new Map<InvestigationSignal, number>();
  for (const { log } of input.evidence) {
    for (const signal of log.signals) counts.set(signal, (counts.get(signal) ?? 0) + 1);
  }
  const ranked = SIGNAL_ORDER
    .map((signal) => ({ signal, count: counts.get(signal) ?? 0 }))
    .filter(({ count }) => count > 0)
    .sort((left, right) => right.count - left.count);
  if (ranked[0]) return ranked[0].signal;
  return SIGNAL_ORDER.find((signal) => input.intent.includes(signal)) ?? null;
}

function symptomCandidate(input: CandidateInput): InvestigationQueryPlan | null {
  if (input.used.has('check-symptom')) return null;
  const signal = observedSignal(input);
  if (!signal) return null;
  const term = SYMPTOM_TERMS[signal];
  const window = { startMs: input.initial.startMs, endMs: input.initial.endMs };
  if (input.initial.source === 'oap') {
    if (input.initial.keywords.length === 1 && input.initial.keywords[0] === term) return null;
    return {
      reason: 'check-symptom', window, display: { keywords: [term] },
      oap: { serviceId: null, instanceId: null, keywords: [term], tags: input.initial.tags },
    };
  }
  const expression = scopedExpression(input.initial, term);
  return { reason: 'check-symptom', window, display: { expression, keywords: [term] }, es: { expression } };
}

function alternateCandidate(input: CandidateInput): InvestigationQueryPlan | null {
  if (input.source !== 'oap' || input.used.has('alternate-terms')) return null;
  if (input.initial.source !== 'oap') return null;
  const { keywords, tags } = input.initial;
  if (keywords.length < 2) return null;
  const nextKeywords = keywords.slice(0, 1);
  const window = { startMs: input.initial.startMs, endMs: input.initial.endMs };
  return {
    reason: 'alternate-terms', window,
    display: { keywords: nextKeywords },
    oap: { serviceId: null, instanceId: null, keywords: nextKeywords, tags },
  };
}

/** 优先用已验证的标识，再尝试时间邻域与症状。 */
export function planCandidates(input: CandidateInput): InvestigationQueryPlan[] {
  return [
    traceCandidate(input), requestCandidate(input), nearbyCandidate(input), symptomCandidate(input), alternateCandidate(input),
  ].filter((plan): plan is InvestigationQueryPlan => plan !== null);
}
