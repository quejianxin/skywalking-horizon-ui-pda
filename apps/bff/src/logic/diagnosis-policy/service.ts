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
import type { DiagnosisLogCheck } from '@skywalking-horizon-ui/api-client';
import { DIAGNOSIS_CATALOG, evaluateGoldenSamples, INVESTIGATION_MODEL_PROMPT, LOG_MODEL_PROMPT, RULE_CATEGORIES, RULE_SUMMARY_TOOL } from './catalog.js';
import { INVESTIGATION_CHOICES, LOG_MODEL_CHECKS, MODEL_RULE_IDS, modelAvailability, savedModelBinding,
  type ApprovedModelBinding, type InvestigationChoice, type ModelCallInput, type ModelRuleId, type ModelSettings,
  type VerifiedModelAdapter } from './model.js';
import { MODEL_TIMEOUT_MS, PolicyQuota, type ModelAdmission, type QuotaLimits, type RunStart } from './quota.js';
import { approvalBinding, PolicyStore } from './store.js';
import {
  APPROVAL_REASONS, DiagnosisPolicyError, POLICY_MODES, POLICY_PAGE_LIMIT, REJECTION_REASONS, REVOCATION_REASONS, runRefSchema,
  type DiagnosisPolicyView, type FrozenDiagnosisRun, type ModelAvailability, type PolicyAuditEvent,
  type PolicyAuditFilter, type PolicyErrorCode, type PolicyRequest, type RunRef,
} from './types.js';

const versionSchema = z.number().int().nonnegative().safe();
const actorSchema = runRefSchema.shape.actor;
export const idSchema = runRefSchema.shape.runId;
export const submitPolicySchema = z.object({ mode: z.enum(POLICY_MODES), baseVersion: versionSchema }).strict();
export const decidePolicySchema = z.discriminatedUnion('decision', [
  z.object({ decision: z.literal('approve'), reason: z.enum(APPROVAL_REASONS) }).strict(),
  z.object({ decision: z.literal('reject'), reason: z.enum(REJECTION_REASONS) }).strict(),
]);
export const revokePolicySchema = z.object({ reason: z.enum(REVOCATION_REASONS) }).strict();
const toolSchema = z.object({
  toolId: z.literal(RULE_SUMMARY_TOOL.id),
  params: z.object({ ruleId: z.enum(MODEL_RULE_IDS) }).strict(),
}).strict();
const freezeSchema = runRefSchema.extend({ policyVersion: versionSchema.optional() });
const auditFilterSchema = z.object({
  fromMs: versionSchema.optional(), toMs: versionSchema.optional(), actor: actorSchema.optional(),
  action: z.string().min(1).max(128).optional(), result: z.string().min(1).max(64).optional(),
  limit: z.number().int().min(1).max(POLICY_PAGE_LIMIT).optional(),
}).strict();

type ModelCandidates = Pick<ModelCallInput, 'findingIds' | 'instructions'>;
type StoredDecision = { error: PolicyErrorCode } | { request: PolicyRequest };
type ModelBlocked = Exclude<ModelAdmission, { status: 'dispatch' }>['status'];
export type ModelResult = { status: 'completed'; summary: string }
  | { status: Exclude<ModelAvailability, 'available'> | ModelBlocked | 'model-call-failed' };

export interface DiagnosisPolicyDeps {
  filePath: string;
  settings: ModelSettings;
  modelAdapter?: VerifiedModelAdapter;
  limits?: QuotaLimits;
  now?: () => number;
}

function publicRequest(request: NonNullable<ReturnType<PolicyStore['getRequest']>>): PolicyRequest {
  const { targetRef: _targetRef, modelRevision: _modelRevision, ...view } = request;
  return view;
}

function sameBinding(current: ApprovedModelBinding | null, expected: ApprovedModelBinding | null): boolean {
  return current?.targetRef === expected?.targetRef && current?.revision === expected?.revision;
}

export class DiagnosisPolicyService {
  private readonly store: PolicyStore;
  private readonly quotaGuard: PolicyQuota;
  private readonly now: () => number;

