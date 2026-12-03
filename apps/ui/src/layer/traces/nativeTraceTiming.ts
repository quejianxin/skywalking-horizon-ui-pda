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

const INVALID_TIME = 'invalidTime';
const UNRESOLVED_PARENT = 'unresolvedParent';

export type TimingIssue = 'async' | 'crossClock' | 'clockOrder' | typeof INVALID_TIME | typeof UNRESOLVED_PARENT;

export interface NativeSpanTiming {
  readonly span: NativeSpan;
  readonly inclusiveMs: number | null;
  readonly exclusiveMs: number | null;
  readonly overlapMs: number | null;
  readonly asyncMs: number | null | undefined;
  readonly issues: ReadonlySet<TimingIssue>;
}

interface ObservedCriticalPath {
  readonly knownMs: number;
  readonly unresolvedMs: number;
  readonly byIndex: ReadonlyMap<number, number>;
}

interface Interval {
  readonly start: number;
  readonly end: number;
}
interface Child extends Interval {
  readonly index: number;
}
interface Observation {
  readonly span: NativeSpan;
  readonly interval: Interval | null;
  readonly issues: Set<TimingIssue>;
}
type SpanIndex = ReadonlyMap<string, number | null>;

const ROOT_PARENT_ID = -1;
const CROSS_THREAD = 'CROSS_THREAD';
const CROSS_PROCESS = 'CROSS_PROCESS';

function spanKey(traceId: string, segmentId: string, spanId: number): string {
  return JSON.stringify([traceId, segmentId, spanId]);
}

function readInterval(span: NativeSpan): Interval | null {
  const { startTime: start, endTime: end } = span;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) return null;
  return { start, end };
}

function indexSpans(observations: readonly Observation[]): SpanIndex {
  const index = new Map<string, number | null>();
  observations.forEach(({ span, issues }, position) => {
    if (!span.traceId || !span.segmentId || !Number.isSafeInteger(span.spanId) || span.spanId < 0) {
      issues.add(UNRESOLVED_PARENT);
      return;
    }
    const key = spanKey(span.traceId, span.segmentId, span.spanId);
    const existing = index.get(key);
    if (existing === undefined) {
      index.set(key, position);
    } else {
      if (existing !== null) observations[existing].issues.add(UNRESOLVED_PARENT);
      issues.add(UNRESOLVED_PARENT);
      index.set(key, null);
    }
  });
  return index;
}

function containsInterval(parent: Interval | null, child: Interval | null): child is Interval {
  return parent !== null && child !== null && parent.start <= child.start && child.end <= parent.end;
}

function relateLocalChild(
  observations: readonly Observation[],
  index: SpanIndex,
  children: Map<number, Child[]>,
  position: number,
): void {
  const { span, interval, issues } = observations[position];
  if (span.parentSpanId === ROOT_PARENT_ID) return;
  const parentKey = spanKey(span.traceId, span.segmentId, span.parentSpanId);
  const parentPosition = index.get(parentKey);
  if (parentPosition == null || parentPosition === position) {
    issues.add(UNRESOLVED_PARENT);
    return;
  }
  const parent = observations[parentPosition];
  if (index.get(spanKey(span.traceId, span.segmentId, span.spanId)) !== position) {
    parent.issues.add(UNRESOLVED_PARENT);
    return;
  }
  if ((span.refs ?? []).some((ref) => spanKey(ref.traceId, ref.parentSegmentId, ref.parentSpanId) === parentKey)) return;
  if (!containsInterval(parent.interval, interval)) {
    issues.add(INVALID_TIME);
    parent.issues.add(INVALID_TIME);
    return;
  }
  const localChildren = children.get(parentPosition) ?? [];
  localChildren.push({ ...interval, index: position });
  children.set(parentPosition, localChildren);
}

function referenceIssue(type: string): TimingIssue {
  if (type === CROSS_THREAD) return 'async';
  if (type === CROSS_PROCESS) return 'crossClock';
  return UNRESOLVED_PARENT;
}

function markReferences(observations: readonly Observation[], index: SpanIndex, observation: Observation): void {
  for (const ref of observation.span.refs ?? []) {
    const issue = referenceIssue(ref.type);
    observation.issues.add(issue);
    const position = index.get(spanKey(ref.traceId, ref.parentSegmentId, ref.parentSpanId));
    if (position == null) continue;
    const parent = observations[position];
    parent.issues.add(issue);
    // 原始时间先后颠倒是异常信号，不是跨进程时钟偏移量，不能用来校准。
    if (issue === 'crossClock' && observation.interval && parent.interval && observation.interval.start < parent.interval.start) {
      observation.issues.add('clockOrder');
    }
  }
}

