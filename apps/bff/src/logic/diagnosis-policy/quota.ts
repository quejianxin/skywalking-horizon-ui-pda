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
import { z } from 'zod';
import type { ApprovedModelBinding } from './model.js';
import { approvalBinding, type PolicyStore } from './store.js';
import { DiagnosisPolicyError, POLICY_PAGE_LIMIT, type RunRef } from './types.js';

const DEFAULT_RUN_LIMIT = 100;
const DEFAULT_CALL_LIMIT = 50;
const FAILURE_THRESHOLD = 3;
const COOLDOWN_MS = 60_000;
export const MODEL_TIMEOUT_MS = 15_000;
export const MAX_INVESTIGATION_MODEL_CALLS = 3;
const MODEL_LEASE_MS = MODEL_TIMEOUT_MS * 2;
const QUOTA_LIMIT_MAX = 1_000_000;
const limitsSchema = z.object({
  runsPerDay: z.number().int().min(0).max(QUOTA_LIMIT_MAX).default(DEFAULT_RUN_LIMIT),
  modelCallsPerDay: z.number().int().min(0).max(QUOTA_LIMIT_MAX).default(DEFAULT_CALL_LIMIT),
}).strict();

export type QuotaLimits = Partial<z.input<typeof limitsSchema>>;
export type RunStart = 'started' | 'already-started' | 'quota-exhausted';
export type ModelAdmission = { status: 'dispatch'; callId: string } | {
  status: 'quota-exhausted' | 'circuit-open' | 'call-in-progress' | 'model-already-called' | 'run-not-started'
    | 'model-revoked' | 'model-config-changed';
};

interface Counter { runsUsed: number; modelCallsUsed: number }
interface Circuit { failures: number; openUntilMs: number; callId: string | null; leaseUntilMs: number }
export interface CircuitView {
  state: 'unavailable' | 'closed' | 'open' | 'half-open';
  retryAtMs: number | null;
  inFlight: boolean;
}

function utcDay(atMs: number): string {
  return new Date(atMs).toISOString().slice(0, 10);
}

export class PolicyQuota {
  private readonly limits: z.output<typeof limitsSchema>;

  constructor(private readonly store: PolicyStore, limits: QuotaLimits = {}) {
    this.limits = limitsSchema.parse(limits);
  }

  private counter(actor: string, day: string): Counter {
    return this.store.db.prepare('SELECT runs AS runsUsed, model_calls AS modelCallsUsed FROM policy_quota WHERE actor = ? AND day = ?')
      .get(actor, day) as Counter | undefined ?? { runsUsed: 0, modelCallsUsed: 0 };
  }

  quota(actor: string, atMs: number) {
    const day = utcDay(atMs);
    return { actor, day, ...this.counter(actor, day), ...this.limits };
  }

  all(atMs: number) {
    const day = utcDay(atMs);
    const total = this.store.db.prepare(`SELECT count(*) AS scopes, coalesce(sum(runs), 0) AS runsUsed,
      coalesce(sum(model_calls), 0) AS modelCallsUsed FROM policy_quota WHERE day = ?`).get(day);
    const scopes = this.store.db.prepare(`SELECT actor, runs AS runsUsed, model_calls AS modelCallsUsed
      FROM policy_quota WHERE day = ? ORDER BY actor LIMIT ?`).all(day, POLICY_PAGE_LIMIT)
      .map(({ actor, runsUsed, modelCallsUsed }) => ({ actor: String(actor), runsUsed: Number(runsUsed), modelCallsUsed: Number(modelCallsUsed) }));
    return { day, ...this.limits, totalScopes: Number(total?.scopes ?? 0), totalRuns: Number(total?.runsUsed ?? 0),
      totalModelCalls: Number(total?.modelCallsUsed ?? 0), scopes };
  }

  private circuit(targetRef: string): Circuit {
    return this.store.db.prepare(`SELECT failures, open_until_ms AS openUntilMs, call_id AS callId,
      lease_until_ms AS leaseUntilMs FROM policy_circuit WHERE target_ref = ?`).get(targetRef) as Circuit | undefined
      ?? { failures: 0, openUntilMs: 0, callId: null, leaseUntilMs: 0 };
  }

  circuitView(targetRef: string | null, atMs: number): CircuitView {
    if (!targetRef) return { state: 'unavailable', retryAtMs: null, inFlight: false };
    const control = this.circuit(targetRef);
    const state = control.openUntilMs > atMs ? 'open' : control.openUntilMs > 0 ? 'half-open' : 'closed';
    return { state, retryAtMs: state === 'open' ? control.openUntilMs : null, inFlight: control.leaseUntilMs > atMs };
  }