  constructor(private readonly deps: DiagnosisPolicyDeps) {
    this.now = deps.now ?? Date.now;
    this.store = new PolicyStore(deps.filePath);
    try {
      this.quotaGuard = new PolicyQuota(this.store, deps.limits);
    } catch (err) {
      this.store.close();
      throw err;
    }
  }

  close(): void {
    this.store.close();
  }

  current(): DiagnosisPolicyView {
    const current = this.store.latest();
    const binding = approvalBinding(current);
    const isRevoked = current?.status === 'revoked';
    return {
      version: current?.version ?? 0,
      status: isRevoked ? 'revoked' : current ? 'approved' : 'baseline',
      mode: isRevoked ? 'rules-only' : current?.mode ?? 'rules-only',
      approvedModelRef: isRevoked || !binding ? null : current?.id ?? null,
      modelAvailability: modelAvailability(binding, binding ? this.savedBinding() : null, isRevoked && current?.mode === 'approved-model'),
    };
  }

  overview() {
    const current = this.current();
    return { current, requests: this.store.listRequests(), canRequestModel: Boolean(this.savedBinding()?.revision) };
  }

  private savedBinding(): ApprovedModelBinding | null {
    return savedModelBinding(this.deps.settings, this.deps.modelAdapter);
  }

  submit(rawActor: string, rawInput: z.input<typeof submitPolicySchema>): PolicyRequest {
    const actor = actorSchema.parse(rawActor);
    const input = submitPolicySchema.parse(rawInput);
    const id = randomUUID();
    const atMs = this.now();
    const outcome: StoredDecision = this.store.transaction(() => {
      const version = this.store.latest()?.version ?? 0;
      const binding = input.mode === 'approved-model' ? this.savedBinding() : null;
      const error = this.submitError(input, version, binding);
      this.store.record({ atMs, actor, action: 'policy.submit', result: error ? 'denied' : 'success', objectRef: id });
      if (error) return { error };
      this.store.submit({ id, actor, atMs, baseVersion: version, mode: input.mode, binding });
      return { request: this.requireRequest(id) };
    });
    return this.unwrap(outcome);
  }

  private submitError(input: z.input<typeof submitPolicySchema>, version: number, binding: ApprovedModelBinding | null): PolicyErrorCode | null {
    if (input.baseVersion !== version) return 'policy-stale';
    if (input.mode === 'approved-model' && !binding?.revision) return 'saved-model-unavailable';
    return null;
  }

  decide(rawRef: RunRef, rawDecision: z.input<typeof decidePolicySchema>): PolicyRequest {
    const ref = runRefSchema.parse(rawRef);
    const decision = decidePolicySchema.parse(rawDecision);
    const atMs = this.now();
    const outcome: StoredDecision = this.store.transaction(() => {
      const request = this.store.getRequest(ref.runId);
      const version = this.store.latest()?.version ?? 0;
      const error = this.decisionError(request, decision.decision === 'approve', version, ref.actor);
      this.store.record({ atMs, actor: ref.actor, action: `policy.${decision.decision}`,
        result: error ? 'denied' : 'success', objectRef: ref.runId });
      if (error) return { error };
      this.store.decide(ref, decision, atMs, decision.decision === 'approve' ? version + 1 : null);
      return { request: this.requireRequest(ref.runId) };
    });
    return this.unwrap(outcome);
  }

  private decisionError(request: ReturnType<PolicyStore['getRequest']>, isApproval: boolean, version: number, actor: string): PolicyErrorCode | null {
    if (!request) return 'policy-not-found';
    if (request.status !== 'pending') return 'policy-conflict';
    if (!isApproval) return null;
    if (request.baseVersion !== version) return 'policy-stale';
    if (request.mode === 'rules-only') return null;
    if (request.requestedBy === actor) return 'policy-conflict';
    const binding = this.savedBinding();
    if (!binding?.revision) return 'saved-model-unavailable';
    return sameBinding(binding, approvalBinding(request)) ? null : 'model-config-changed';
  }

