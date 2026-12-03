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

import type { NativeSpanTiming, TimingIssue } from './nativeTraceTiming';

interface TimedSpan extends NativeSpanTiming {
  readonly position: number;
  readonly criticalMs: number | null;
}

interface SpanGroup {
  readonly key: string;
  readonly name: string;
  readonly service: string;
  readonly spans: TimedSpan[];
}

export type StatSortKey = 'inclusive' | 'avg' | 'max' | 'exclusive' | 'overlap' | 'async' | 'critical';
export interface NativeStatRow extends SpanGroup, Readonly<Record<StatSortKey, number | null>> {
  readonly issues: readonly TimingIssue[];
  readonly components: readonly { name: string; count: number }[];
}

const COMPONENT_ICON_LIMIT = 3;

function groupSpans(rows: readonly NativeSpanTiming[], criticalByIndex?: ReadonlyMap<number, number>): SpanGroup[] {
  const groups = new Map<string, SpanGroup>();
  rows.forEach((row, position) => {
    const { endpointName, component, peer, serviceCode: service } = row.span;
    const name = endpointName || component || peer || '—';
    const key = JSON.stringify([service, name]);
    const group = groups.get(key) ?? { key, name, service, spans: [] };
    group.spans.push({ ...row, criticalMs: criticalByIndex?.get(position) ?? null, position });
    groups.set(key, group);
  });
  return Array.from(groups.values());
}

function componentCounts(rows: readonly TimedSpan[]): NativeStatRow['components'] {
  const counts = new Map<string, number>();
  for (const { span: { component } } of rows) {
    if (component) counts.set(component, (counts.get(component) ?? 0) + 1);
  }
  return Array.from(counts, ([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, COMPONENT_ICON_LIMIT);
}

function durationStats(samples: readonly (number | null)[]): { total: number; max: number; avg: number } | null {
  if (samples.length === 0) return null;
  let total = 0;
  let max = 0;
  for (const value of samples) {
    if (value === null) return null;
    total += value;
    max = Math.max(max, value);
  }
  return Number.isSafeInteger(total) ? { total, max, avg: total / samples.length } : null;
}

function summarize(group: SpanGroup): NativeStatRow {
  const { spans } = group;
  const inclusive = durationStats(spans.map((span) => span.inclusiveMs));
  return {
    ...group,
    inclusive: inclusive?.total ?? null,
    avg: inclusive?.avg ?? null,
    max: inclusive?.max ?? null,
    exclusive: durationStats(spans.map((span) => span.exclusiveMs))?.total ?? null,
    overlap: durationStats(spans.map((span) => span.overlapMs))?.total ?? null,
    async: durationStats(spans.flatMap((span) => span.asyncMs === undefined ? [] : [span.asyncMs]))?.total ?? null,
    critical: durationStats(spans.flatMap((span) => span.criticalMs === null ? [] : [span.criticalMs]))?.total ?? null,
    components: componentCounts(spans),
    issues: Array.from(new Set(spans.flatMap((span) => [...span.issues]))),
  };
}

export function groupNativeTraceStats(
  rows: readonly NativeSpanTiming[], criticalByIndex?: ReadonlyMap<number, number>,
): NativeStatRow[] {
  return groupSpans(rows, criticalByIndex).map(summarize);
}
