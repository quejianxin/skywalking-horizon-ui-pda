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

import type { BffClient } from '../client';

export type PolicyMode = 'rules-only' | 'approved-model';
export type PolicyStatus = 'pending' | 'approved' | 'rejected' | 'revoked';
export type ApprovalReason = 'configuration-verified' | 'rules-only-required';
export type RejectionReason = 'insufficient-evidence' | 'target-not-approved' | 'risk-not-accepted';
export type RevocationReason = 'configuration-withdrawn' | 'risk-not-accepted';
export type DecisionReason = ApprovalReason | RejectionReason | RevocationReason;
export type PolicyDecision = { decision: 'approve'; reason: ApprovalReason } | { decision: 'reject'; reason: RejectionReason };
export type ModelAvailability = 'rules-only' | 'model-revoked' | 'saved-model-unavailable'
  | 'model-config-changed' | 'model-verification-unavailable' | 'available';

export interface PolicyRequest {
  id: string;
  baseVersion: number;
  mode: PolicyMode;
  status: PolicyStatus;
  version: number | null;
  requestedBy: string;
  requestedAtMs: number;
  decidedBy: string | null;
  decidedAtMs: number | null;
  decisionReason: DecisionReason | null;
  revokedBy: string | null;
  revokedAtMs: number | null;
  revocationReason: DecisionReason | null;
}

export interface PolicyOverview {
  current: {
    version: number;
    status: 'baseline' | 'approved' | 'revoked';
    mode: PolicyMode;
    approvedModelRef: string | null;
    modelAvailability: ModelAvailability;
  };
  requests: PolicyRequest[];
  canRequestModel: boolean;
}

export interface QuotaScope {
  actor: string;
  runsUsed: number;
  modelCallsUsed: number;
}

interface QuotaLimits {
  day: string;
  runsPerDay: number;
  modelCallsPerDay: number;
}

export type CircuitState = 'unavailable' | 'closed' | 'open' | 'half-open';
export interface PolicyQuota extends QuotaScope, QuotaLimits {
  circuit: { state: CircuitState; retryAtMs: number | null; inFlight: boolean };
}

export interface AllPolicyQuotas extends QuotaLimits {
  totalScopes: number;
  totalRuns: number;
  totalModelCalls: number;
  scopes: QuotaScope[];
}

export interface FrozenDiagnosisRun {
  runId: string;
  actor: string;
  policyVersion: number;
  mode: PolicyMode;
  approvedModelRef: string | null;
  frozenAtMs: number;
  startedAtMs: number | null;
}

export interface PolicyCatalog {
  version: string;
  prompt: string[];
  workflow: string[];
}

export const RULE_IDS = ['R-DB-SLOW', 'R-POOL-WAIT', 'R-SQL-REPEAT', 'R-ASYNC-QUEUE', 'R-LOCK-WAIT', 'R-RPC-SLOW'] as const;
export type RuleId = typeof RULE_IDS[number];
export interface PolicyTool {
  id: 'rules.summary';
  description: string;
  parameters: { ruleId: RuleId[] };
}

export interface ToolResult {
  toolId: 'rules.summary';
  ruleId: RuleId;
  title: string;
  detail: string;
}

export interface GoldenEvaluation {
  evaluatedAtMs: number;
  total: number;
  passed: number;
  cases: { id: string; rule: RuleId; hit: boolean; findingIds: string[]; rulesVersion: string }[];
}

const BASE = '/api/admin/diagnosis-policy';
export class DiagnosisPolicyApi {
  constructor(private readonly bff: BffClient) {}

  overview(signal?: AbortSignal): Promise<PolicyOverview> {
    return this.read<PolicyOverview>('', signal);
  }

  quota(signal?: AbortSignal): Promise<PolicyQuota> {
    return this.read<PolicyQuota>('/quota', signal);
  }

  quotaAll(signal?: AbortSignal): Promise<AllPolicyQuotas> {
    return this.read<AllPolicyQuotas>('/quota/all', signal);
  }

  runs(signal?: AbortSignal): Promise<FrozenDiagnosisRun[]> {
    return this.read<FrozenDiagnosisRun[]>('/runs', signal);
  }

  catalog(signal?: AbortSignal): Promise<PolicyCatalog> {
    return this.read<PolicyCatalog>('/catalog', signal);
  }

  tools(signal?: AbortSignal): Promise<PolicyTool[]> {
    return this.read<PolicyTool[]>('/tools', signal);
  }

  private read<T>(path: string, signal?: AbortSignal): Promise<T> {
    return this.bff.request<T>('GET', `${BASE}${path}`, undefined, undefined, signal);
  }

  submit(input: { mode: PolicyMode; baseVersion: number }): Promise<PolicyRequest> {
    return this.bff.request<PolicyRequest>('POST', `${BASE}/requests`, input);
  }

  decide(id: string, input: PolicyDecision): Promise<PolicyRequest> {
    return this.bff.request<PolicyRequest>('POST', `${BASE}/requests/${encodeURIComponent(id)}/decision`, input);
  }

  revoke(id: string, reason: RevocationReason): Promise<PolicyRequest> {
    return this.bff.request<PolicyRequest>('POST', `${BASE}/requests/${encodeURIComponent(id)}/revoke`, { reason });
  }

  runTool(toolId: PolicyTool['id'], ruleId: RuleId): Promise<ToolResult> {
    return this.bff.request<ToolResult>('POST', `${BASE}/tools/run`, { toolId, params: { ruleId } });
  }

  evaluate(): Promise<GoldenEvaluation> {
    return this.bff.request<GoldenEvaluation>('POST', `${BASE}/evaluate`, {});
  }
}