  revoke(rawRef: RunRef, rawInput: z.input<typeof revokePolicySchema>): PolicyRequest {
    const ref = runRefSchema.parse(rawRef);
    const { reason } = revokePolicySchema.parse(rawInput);
    const atMs = this.now();
    const outcome: StoredDecision = this.store.transaction(() => {
      const request = this.store.getRequest(ref.runId);
      const error = !request ? 'policy-not-found' : request.status !== 'approved' ? 'policy-conflict' : null;
      this.store.record({ atMs, actor: ref.actor, action: 'policy.revoke', result: error ? 'denied' : 'success', objectRef: ref.runId });
      if (error) return { error };
      this.store.revoke(ref, reason, atMs);
      return { request: this.requireRequest(ref.runId) };
    });
    return this.unwrap(outcome);
  }

  private requireRequest(id: string): PolicyRequest {
    const row = this.store.getRequest(id);
    if (!row) throw new DiagnosisPolicyError('policy-not-found');
    return publicRequest(row);
  }

  private unwrap(outcome: StoredDecision): PolicyRequest {
    if ('error' in outcome) throw new DiagnosisPolicyError(outcome.error);
    return outcome.request;
  }

  /** 仅在调用方已核实任务归属时登记，冻结不代表已经执行。 */
  freezeRun(rawRef: RunRef & { policyVersion?: number }): FrozenDiagnosisRun {
    const ref = freezeSchema.parse(rawRef);
    return this.store.transaction(() => {
      const existing = this.store.getRun(ref.runId);
      if (existing) return this.verifyFrozenRun(existing, ref);
      const policy = ref.policyVersion === undefined ? this.store.latest() : this.store.getVersion(ref.policyVersion);
      if (!policy && ref.policyVersion) throw new DiagnosisPolicyError('policy-not-found');
      const atMs = this.now();
      const usesModel = policy?.mode === 'approved-model' && policy.status === 'approved';
      const run = {
        runId: ref.runId, actor: ref.actor, policyVersion: policy?.version ?? 0,
        mode: usesModel ? 'approved-model' : 'rules-only', approvedModelRef: usesModel ? policy.id : null,
        frozenAtMs: atMs, startedAtMs: null,
      } satisfies FrozenDiagnosisRun;
      this.store.insertRun(run);
      this.store.record({ atMs, actor: ref.actor, action: 'run.freeze', result: 'success', objectRef: ref.runId });
      return run;
    });
  }

  private verifyFrozenRun(existing: FrozenDiagnosisRun, ref: RunRef & { policyVersion?: number }): FrozenDiagnosisRun {
    if (existing.actor !== ref.actor) throw new DiagnosisPolicyError('run-not-found');
    if (ref.policyVersion !== undefined && ref.policyVersion !== existing.policyVersion) throw new DiagnosisPolicyError('run-conflict');
    return existing;
  }

  startRun(ref: RunRef): RunStart {
    return this.quotaGuard.start(runRefSchema.parse(ref), this.now());
  }

  runs(actor: string): FrozenDiagnosisRun[] {
    return this.store.listRuns(actorSchema.parse(actor));
  }

  quota(actor: string) {
    const atMs = this.now();
    const latest = this.store.latest();
    const binding = latest?.status === 'approved' ? approvalBinding(latest) : null;
    return { ...this.quotaGuard.quota(actorSchema.parse(actor), atMs), circuit: this.quotaGuard.circuitView(binding?.targetRef ?? null, atMs) };
  }

  quotaAll() {
    return this.quotaGuard.all(this.now());
  }

  catalog() {
    return DIAGNOSIS_CATALOG;
  }

  tools() {
    return [RULE_SUMMARY_TOOL];
  }

  runTool(rawActor: string, input: unknown) {
    const actor = actorSchema.parse(rawActor);
    const parsed = toolSchema.safeParse(input);
    const atMs = this.now();
    this.store.transaction(() => this.store.record({ atMs, actor, action: 'tool.run',
      result: parsed.success ? 'success' : 'denied', objectRef: parsed.success ? RULE_SUMMARY_TOOL.id : 'unapproved-tool' }));
    if (!parsed.success) throw new DiagnosisPolicyError('tool-not-allowed');
    const { ruleId } = parsed.data.params;
    const [title, detail] = RULE_CATEGORIES[ruleId];
    return { toolId: RULE_SUMMARY_TOOL.id, ruleId, title, detail };
  }