/** 计算子区间并集及至少两个子 Span 重叠的时长；三重重叠仍只计一次。 */
function measureChildren(children: readonly Child[]): { covered: number; overlap: number } {
  const edges = children.flatMap(({ start, end }) => [{ at: start, count: 1 }, { at: end, count: -1 }]);
  edges.sort((a, b) => a.at - b.at);
  let previous = edges[0]?.at ?? 0;
  let active = 0;
  let covered = 0;
  let overlap = 0;
  for (const edge of edges) {
    const elapsed = edge.at - previous;
    if (active > 0) covered += elapsed;
    if (active > 1) overlap += elapsed;
    active += edge.count;
    previous = edge.at;
  }
  return { covered, overlap };
}

function markCyclicBranches(observations: readonly Observation[], children: ReadonlyMap<number, readonly Child[]>): void {
  const withParent = new Set(Array.from(children.values()).flatMap((list) => list.map(({ index }) => index)));
  const pending = observations.flatMap((_, index) => withParent.has(index) ? [] : [index]);
  for (let cursor = 0; cursor < pending.length; cursor += 1) {
    for (const child of children.get(pending[cursor]) ?? []) {
      withParent.delete(child.index);
      pending.push(child.index);
    }
  }
  // 每个节点最多一个已接受的本地父节点，因此剩余节点只能属于环或依附于环。
  for (const index of withParent) observations[index].issues.add(UNRESOLVED_PARENT);
}

function spanTiming(observation: Observation, children: readonly Child[]): NativeSpanTiming {
  const { span, interval, issues } = observation;
  const inclusiveMs = interval ? interval.end - interval.start : null;
  const asyncMs = (span.refs ?? []).some((ref) => ref.type === CROSS_THREAD) ? inclusiveMs : undefined;
  if (inclusiveMs === null || issues.has(INVALID_TIME) || issues.has(UNRESOLVED_PARENT)) {
    return { span, inclusiveMs, exclusiveMs: null, overlapMs: null, asyncMs, issues };
  }
  const { covered, overlap } = measureChildren(children);
  return { span, inclusiveMs, exclusiveMs: inclusiveMs - covered, overlapMs: overlap, asyncMs, issues };
}

function disjointChildren(children: readonly Child[]): ReadonlySet<number> {
  const ordered = children.filter(({ start, end }) => end > start).sort((a, b) => a.start - b.start);
  const disjoint = new Set<number>();
  let previousEnd = Number.NEGATIVE_INFINITY;
  ordered.forEach((child, position) => {
    const nextStart = ordered[position + 1]?.start ?? Number.POSITIVE_INFINITY;
    if (previousEnd <= child.start && child.end <= nextStart) disjoint.add(child.index);
    previousEnd = Math.max(previousEnd, child.end);
  });
  return disjoint;
}

/**
 * 只归因于同一时钟上已观测的串行区段。没有等待/汇合证据时，重叠分支整块留待确认，
 * 不任选其中一条当作关键路径。无法证明是单棵完整的同段树时，不给端到端关键路径。
 */
function observedCriticalPath(
  rows: readonly NativeSpanTiming[],
  children: ReadonlyMap<number, readonly Child[]>,
): ObservedCriticalPath | null {
  const roots = rows.flatMap(({ span }, index) => span.parentSpanId === ROOT_PARENT_ID ? [index] : []);
  if (roots.length !== 1 || rows.some(({ issues }) => issues.size > 0)) return null;
  const root = roots[0];
  const rootDuration = rows[root].inclusiveMs;
  if (rootDuration === null) return null;

  const pending = [root];
  const byIndex = new Map<number, number>();
  let knownMs = 0;
  while (pending.length > 0) {
    const index = pending.pop()!;
    const exclusive = rows[index].exclusiveMs;
    if (exclusive === null) return null;
    byIndex.set(index, exclusive);
    knownMs += exclusive;
    for (const child of disjointChildren(children.get(index) ?? [])) pending.push(child);
  }
  return { knownMs, unresolvedMs: rootDuration - knownMs, byIndex };
}

export function analyzeNativeTraceTiming(spans: readonly NativeSpan[]): {
  readonly rows: readonly NativeSpanTiming[];
  readonly criticalPath: ObservedCriticalPath | null;
} {
  const observations = spans.map((span): Observation => {
    const interval = readInterval(span);
    return { span, interval, issues: new Set(interval ? [] : [INVALID_TIME]) };
  });
  const index = indexSpans(observations);
  const children = new Map<number, Child[]>();
  observations.forEach((observation, position) => {
    relateLocalChild(observations, index, children, position);
    markReferences(observations, index, observation);
  });
  markCyclicBranches(observations, children);
  const rows = observations.map((observation, position) => spanTiming(observation, children.get(position) ?? []));
  return { rows, criticalPath: observedCriticalPath(rows, children) };
}