  start(ref: RunRef, atMs: number): RunStart {
    return this.store.transaction(() => {
      const run = this.store.getRun(ref.runId);
      if (!run || run.actor !== ref.actor) throw new DiagnosisPolicyError('run-not-found');
      if (run.startedAtMs !== null) return 'already-started';
      const day = utcDay(atMs);
      const granted = this.counter(ref.actor, day).runsUsed < this.limits.runsPerDay;
      this.store.record({ atMs, actor: ref.actor, action: 'run.start', result: granted ? 'success' : 'denied', objectRef: ref.runId });
      if (!granted) return 'quota-exhausted';
      this.store.db.prepare(`INSERT INTO policy_quota(actor, day, runs) VALUES (?, ?, 1)
        ON CONFLICT(actor, day) DO UPDATE SET runs = runs + 1`).run(ref.actor, day);
      this.store.startRun(ref, atMs);
      return 'started';
    });
  }

  private isNextCall(runId: string, ordinal: number): boolean {
    if (!Number.isInteger(ordinal) || ordinal < 1 || ordinal > MAX_INVESTIGATION_MODEL_CALLS) return false;
    const first = this.store.db.prepare('SELECT 1 FROM policy_model_call WHERE run_id = ?').get(runId);
    if (ordinal === 1) return !first;
    if (!first) return false;
    const extra = this.store.db.prepare('SELECT count(*) AS count FROM policy_investigation_call WHERE run_id = ?').get(runId);
    return Number(extra?.count) === ordinal - 2;
  }

  private modelBlock(ref: RunRef, binding: ApprovedModelBinding, atMs: number, ordinal: number): Exclude<ModelAdmission, { status: 'dispatch' }>['status'] | null {
    const run = this.store.getRun(ref.runId);
    if (!run || run.actor !== ref.actor) throw new DiagnosisPolicyError('run-not-found');
    const approved = run.approvedModelRef && this.store.getRequest(run.approvedModelRef);
    if (!approved || approved.status !== 'approved') return 'model-revoked';
    const stored = approvalBinding(approved);
    if (stored?.targetRef !== binding.targetRef || stored?.revision !== binding.revision) return 'model-config-changed';
    if (run.startedAtMs === null) return 'run-not-started';
    if (!this.isNextCall(ref.runId, ordinal)) return 'model-already-called';
    if (this.counter(ref.actor, utcDay(atMs)).modelCallsUsed >= this.limits.modelCallsPerDay) return 'quota-exhausted';
    const circuit = this.circuitView(binding.targetRef, atMs);
    if (circuit.state === 'open') return 'circuit-open';
    return circuit.inFlight ? 'call-in-progress' : null;
  }

  /** 审计写入、配额与半开探测排他锁在同一事务；调用方提交后立即发出请求。
   *  `ordinal` 是一次运行内的第几次模型调用：第 1 次落 `policy_model_call`，
   *  之后的调查轮次按序落 `policy_investigation_call`，旧任务仍只调用一次。 */
  admit(ref: RunRef, binding: ApprovedModelBinding, atMs: number, ordinal = 1): ModelAdmission {
    return this.store.transaction(() => {
      const block = this.modelBlock(ref, binding, atMs, ordinal);
      this.store.record({ atMs, actor: ref.actor, action: 'model.dispatch', result: block ? 'denied' : 'success', objectRef: ref.runId });
      if (block) return { status: block };
      const callId = randomUUID();
      this.store.db.prepare(`INSERT INTO policy_quota(actor, day, model_calls) VALUES (?, ?, 1)
        ON CONFLICT(actor, day) DO UPDATE SET model_calls = model_calls + 1`).run(ref.actor, utcDay(atMs));
      if (ordinal === 1) {
        this.store.db.prepare('INSERT INTO policy_model_call(run_id, call_id) VALUES (?, ?)').run(ref.runId, callId);
      } else {
        this.store.db.prepare('INSERT INTO policy_investigation_call(run_id, ordinal, call_id) VALUES (?, ?, ?)')
          .run(ref.runId, ordinal, callId);
      }
      this.store.db.prepare(`INSERT INTO policy_circuit(target_ref, call_id, lease_until_ms) VALUES (?, ?, ?)
        ON CONFLICT(target_ref) DO UPDATE SET call_id = excluded.call_id, lease_until_ms = excluded.lease_until_ms`)
        .run(binding.targetRef, callId, atMs + MODEL_LEASE_MS);
      return { status: 'dispatch', callId };
    });
  }

  complete(ref: RunRef, binding: ApprovedModelBinding, callId: string, ok: boolean, atMs: number): void {
    this.store.transaction(() => {
      const circuit = this.circuit(binding.targetRef);
      this.store.record({ atMs, actor: ref.actor, action: 'model.call', result: ok ? 'success' : 'failed', objectRef: ref.runId });
      if (circuit.callId !== callId) return;
      const failures = ok ? 0 : Math.min(circuit.failures + 1, FAILURE_THRESHOLD);
      const openUntilMs = failures >= FAILURE_THRESHOLD ? atMs + COOLDOWN_MS : 0;
      this.store.db.prepare(`UPDATE policy_circuit SET failures = ?, open_until_ms = ?, call_id = NULL, lease_until_ms = 0
        WHERE target_ref = ?`).run(failures, openUntilMs, binding.targetRef);
    });
  }
}