  evaluate(rawActor: string) {
    const actor = actorSchema.parse(rawActor);
    const result = evaluateGoldenSamples(this.now());
    this.store.transaction(() => this.store.record({ atMs: result.evaluatedAtMs, actor, action: 'rules.evaluate',
      result: result.passed === result.total ? 'success' : 'failed', objectRef: DIAGNOSIS_CATALOG.version }));
    return result;
  }

  audit(filter: PolicyAuditFilter = {}): PolicyAuditEvent[] {
    return this.store.audit(auditFilterSchema.parse(filter));
  }

  /** 只给可信任务执行器使用；调用方必须已确认任务和证据授权，HTTP 不暴露此入口。 */
  async invokeModel(rawRef: RunRef, findingIds: readonly ModelRuleId[], signal?: AbortSignal): Promise<ModelResult> {
    const ids = MODEL_RULE_IDS.filter((id) => findingIds.includes(id));
    return this.invokeApprovedModel(rawRef, { findingIds: ids, instructions: DIAGNOSIS_CATALOG.prompt }, signal);
  }

  async invokeLogModel(rawRef: RunRef, checks: readonly DiagnosisLogCheck[], signal?: AbortSignal): Promise<ModelResult> {
    const ids = LOG_MODEL_CHECKS.filter((id) => checks.includes(id));
    return this.invokeApprovedModel(rawRef, { findingIds: ids, instructions: LOG_MODEL_PROMPT }, signal);
  }

  /** 调查的第 `ordinal` 次调用；context 只能是本地生成的信号/计数/覆盖行。 */
  async invokeInvestigation(
    rawRef: RunRef,
    input: { candidates: readonly InvestigationChoice[]; context: readonly string[] },
    ordinal: number,
    signal?: AbortSignal,
  ): Promise<ModelResult> {
    const ids = INVESTIGATION_CHOICES.filter((id) => input.candidates.includes(id));
    const context = input.context
      .map((line) => line.trim().slice(0, 200))
      .filter((line) => line !== '')
      .slice(0, 10);
    const instructions = context.length > 0 ? [...INVESTIGATION_MODEL_PROMPT, ...context] : INVESTIGATION_MODEL_PROMPT;
    return this.invokeApprovedModel(rawRef, { findingIds: ids, instructions }, signal, ordinal);
  }

  private async invokeApprovedModel(
    rawRef: RunRef,
    input: ModelCandidates,
    signal?: AbortSignal,
    ordinal = 1,
  ): Promise<ModelResult> {
    const ref = runRefSchema.parse(rawRef);
    const run = this.store.getRun(ref.runId);
    if (!run || run.actor !== ref.actor) throw new DiagnosisPolicyError('run-not-found');
    const policy = run.approvedModelRef ? this.store.getRequest(run.approvedModelRef) : null;
    const binding = approvalBinding(policy);
    const availability = modelAvailability(binding, binding ? this.savedBinding() : null, policy?.status === 'revoked');
    if (availability !== 'available') return { status: availability };
    if (!binding?.revision || !this.deps.modelAdapter) return { status: 'model-verification-unavailable' };
    const dispatch = this.prepareModel({ targetRef: binding.targetRef, revision: binding.revision }, input, signal);
    if (!dispatch) return { status: 'model-verification-unavailable' };
    const admission = this.quotaGuard.admit(ref, binding, this.now(), ordinal);
    if (admission.status !== 'dispatch') return admission;
    return this.completeModel(ref, binding, admission.callId, dispatch);
  }

  private prepareModel(binding: { targetRef: string; revision: string }, input: ModelCandidates, callerSignal?: AbortSignal) {
    const timeout = AbortSignal.timeout(MODEL_TIMEOUT_MS);
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
    try {
      return input.findingIds.length ? this.deps.modelAdapter?.prepare({ binding, ...input, signal }) ?? null : null;
    } catch {
      return null;
    }
  }

  private async completeModel(ref: RunRef, binding: ApprovedModelBinding, callId: string, dispatch: () => Promise<string>): Promise<ModelResult> {
    let summary: string;
    try {
      summary = await dispatch();
    } catch {
      this.quotaGuard.complete(ref, binding, callId, false, this.now());
      return { status: 'model-call-failed' };
    }
    this.quotaGuard.complete(ref, binding, callId, true, this.now());
    return { status: 'completed', summary };
  }
}
