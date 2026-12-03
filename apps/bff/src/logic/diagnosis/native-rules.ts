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
import {
  asyncPhase, createFingerprint, isDatabase, isPoolAcquisition, isPoolComponent, lockWait,
  MAX_ANALYZED_SPANS, observeSpans, safeEndpoint, threadGroups,
  type AsyncPhase, type Fingerprint, type LockWait, type ObservedSpan, type ThreadGroup,
} from './native-evidence.js';
import { groupSql, observedSql, type SqlAggregate } from './native-sql.js';

export const NATIVE_RULES_VERSION = 'native-rules/v1';
const SLOW_MS = 500;
const LOCK_WAIT_MS = 500;
const QUEUE_WAIT_MS = 100;
const POOL_TRACE_FRACTION = 0.1;
const SQL_REPEAT_COUNT = 10;
const MAX_REPORTED_ROWS = 100;

interface TraceStatus {
  traceId: string;
  traceMissing: boolean;
}

export type BusinessOperationLookup = (service: string, endpoint: string) => string | undefined;

interface Operation {
  service: string;
  endpoint: string;
  businessOperation?: string;
  spanRef: string;
  durationMs: number;
  isError: boolean;
}

interface Finding {
  ruleId: string;
  severity: 'critical' | 'warning';
  title: string;
  detail: string;
  evidence: string[];
}

export type NativeRulesReport = TraceStatus & {
  version: string;
  operations: Operation[];
  summary: TraceStatus & {
    note: string | null;
    entryCount: number;
    databaseCount: number;
    inferredCount: number;
    lockWaitCount: number;
    asyncCount: number;
  };
  ruleReport: { traceId: string; modelAvailable: boolean; modelNote: string; findings: Finding[] };
  sql: TraceStatus & { aggregates: SqlAggregate[] };
  locks: TraceStatus & { waits: LockWait[] };
  async: TraceStatus & { phases: AsyncPhase[] };
  threads: TraceStatus & { threads: ThreadGroup[] };
};

function toOperation({ span, service, ref, durationMs }: ObservedSpan, fingerprint: Fingerprint, lookup?: BusinessOperationLookup): Operation {
  const businessOperation = lookup?.(span.serviceCode, span.endpointName);
  return { service, endpoint: safeEndpoint(span.endpointName, fingerprint), spanRef: ref,
    ...(businessOperation ? { businessOperation } : {}),
    durationMs, isError: span.isError === true };
}

function traceDuration(entries: readonly ObservedSpan[]): number {
  let duration = 0;
  for (const entry of entries) {
    // 跨段远程入口也可能没有段内父节点；只有无远程引用的入口可作根入口基准。
    if (entry.span.parentSpanId === -1 && entry.span.refs?.length === 0) {
      duration = Math.max(duration, entry.durationMs);
    }
  }
  return duration;
}

function hasRemotePeer({ span }: ObservedSpan): boolean {
  return typeof span.peer === 'string' && span.peer.length <= 256 && !/^(?:\s*|n\/a|unknown)$/i.test(span.peer.trim());
}

function isSlowSql(observation: ObservedSpan): boolean {
  return observation.durationMs >= SLOW_MS && isDatabase(observation)
    && !isPoolComponent(observation) && observedSql(observation) !== undefined;
}

function isSlowPoolAcquisition(observation: ObservedSpan, rootMs: number): boolean {
  const { durationMs } = observation;
  return durationMs > 0 && isPoolAcquisition(observation)
    && (durationMs >= SLOW_MS || (rootMs > 0 && durationMs >= rootMs * POOL_TRACE_FRACTION));
}

function isSlowOutbound(observation: ObservedSpan): boolean {
  return observation.type === 'exit' && observation.durationMs >= SLOW_MS
    && !isDatabase(observation) && !isPoolComponent(observation) && hasRemotePeer(observation);
}

