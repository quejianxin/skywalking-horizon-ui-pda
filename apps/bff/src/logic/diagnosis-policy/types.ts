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

import { z } from 'zod';

export const POLICY_PAGE_LIMIT = 100;
export const POLICY_MODES = ['rules-only', 'approved-model'] as const;
export type PolicyMode = (typeof POLICY_MODES)[number];
export const APPROVAL_REASONS = ['configuration-verified', 'rules-only-required'] as const;
export const REJECTION_REASONS = ['insufficient-evidence', 'target-not-approved', 'risk-not-accepted'] as const;
export const REVOCATION_REASONS = ['configuration-withdrawn', 'risk-not-accepted'] as const;
export type DecisionReason = (typeof APPROVAL_REASONS | typeof REJECTION_REASONS | typeof REVOCATION_REASONS)[number];
export type PolicyDecision =
  | { decision: 'approve'; reason: (typeof APPROVAL_REASONS)[number] }
  | { decision: 'reject'; reason: (typeof REJECTION_REASONS)[number] };

export interface PolicyRequest {
  id: string;
  baseVersion: number;
  mode: PolicyMode;
  status: 'pending' | 'approved' | 'rejected' | 'revoked';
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

export interface DiagnosisPolicyView {
  version: number;
  status: 'baseline' | 'approved' | 'revoked';
  mode: PolicyMode;
  approvedModelRef: string | null;
  modelAvailability: ModelAvailability;
}

export type ModelAvailability = 'rules-only' | 'model-revoked' | 'saved-model-unavailable'
  | 'model-config-changed' | 'model-verification-unavailable' | 'available';

export const runRefSchema = z.object({
  runId: z.string().uuid(),
  actor: z.string().min(1).max(256),
}).strict();
export type RunRef = z.infer<typeof runRefSchema>;

export interface FrozenDiagnosisRun extends RunRef {
  policyVersion: number;
  mode: PolicyMode;
  approvedModelRef: string | null;
  frozenAtMs: number;
  startedAtMs: number | null;
}

export type AuditResult = 'success' | 'denied' | 'failed';
export interface PolicyAuditFilter {
  fromMs?: number;
  toMs?: number;
  actor?: string;
  action?: string;
  result?: string;
  limit?: number;
}
export interface PolicyAuditEvent {
  atMs: number;
  actor: string;
  action: string;
  result: AuditResult;
  objectRef: string;
}

export const POLICY_ERRORS = {
  'policy-not-found': [404, 'Diagnosis policy request not found.'],
  'policy-conflict': [409, 'The diagnosis policy request is no longer pending.'],
  'policy-stale': [409, 'The policy changed. Submit a new request against the current version.'],
  'saved-model-unavailable': [409, 'No enabled, saved model with an approved target is available.'],
  'model-config-changed': [409, 'The saved model configuration changed. Submit a new policy request.'],
  'run-not-found': [404, 'Frozen diagnosis run not found.'],
  'run-conflict': [409, 'The frozen diagnosis run cannot be changed.'],
  'tool-not-allowed': [400, 'The diagnosis tool or its parameters are not allowed.'],
} as const;

export type PolicyErrorCode = keyof typeof POLICY_ERRORS;
export class DiagnosisPolicyError extends Error {
  constructor(readonly code: PolicyErrorCode) {
    super(POLICY_ERRORS[code][1]);
  }
}
