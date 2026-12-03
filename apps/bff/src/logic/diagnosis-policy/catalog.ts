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

import type { NativeSpan } from '@skywalking-horizon-ui/api-client';
import { analyzeNativeTrace } from '../diagnosis/native-rules.js';
import { MODEL_RULE_IDS, type ModelRuleId } from './model.js';

const CATALOG_VERSION = 'diagnosis-policy/v1';
const PROMPT_INSTRUCTIONS = [
  'Select one supplied native diagnosis rule to review first.',
  'Return only its exact rule ID. Priority does not establish root cause or wider impact.',
  'Do not request tools, credentials, raw logs or SQL parameters.',
] as const;

export const LOG_MODEL_PROMPT = [
  'Choose one supplied next check for a single log observation. Return only its exact ID.',
  'A keyword mention is not proof of a cause. Recommend evidence to check, not a business or system conclusion.',
  'L-VERIFY-TIMEOUT: verify timeout boundaries with dependency timing.',
  'L-VERIFY-CONNECTION: verify dependency connectivity and resets.',
  'L-VERIFY-RESOURCE: compare resource metrics at the time of the log.',
  'L-CORRELATE-TRACE: compare authorized Trace evidence with the log window.',
  'L-REVIEW-WINDOW: inspect nearby events in the same source.',
  'L-COMPARE-LEVELS: compare warning and error trends across nearby events.',
  'Do not request tools or raw data.',
] as const;

/** 多轮日志调查只把本地映射的信号、计数和覆盖状态交给模型；候选查询由 BFF 生成。 */
export const INVESTIGATION_MODEL_PROMPT = [
  'Choose one supplied next read-only log query for this investigation, or "stop". Return only its exact ID.',
  'The supplied text lines are locally derived signals, counts and coverage only. No log text, service names, index names or identifiers are included, so do not ask for them.',
  'exact-trace: read the one Trace ID observed most often. exact-request: read the one request ID observed most often.',
  'nearby-instance: read a narrow window from the instance that logged the earliest strong symptom. Its relation is only possibly related.',
  'check-symptom: search one observed symptom term to see how far it spreads. alternate-terms: widen the original keywords or drop a tag filter.',
  'stop: the bounded evidence is already enough for an answer. Prefer exact identifiers over a broader search.',
  'A keyword mention is not proof of a cause. Do not request tools, a query of your own, or raw evidence.',
] as const;

export const DIAGNOSIS_CATALOG = {
  version: CATALOG_VERSION,
  prompt: PROMPT_INSTRUCTIONS,
  workflow: [
    'Freeze the approved policy version for the run.',
    'Analyze authorized evidence with native rules.',
    'Use a model only if its saved configuration can be verified and the quota and circuit allow it.',
    'For explicitly requested log AI analysis, send only candidate next-check IDs.',
    'Keep authorized evidence and rule findings when the model is unavailable.',
  ],
} as const;

export const RULE_CATEGORIES = {
  'R-DB-SLOW': ['Slow SQL', 'Reports a slow database span carrying SQL evidence, not database server execution time.'],
  'R-POOL-WAIT': ['Connection pool wait', 'Reports slow connection acquisition without guessing how much time was spent waiting in the pool.'],
  'R-SQL-REPEAT': ['Repeated SQL', 'Reports the same SQL text observed repeatedly within one trace without exposing the SQL text.'],
  'R-ASYNC-QUEUE': ['Asynchronous queue wait', 'Requires ordered enqueue and dequeue timestamps to measure queue wait.'],
  'R-LOCK-WAIT': ['Database lock wait', 'Requires an explicit lock wait duration and a database session.'],
  'R-RPC-SLOW': ['Slow remote call', 'Reports a slow outbound span without attributing the time to the remote service or network.'],
} as const satisfies Record<ModelRuleId, readonly [string, string]>;

const TRACE_ID = 'golden-native-trace';
const SQL_TAG = 'db.statement';
const SQL = { [SQL_TAG]: 'SELECT 1 FROM synthetic_orders' };

function span(spanId: number, fields: Partial<NativeSpan>, tags: Record<string, string> = {}): NativeSpan {
  return {
    traceId: TRACE_ID, segmentId: 'synthetic-segment', spanId, parentSpanId: 0, refs: [],
    serviceCode: 'synthetic-orders', serviceInstanceName: 'synthetic-instance',
    startTime: 1_000, endTime: 1_900, endpointName: '/orders',
    type: 'Local', peer: '', component: '', isError: false, layer: 'Unknown',
    logs: [], attachedEvents: [], ...fields, tags: Object.entries(tags).map(([key, value]) => ({ key, value })),
  };
}

function sqlSpan(spanId: number, endTime: number, tags: Record<string, string> = SQL): NativeSpan {
  return span(spanId, { type: 'Exit', endpointName: 'executeQuery', layer: 'Database', component: 'postgresql', endTime }, tags);
}

const GOLDEN_CASES = [
  { id: 'slow-sql', rule: 'R-DB-SLOW', spans: () => [sqlSpan(1, 1_650)] },
  { id: 'pool-wait', rule: 'R-POOL-WAIT', spans: () => [
    span(0, { type: 'Entry', parentSpanId: -1, endTime: 2_000 }),
    span(1, { component: 'HikariCP', endpointName: 'getConnection', endTime: 1_300 }),
  ] },
  { id: 'repeated-sql', rule: 'R-SQL-REPEAT', spans: () => Array.from({ length: 10 }, (_, i) => sqlSpan(i + 1, 1_020)) },
  { id: 'async-queue', rule: 'R-ASYNC-QUEUE', spans: () => [span(1, { component: 'executor' }, {
    'queue.submit.time': '900', 'queue.enqueue.time': '1000', 'queue.dequeue.time': '1300',
  })] },
  { id: 'lock-wait', rule: 'R-LOCK-WAIT', spans: () => [sqlSpan(1, 1_850, {
    'db.session.id': 'synthetic-session', 'db.lock.type': 'row', 'db.lock.wait.ms': '650',
  })] },
] as const satisfies readonly { id: string; rule: ModelRuleId; spans: () => NativeSpan[] }[];

export function evaluateGoldenCase(id: typeof GOLDEN_CASES[number]['id']) {
  const sample = GOLDEN_CASES.find((item) => item.id === id);
  if (!sample) throw new Error('Unknown golden case');
  const report = analyzeNativeTrace(TRACE_ID, sample.spans());
  const findingIds = report.ruleReport.findings.map((finding) => finding.ruleId);
  const hit = findingIds.length === 1 && findingIds[0] === sample.rule
    && report.ruleReport.findings[0]?.evidence.length > 0;
  return { id: sample.id, rule: sample.rule, hit, findingIds, rulesVersion: report.version };
}

export function evaluateGoldenSamples(evaluatedAtMs: number) {
  const cases = GOLDEN_CASES.map(({ id }) => evaluateGoldenCase(id));
  return { evaluatedAtMs, total: cases.length, passed: cases.filter(({ hit }) => hit).length, cases };
}

export const RULE_SUMMARY_TOOL = {
  id: 'rules.summary',
  description: 'Read the definition of one native diagnosis rule.',
  parameters: { ruleId: MODEL_RULE_IDS },
} as const;