function spanFindings(observation: ObservedSpan, rootMs: number, lock?: LockWait, phase?: AsyncPhase): Finding[] {
  const { durationMs, ref } = observation;
  const evidence = [ref];
  const findings: Finding[] = [];
  if (isSlowSql(observation)) {
    findings.push({ ruleId: 'R-DB-SLOW', severity: 'critical', title: 'Slow SQL span', evidence,
      detail: `The database span with a SQL statement tag took ${durationMs} ms; this is span duration, not server execution time.` });
  }
  if (isSlowPoolAcquisition(observation, rootMs)) {
    findings.push({ ruleId: 'R-POOL-WAIT', severity: 'warning', title: 'Slow connection acquisition', evidence,
      detail: `The pool acquisition span took ${durationMs} ms. The span does not distinguish queueing from other acquisition work.` });
  }
  if (lock?.verified && lock.waitMs >= LOCK_WAIT_MS) {
    findings.push({ ruleId: 'R-LOCK-WAIT', severity: 'critical', title: 'Database lock wait', evidence,
      detail: `The span reports a ${lock.waitMs} ms lock wait and a database session or connection identifier.` });
  }
  if (phase?.verified && phase.queueWaitMs >= QUEUE_WAIT_MS) {
    findings.push({ ruleId: 'R-ASYNC-QUEUE', severity: 'warning', title: 'Asynchronous queue wait', evidence,
      detail: `Recorded enqueue and dequeue times are ${phase.queueWaitMs} ms apart.` });
  }
  if (isSlowOutbound(observation)) {
    findings.push({ ruleId: 'R-RPC-SLOW', severity: 'warning', title: 'Slow remote call', evidence,
      detail: `The outbound span took ${durationMs} ms. It does not separate remote processing from network time.` });
  }
  return findings;
}

function summaryNote(traceMissing: boolean, inputCount: number, hasDiscardedSpans: boolean, counts: number[]): string | null {
  const notes: string[] = [];
  if (traceMissing) notes.push('No usable native spans for this trace.');
  if (inputCount > MAX_ANALYZED_SPANS) notes.push(`Only the first ${MAX_ANALYZED_SPANS} spans were considered.`);
  if (hasDiscardedSpans) notes.push('Span records with invalid timing or conflicting evidence were ignored.');
  if (counts.some((count) => count > MAX_REPORTED_ROWS)) notes.push(`Each section shows at most ${MAX_REPORTED_ROWS} rows.`);
  return notes.join(' ') || null;
}

export function analyzeNativeTrace(traceId: string, spans: readonly NativeSpan[], lookup?: BusinessOperationLookup): NativeRulesReport {
  const fingerprint = createFingerprint();
  const { observations, hasDiscardedSpans } = observeSpans(traceId, spans);
  const traceMissing = observations.length === 0;
  const status = { traceId, traceMissing };
  const entries = observations.filter(({ type }) => type === 'entry');
  const database = observations.filter((span) => !isPoolComponent(span) && isDatabase(span));
  const rootMs = traceDuration(entries);
  const waits: LockWait[] = [];
  const phases: AsyncPhase[] = [];
  const findings: Finding[] = [];
  for (const observation of observations) {
    const lock = lockWait(observation, fingerprint);
    const phase = asyncPhase(observation, fingerprint);
    if (lock) waits.push(lock);
    if (phase) phases.push(phase);
    findings.push(...spanFindings(observation, rootMs, lock, phase));
  }
  const groups = groupSql(database, fingerprint);
  for (const { aggregate, refs } of groups) {
    if (aggregate.count < SQL_REPEAT_COUNT) break;
    findings.push({ ruleId: 'R-SQL-REPEAT', severity: 'warning', title: 'Repeated SQL statement', evidence: refs,
      detail: `The same SQL statement text was observed ${aggregate.count} times in this trace.` });
  }
  findings.sort((a, b) => Number(b.severity === 'critical') - Number(a.severity === 'critical'));
  const threads = threadGroups(observations, fingerprint);
  const note = summaryNote(traceMissing, spans.length, hasDiscardedSpans,
    [entries.length, findings.length, groups.length, waits.length, phases.length, threads.length]);
  return {
    ...status,
    version: NATIVE_RULES_VERSION,
    operations: entries.slice(0, MAX_REPORTED_ROWS).map((entry) => toOperation(entry, fingerprint, lookup)),
    summary: {
      ...status, note, entryCount: entries.length, databaseCount: database.length, inferredCount: 0,
      lockWaitCount: waits.length, asyncCount: phases.length,
    },
    ruleReport: { traceId, modelAvailable: false, findings: findings.slice(0, MAX_REPORTED_ROWS),
      modelNote: 'Rules only. Findings describe this trace and do not establish a root cause or wider impact.' },
    sql: { ...status, aggregates: groups.slice(0, MAX_REPORTED_ROWS).map(({ aggregate }) => aggregate) },
    locks: { ...status, waits: waits.slice(0, MAX_REPORTED_ROWS) },
    async: { ...status, phases: phases.slice(0, MAX_REPORTED_ROWS) },
    threads: { ...status, threads: threads.slice(0, MAX_REPORTED_ROWS) },
  };
}
