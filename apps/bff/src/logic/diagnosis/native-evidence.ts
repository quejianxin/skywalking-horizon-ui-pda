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

import { createHmac, randomBytes } from 'node:crypto';
import type { NativeSpan } from '@skywalking-horizon-ui/api-client';

export const MAX_ANALYZED_SPANS = 2_000;
const MAX_TAGS_PER_SPAN = 64;
const MAX_SQL_CHARS = 4_096;
const MAX_LABEL_CHARS = 160;
const MAX_SPAN_DURATION_MS = Math.floor(Number.MAX_SAFE_INTEGER / MAX_ANALYZED_SPANS);

export const SQL_TAG = 'db.statement';
export const DB_TYPE_TAG = 'db.type';
const SESSION_TAGS = ['db.session.id', 'db.session', 'pg_backend_pid', 'db.connection.id'] as const;
const LOCK_TYPE_TAGS = ['db.lock.type', 'db.lock.mode'];
const LOCK_EVENT = 'db.wait.event';
const LOCK_WAIT_MS = 'db.lock.wait.ms';
const SUBMIT_TIME = 'queue.submit.time';
const ENQUEUE_TIME = 'queue.enqueue.time';
const DEQUEUE_TIME = 'queue.dequeue.time';
const THREAD_ID_TAGS = ['thread.id', 'thread.id.long'];
const EVIDENCE_TAGS = new Set([
  SQL_TAG, DB_TYPE_TAG, ...SESSION_TAGS, ...LOCK_TYPE_TAGS, LOCK_EVENT, LOCK_WAIT_MS,
  'async', SUBMIT_TIME, ENQUEUE_TIME, DEQUEUE_TIME, ...THREAD_ID_TAGS,
]);

const ASYNC_COMPONENTS = new Set([
  'threadpool', 'thread.pool', 'executor', 'forkjoin', 'async', 'completablefuture',
]);
const DB_COMPONENT = /(?:^|[-_])(?:jdbc|postgresql)(?:$|[-_])/i;
const POOL_COMPONENT = /^(?:hikari(?:cp)?|(?:commons-)?dbcp2?|druid)(?:[-_.]\d+)*$/i;
const POOL_OPERATION = /^(?:(?:hikaricp|dbcp2?|druid)\/)?(?:connection\.(?:waitFor|getConnection)|getConnection)$/i;
const LABEL = /^[a-z\d_.-]+$/i;
const SPAN_SEGMENT_ID = /^[a-z\d_.:-]+$/i;
const WITHHELD = 'Withheld';
const ROUTE_METHOD = /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|TRACE|CONNECT) /;
const ROUTE_PARAMETER = /^(?::[a-z][a-z\d_]*|\{[a-z][a-z\d_]*\})$/i;
const MAX_QUEUE_INTERVAL_MS = 24 * 60 * 60 * 1_000;
const MISSING_ID = /^(?:0|null|none|unknown|false|undefined|n\/a)$/i;

export type Fingerprint = (domain: 'sql' | 'session' | 'thread' | 'endpoint', value: string) => string;

export function createFingerprint(): Fingerprint {
  // 每份报告使用独立密钥，避免枚举低熵值，也不提供跨报告关联能力。
  const key = randomBytes(32);
  return (domain, value) => createHmac('sha256', key).update(domain).update('\0').update(value, 'utf16le').digest('hex');
}

export interface ObservedSpan {
  span: NativeSpan;
  ref: string;
  durationMs: number;
  service: string;
  component: string;
  type: string;
  tags: ReadonlyMap<string, string>;
}

function boundedText(value: string, max = MAX_LABEL_CHARS): string | undefined {
  return typeof value === 'string' && value.length <= max && value.trim() !== '' ? value : undefined;
}

function safeLabel(value: string): string {
  const text = boundedText(value);
  return text && LABEL.test(text) ? text : WITHHELD;
}

function evidenceTags(tags: NativeSpan['tags']): ReadonlyMap<string, string> {
  const values = new Map<string, string>();
  const seen = new Set<string>();
  // 整个标签集超限时，不能排除截断尾部存在互相冲突的证据。
  if (!Array.isArray(tags) || tags.length > MAX_TAGS_PER_SPAN) return values;
  for (const tag of tags) {
    if (!tag || !EVIDENCE_TAGS.has(tag.key)) continue;
    const text = boundedText(tag.value, tag.key === SQL_TAG ? MAX_SQL_CHARS : MAX_LABEL_CHARS);
    if (seen.has(tag.key) && values.get(tag.key) !== text) values.delete(tag.key);
    if (!seen.has(tag.key) && text !== undefined) values.set(tag.key, text);
    seen.add(tag.key);
  }
  return values;
}

function spanDuration({ startTime, endTime }: NativeSpan): number | undefined {
  if (!Number.isSafeInteger(startTime) || !Number.isSafeInteger(endTime) || startTime < 0) return undefined;
  const duration = endTime - startTime;
  return duration >= 0 && duration <= MAX_SPAN_DURATION_MS ? duration : undefined;
}

