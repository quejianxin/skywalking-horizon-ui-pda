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

import { randomUUID } from 'node:crypto';
import type { LogRuleEngineStatus } from '@skywalking-horizon-ui/api-client';
import type { EsRequestOptions } from '../../client/elasticsearch.js';
import type { LogSourceStore } from '../../logs/sources.js';
import { deliverWebhook, type WebhookChannel } from './dispatch.js';
import { evaluateWindow, type WindowEvaluation } from './evaluator.js';
import { IncidentStore } from './incident-store.js';
import { everyMs, latestWindowEnd, LogRuleValidationError, windowRange } from './model.js';
import { NotificationOutbox } from './outbox.js';
import type { ActiveRule, LogRuleStore } from './rule-store.js';
import { ruleSource } from './source.js';

const TICK_MS = 5_000;
const LEASE_MS = 30_000;
const MAX_PARALLEL_RULES = 4;
const MAX_CATCHUP_WINDOWS = 12;
const MAX_SEND_PER_TICK = 8;
const WARN_STALE_SOURCE = '规则绑定的数据源已变更，请复核并重新发布';

export interface EngineDeps {
  rules: LogRuleStore;
  sources: LogSourceStore;
  channels: readonly WebhookChannel[];
  es?: EsRequestOptions;
  reportError: (stage: string, error: unknown) => void;
  now?: () => number;
}

function unavailable(warning: string): WindowEvaluation {
  return { groups: [], dataQuality: 'unknown', tookMs: 0, warnings: [warning] };
}

export async function evaluateBoundWindow(
  sources: LogSourceStore, rule: Pick<ActiveRule, 'spec' | 'sourceRef'>, end: number, opts: EsRequestOptions,
): Promise<WindowEvaluation> {
  try {
    const snapshot = ruleSource(sources, rule.spec.sourceId);
    if (snapshot.ref !== rule.sourceRef) return unavailable(WARN_STALE_SOURCE);
    const result = await evaluateWindow(rule.spec, snapshot.record, windowRange(rule.spec, end), opts);
    return ruleSource(sources, rule.spec.sourceId).ref === snapshot.ref ? result : unavailable(WARN_STALE_SOURCE);
  } catch (error) {
    if (error instanceof LogRuleValidationError) return unavailable(error.message);
    throw error;
  }
}

export class LogRuleEngine {
  readonly incidents: IncidentStore;
  readonly outbox: NotificationOutbox;
  private readonly shutdown = new AbortController();
  private readonly now: () => number;
  private timer: ReturnType<typeof setInterval> | undefined;
  private evaluating: Promise<void> | undefined;
  private sending: Promise<void> | undefined;
  private lastTickAt: number | null = null;
  private evaluationError: string | null = null;
  private deliveryError: string | null = null;

  constructor(private readonly deps: EngineDeps) {
    this.now = deps.now ?? Date.now;
    this.incidents = new IncidentStore(deps.rules);
    this.outbox = new NotificationOutbox(deps.rules.db);
  }

  start(): void {
    if (this.timer || this.shutdown.signal.aborted) return;
    const tick = () => {
      if (!this.evaluating) this.evaluating = this.evaluateTick().catch((e: unknown) => {
        if (!this.shutdown.signal.aborted) this.onFailure('evaluation', e);
      }).finally(() => { this.evaluating = undefined; });
      if (!this.sending) this.sending = this.dispatchTick().catch((e: unknown) => {
        if (!this.shutdown.signal.aborted) this.onFailure('delivery', e);
      }).finally(() => { this.sending = undefined; });
    };
    this.timer = setInterval(tick, TICK_MS);
    this.timer.unref();
    tick();
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    this.shutdown.abort();
    await Promise.allSettled([this.evaluating, this.sending]);
  }

  status(): LogRuleEngineStatus['engine'] {
    return { running: this.timer !== undefined, lastTickAt: this.lastTickAt,
      lastError: this.evaluationError ?? this.deliveryError, ...this.outbox.counts() };
  }

  private onFailure(stage: 'evaluation' | 'delivery', error: unknown): void {
    if (stage === 'evaluation') this.evaluationError = '规则调度未完成，请检查服务端日志';
    else this.deliveryError = '通知调度未完成，请检查服务端日志';
    this.deps.reportError(stage, error);
  }

  async evaluateTick(): Promise<void> {
    const { rules } = this.deps;
    const owner = randomUUID();
    const now = this.now();
    if (this.shutdown.signal.aborted || !rules.acquireLease(owner, now, LEASE_MS)) return;
    try {
      const due = rules.activeRules().flatMap((rule) => {
        const latest = latestWindowEnd(now, rule.spec);
        const expected = rules.readCheckpoint(rule.id);
        return (expected ?? latest) <= latest ? [{ rule, expected, latest }] : [];
      }).sort((a, b) => (a.expected ?? a.latest) - (b.expected ?? b.latest));
      // 进程间租约覆盖整个批次；每个窗口提交时再校验租约及版本。
      const batch = due.slice(0, MAX_PARALLEL_RULES);
      const results = await Promise.allSettled(batch.map((item) => this.evaluateOne(item, owner)));
      const failure = results.find((result) => result.status === 'rejected');
      if (failure) throw failure.reason;
      this.evaluationError = null;
      this.lastTickAt = this.now();
    } finally {
      rules.releaseLease(owner);
    }
  }

  private async evaluateOne(item: { rule: ActiveRule; expected: number | null; latest: number }, owner: string): Promise<void> {
    const { rule, expected, latest } = item;
    const oldest = latest - (MAX_CATCHUP_WINDOWS - 1) * everyMs(rule.spec);
    const end = Math.max(expected ?? latest, oldest);
    const evaluation = await evaluateBoundWindow(this.deps.sources, rule, end, { ...this.deps.es, signal: this.shutdown.signal });
    if (this.shutdown.signal.aborted) return;
    this.incidents.applyWindow({ rule, owner, expected, evalEndMs: end, evaluation,
      notify: end === latest, hasGap: expected !== null && expected < oldest }, this.now());
  }

  async dispatchTick(): Promise<void> {
    for (let sent = 0; sent < MAX_SEND_PER_TICK && !this.shutdown.signal.aborted; sent++) {
      const item = this.outbox.claim(this.now());
      if (!item) break;
      const channel = this.deps.channels.find((row) => row.id === item.channelId);
      const result = channel
        ? await deliverWebhook(channel, item.payload, item.idempotencyKey)
        : { ok: false, retryable: false, status: null, error: '通知渠道不可用' };
      this.outbox.complete(item, result, this.now());
    }
    this.deliveryError = null;
  }
}
