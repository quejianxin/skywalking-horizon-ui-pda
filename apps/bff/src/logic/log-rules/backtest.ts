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

import type { LogRuleBacktest, LogRuleBacktestRequest, LogRuleBacktestSample, LogRuleSpec } from '@skywalking-horizon-ui/api-client';
import type { EsRequestOptions } from '../../client/elasticsearch.js';
import type { LogSourceStore } from '../../logs/sources.js';
import { evaluateBoundWindow } from './engine.js';
import { advanceState, evaluateCondition, everyMs, groupKeyOf, idleState, latestWindowEnd, LogRuleValidationError,
  RULE_LIMITS, sizeMs, type StateBefore } from './model.js';
import type { WindowEvaluation } from './evaluator.js';
import type { ActiveRule } from './rule-store.js';

const DAY_MS = 24 * 60 * 60_000;
const MAX_SAMPLES = 100;
const BUDGET_MS = 20_000;

type BacktestRule = Pick<ActiveRule, 'id' | 'version' | 'spec' | 'sourceRef'>;
type BacktestRange = Pick<LogRuleBacktestRequest, 'fromMs' | 'toMs'>;

function windowEnds(spec: LogRuleSpec, { fromMs, toMs }: BacktestRange, now: number): number[] {
  if (fromMs >= toMs || toMs > now || toMs - fromMs > RULE_LIMITS.backtestDays * DAY_MS) {
    throw new LogRuleValidationError('回测区间必须在过去且不超过七天');
  }
  const end = Math.min(latestWindowEnd(now, spec), toMs);
  const step = everyMs(spec);
  const shift = spec.window.latenessMinutes * 60_000;
  const first = Math.ceil((fromMs + sizeMs(spec) + shift) / step) * step - shift;
  const windows = Math.max(0, Math.floor((end - first) / step) + 1);
  if (!windows || windows > RULE_LIMITS.backtestWindows) throw new LogRuleValidationError('回测需包含 1 至 288 个完整评估窗口');
  return Array.from({ length: windows }, (_, i) => first + i * step);
}

class Simulation {
  readonly samples: LogRuleBacktestSample[] = [];
  readonly warnings = new Set<string>();
  readonly groups = new Map<string, { labels: Record<string, string>; state: StateBefore; notifiedAt: number | null }>();
  processed = 0;
  matched = 0;
  incidents = 0;
  notifications = 0;

  constructor(private readonly spec: LogRuleSpec) {}

  apply(evalEndMs: number, result: WindowEvaluation): void {
    this.processed++;
    for (const warning of result.warnings) this.warnings.add(warning);
    const observed = new Map(result.groups.map((group) => [groupKeyOf(this.spec.groupBy, group.labels), group]));
    const keys = new Set([...observed.keys(), ...this.groups.keys()]);
    const isAtCapacity = keys.size > RULE_LIMITS.groupsPerWindow;
    if (isAtCapacity) this.warnings.add('已开放与当前分组的总数超过评估上限，暂缓判断新分组');
    let matched = false;
    for (const key of isAtCapacity ? [...this.groups.keys()] : keys) {
      const group = observed.get(key);
      const before = this.groups.get(key);
      const labels = group?.labels ?? before?.labels ?? {};
      const outcome = evaluateCondition(this.spec, { population: group?.population ?? 0,
        sampleCount: group?.count ?? 0, metricValue: group?.metricValue, dataQuality: result.dataQuality });
      matched ||= outcome.conditionMet === true;
      const next = advanceState(this.spec, before?.state ?? idleState(), outcome.conditionMet, outcome.recoveryMet);
      if (next.notify === 'firing') this.incidents++;
      const notifiedAt = this.notificationAt(evalEndMs, next, outcome.conditionMet !== null, before?.notifiedAt ?? null);
      this.storeState(key, labels, next, notifiedAt);
      if (this.samples.length < MAX_SAMPLES && outcome.conditionMet === true) {
        this.samples.push({ evalEndMs, groupLabels: labels, value: outcome.value, sampleCount: group?.count ?? 0 });
      }
    }
    this.matched += Number(matched);
  }

  private notificationAt(end: number, next: ReturnType<typeof advanceState>, isDecidable: boolean, last: number | null): number | null {
    const channel = this.spec.notification;
    if (!channel || !isDecidable) return last;
    const isRepeat = next.status === 'FIRING' && last !== null && end - last >= channel.repeatMinutes * 60_000;
    if (!next.notify && !isRepeat) return last;
    this.notifications++;
    return end;
  }

  private storeState(key: string, labels: Record<string, string>, next: ReturnType<typeof advanceState>, notifiedAt: number | null): void {
    if (next.status === 'OK' || next.status === 'RECOVERED') {
      this.groups.delete(key);
      return;
    }
    this.groups.set(key, { labels, state: { ...next, status: next.status }, notifiedAt });
  }
}

export async function runBacktest(
  sources: LogSourceStore, rule: BacktestRule, range: BacktestRange, opts: EsRequestOptions = {}, now = Date.now(),
): Promise<LogRuleBacktest> {
  const ends = windowEnds(rule.spec, range, now);
  const budget = AbortSignal.timeout(BUDGET_MS);
  const signal = opts.signal ? AbortSignal.any([budget, opts.signal]) : budget;
  const simulation = new Simulation(rule.spec);
  for (const end of ends) {
    try {
      signal.throwIfAborted();
      simulation.apply(end, await evaluateBoundWindow(sources, rule, end, { ...opts, signal }));
    } catch (error) {
      opts.signal?.throwIfAborted();
      if (!budget.aborted) throw error;
      simulation.warnings.add('回测超时，仅展示已完成窗口');
      break;
    }
  }
  return { ruleId: rule.id, version: rule.version, ...range, windows: simulation.processed, matchedWindows: simulation.matched,
    estimatedIncidents: simulation.incidents, estimatedNotifications: simulation.notifications,
    warnings: [...simulation.warnings], samples: simulation.samples };
}