function comparisonFields({ span, component, type }: ObservedSpan): unknown[] {
  return [component, type, span.startTime, span.endTime, span.parentSpanId, span.isError, span.refs?.length === 0,
    boundedText(span.serviceCode), boundedText(span.serviceInstanceName), boundedText(span.endpointName),
    boundedText(span.layer), boundedText(span.peer, 256)];
}

function sameObservation(left: ObservedSpan, right: ObservedSpan): boolean {
  const fields = comparisonFields(right);
  return comparisonFields(left).every((field, index) => field === fields[index])
    && left.tags.size === right.tags.size && [...left.tags].every(([key, value]) => right.tags.get(key) === value);
}

function readObservation(span: NativeSpan, ref: string): ObservedSpan | undefined {
  const durationMs = spanDuration(span);
  if (durationMs === undefined) return undefined;
  return {
    span, ref, durationMs, service: safeLabel(span.serviceCode),
    component: boundedText(span.component)?.toLowerCase() ?? '',
    type: boundedText(span.type)?.toLowerCase() ?? '', tags: evidenceTags(span.tags),
  };
}

function spanReference({ segmentId, spanId }: NativeSpan): string | undefined {
  const segment = boundedText(segmentId);
  return segment && SPAN_SEGMENT_ID.test(segment) && Number.isSafeInteger(spanId) && spanId >= 0
    ? `${segment}#${spanId}` : undefined;
}

export function observeSpans(traceId: string, spans: readonly NativeSpan[]): { observations: ObservedSpan[]; hasDiscardedSpans: boolean } {
  const observed = new Map<string, ObservedSpan>();
  const excluded = new Set<string>();
  for (const span of spans.slice(0, MAX_ANALYZED_SPANS)) {
    if (!span || span.traceId !== traceId) continue;
    const ref = spanReference(span);
    if (!ref || excluded.has(ref)) continue;
    const previous = observed.get(ref);
    const current = readObservation(span, ref);
    if (current && (!previous || sameObservation(previous, current))) {
      observed.set(ref, current);
      continue;
    }
    observed.delete(ref);
    excluded.add(ref);
  }
  return { observations: [...observed.values()], hasDiscardedSpans: excluded.size > 0 };
}

function displayPath(path: string): string {
  // NativeSpan 不区分模板与请求实际路径，不能仅凭字面格式判定哪段没有敏感值。
  return path.split('/').map((part) => {
    if (ROUTE_PARAMETER.test(part)) return ':param';
    return part ? ':redacted' : '';
  }).join('/');
}

export function safeEndpoint(value: string, fingerprint: Fingerprint): string {
  const text = boundedText(value);
  if (!text) return WITHHELD;
  const method = text.match(ROUTE_METHOD)?.[0] ?? '';
  const path = text.slice(method.length).split(/[?#]/, 1)[0];
  const isPath = path?.startsWith('/') && !path.startsWith('//');
  const display = isPath ? method + displayPath(path) : WITHHELD;
  const label = fingerprint('endpoint', isPath ? method + path : text).slice(0, 32);
  return `${display} [${label}]`;
}

export function isPoolComponent({ component }: ObservedSpan): boolean {
  return POOL_COMPONENT.test(component);
}

export function isPoolAcquisition(observed: ObservedSpan): boolean {
  return isPoolComponent(observed) && POOL_OPERATION.test(boundedText(observed.span.endpointName) ?? '');
}

export function isSqlDriver({ component }: ObservedSpan): boolean {
  return DB_COMPONENT.test(component);
}

export function isDatabase(observation: ObservedSpan): boolean {
  return boundedText(observation.span.layer)?.toLowerCase() === 'database' || isSqlDriver(observation);
}

function timeTag(tags: ObservedSpan['tags'], key: string): number | undefined {
  const raw = tags.get(key)?.trim();
  if (!raw || !/^\d{1,16}$/.test(raw)) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : undefined;
}

export interface LockWait {
  sessionId: string | null;
  lockType: string | null;
  waitMs: number;
  verified: boolean;
  note: string;
}

function uniqueTag(tags: ObservedSpan['tags'], keys: readonly string[]): string | undefined {
  const values = new Set(keys.flatMap((key) => {
    const value = tags.get(key)?.trim();
    return value === undefined ? [] : [value];
  }));
  return values.size === 1 ? values.values().next().value : undefined;
}

function sessionIdentity({ span, tags }: ObservedSpan): string | undefined {
  const [idKey, sessionKey, pidKey, connectionKey] = SESSION_TAGS;
  const session = uniqueTag(tags, [idKey, sessionKey]);
  const pid = tags.get(pidKey)?.trim();
  const connection = tags.get(connectionKey)?.trim();
  const value = tags.has(idKey) || tags.has(sessionKey) ? session : pid ?? connection;
  if (!value || MISSING_ID.test(value) || !SPAN_SEGMENT_ID.test(value)) return undefined;
  if (value === pid && !session && !/^[1-9]\d{0,9}$/.test(pid)) return undefined;
  const source = session !== undefined ? idKey : pid !== undefined ? pidKey : connectionKey;
  return JSON.stringify([boundedText(span.serviceCode), boundedText(span.serviceInstanceName),
    boundedText(span.peer, 256), source, value]);
}

export function lockWait(observation: ObservedSpan, fingerprint: Fingerprint): LockWait | undefined {
  if (isPoolComponent(observation) || !isDatabase(observation)) return undefined;
  const { durationMs, tags } = observation;
  const hasLock = LOCK_TYPE_TAGS.some((key) => tags.has(key)) || /^lock(?:$|[ :])/i.test(tags.get(LOCK_EVENT) ?? '');
  if (!hasLock && !tags.has(LOCK_WAIT_MS)) return undefined;
  const duration = timeTag(tags, LOCK_WAIT_MS);
  const waitMs = duration !== undefined && duration <= durationMs ? duration : undefined;
  const identity = sessionIdentity(observation);
  const verified = identity !== undefined && waitMs !== undefined;
  return {
    sessionId: identity === undefined ? null : `session-${fingerprint('session', identity)}`,
    lockType: hasLock ? 'Lock' : null,
    waitMs: waitMs ?? 0,
    verified,
    note: verified ? 'Database session or connection identifier and explicit lock-wait duration observed.'
      : 'No verified database session or lock-wait duration. A missing duration is displayed as zero, not measured.',
  };
}

export interface AsyncPhase {
  serviceCode: string;
  endpointName: string;
  enqueueMs: number;
  queueWaitMs: number;
  executeMs: number;
  verified: boolean;
  note: string;
}

export function asyncPhase(observed: ObservedSpan, fingerprint: Fingerprint): AsyncPhase | undefined {
  const { span, tags, component, service } = observed;
  const hasQueueEvidence = tags.has(ENQUEUE_TIME) || tags.has(DEQUEUE_TIME);
  if (!hasQueueEvidence && !ASYNC_COMPONENTS.has(component) && tags.get('async')?.trim().toLowerCase() !== 'true') {
    return undefined;
  }
  const enqueue = timeTag(tags, ENQUEUE_TIME) ?? 0;
  const dequeue = timeTag(tags, DEQUEUE_TIME) ?? 0;
  const queueWaitMs = dequeue - enqueue;
  const verified = isMeasuredQueue(span, enqueue, dequeue, queueWaitMs);
  const enqueueMs = measuredEnqueue(tags, enqueue, span.endTime);
  return {
    serviceCode: service,
    endpointName: safeEndpoint(span.endpointName, fingerprint),
    enqueueMs: enqueueMs ?? 0,
    queueWaitMs: verified ? queueWaitMs : 0,
    executeMs: verified ? span.endTime - dequeue : 0,
    verified,
    note: asyncNote(verified, enqueueMs !== undefined),
  };
}

function isMeasuredQueue(span: NativeSpan, enqueue: number, dequeue: number, queueWaitMs: number): boolean {
  // 队列时间按毫秒解释，出队必须落在实际 Span 区间；超长差值不推定为同一时钟。
  return enqueue > 0 && queueWaitMs >= 0 && queueWaitMs <= MAX_QUEUE_INTERVAL_MS
    && dequeue >= span.startTime && dequeue <= span.endTime;
}

function measuredEnqueue(tags: ObservedSpan['tags'], enqueue: number, end: number): number | undefined {
  const submit = timeTag(tags, SUBMIT_TIME) ?? 0;
  const interval = enqueue - submit;
  return submit > 0 && enqueue <= end && interval >= 0 && interval <= MAX_QUEUE_INTERVAL_MS ? interval : undefined;
}

function asyncNote(verified: boolean, hasEnqueueDuration: boolean): string {
  const base = verified ? 'Ordered queue timestamps observed. Execution is the remaining span duration after dequeue.'
    : 'Queue and execution durations are unknown; a missing duration is displayed as zero, not measured.';
  return hasEnqueueDuration ? base : `${base} No valid submit-to-enqueue duration.`;
}

export interface ThreadGroup {
  serviceInstance: string;
  threadKey: string;
  threadName: string;
  spanCount: number;
  totalMs: number;
  maxMs: number;
}

export function threadGroups(spans: readonly ObservedSpan[], fingerprint: Fingerprint): ThreadGroup[] {
  const groups = new Map<string, ThreadGroup>();
  for (const { span, tags, durationMs } of spans) {
    const instance = boundedText(span.serviceInstanceName);
    const service = boundedText(span.serviceCode);
    const id = uniqueTag(tags, THREAD_ID_TAGS);
    // 线程名不能唯一标识 JVM 内的线程，且可能含任务或客户数据。
    if (!service || !instance || !id || !/^[1-9]\d{0,18}$/.test(id)) continue;
    const key = JSON.stringify([service, instance, id]);
    const previous = groups.get(key);
    groups.set(key, {
      serviceInstance: safeLabel(instance),
      threadKey: previous?.threadKey ?? `thread-${fingerprint('thread', key)}`,
      threadName: WITHHELD,
      spanCount: (previous?.spanCount ?? 0) + 1,
      totalMs: (previous?.totalMs ?? 0) + durationMs,
      maxMs: Math.max(previous?.maxMs ?? 0, durationMs),
    });
  }
  return [...groups.values()].sort((a, b) => b.totalMs - a.totalMs);
}
