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

import type { NativeTraceReadContext } from './trace.js';
import type { InvestigationPlaybookSelection, InvestigationSearch, LogInvestigationProgress, LogInvestigationReport } from './log-investigation.js';

export type DiagnosisTaskStatus = 'queued' | 'running' | 'completed' | 'failed' | 'canceled';
export type DiagnosisTaskMode = 'log' | 'trace' | 'joint' | 'investigation';
export type DiagnosisFeedback = 'helpful' | 'incorrect' | 'insufficient-evidence';

export type DiagnosisLogSignal = 'connection' | 'resource';
export type DiagnosisLogCheck = 'L-VERIFY-TIMEOUT' | 'L-VERIFY-CONNECTION' | 'L-VERIFY-RESOURCE'
  | 'L-CORRELATE-TRACE' | 'L-REVIEW-WINDOW' | 'L-COMPARE-LEVELS';

export interface DiagnosisLogFact {
  ref: string;
  source: 'oap' | 'elasticsearch';
  timestamp: number;
  level: 'error' | 'warn' | 'info' | 'debug' | 'unknown';
  mentionsTimeout: boolean;
  signals?: readonly DiagnosisLogSignal[];
  window: { startMs: number; endMs: number };
  stage: 'default' | 'cold' | null;
}

export type DiagnosisTaskSelection =
  | { mode: 'log' | 'joint'; logRef: string; analysis?: 'log-ai' }
  | { mode: 'trace'; trace: { traceId: string; context: NativeTraceReadContext } }
  | { mode: 'investigation'; search: InvestigationSearch; question: string; playbook?: InvestigationPlaybookSelection }
  | { mode: 'incident'; incidentId: string; question: string; playbook?: InvestigationPlaybookSelection };

export type DiagnosisTaskInput = DiagnosisTaskSelection & { requestId: string };

export interface DiagnosisTaskFilter {
  traceId?: string;
  incidentId?: string;
  status?: DiagnosisTaskStatus;
  fromMs?: number;
  toMs?: number;
  limit?: number;
}

export interface DiagnosisFinding {
  ruleId: string;
  severity: 'critical' | 'warning';
  title: string;
  detail: string;
  evidence: string[];
}

export interface DiagnosisSqlCheck {
  status: 'missing' | 'limited' | 'projection-verified';
  sqlSpanCount: number;
  possibleRawValueSpanCount: number;
  spanRefs: string[];
}

export type DiagnosisEventCheck =
  | { status: 'verified'; occurredAt: number; eventType: string; eventStatus: string }
  | { status: 'not-in-scope' | 'outside-window' | 'incomplete' | 'unavailable' };

export interface DiagnosisReport {
  investigation?: LogInvestigationReport;
  log: DiagnosisLogFact | null;
  trace: {
    context: NativeTraceReadContext;
    lookupStep: Exclude<NonNullable<NativeTraceReadContext['window']>['step'], 'SECOND'> | null;
    coverage: 'observed' | 'missing' | 'unavailable';
    note: string | null;
    sqlCheck?: DiagnosisSqlCheck;
    operations: { service: string; endpoint: string; businessOperation?: string; spanRef: string; durationMs: number; isError: boolean }[];
    findings: DiagnosisFinding[];
  } | null;
  relationship: 'not-requested' | 'exact-trace-id' | 'trace-unverified' | 'observations-differ';
  model: 'not-used' | 'unavailable' | { prioritizedRuleId: string } | { nextLogCheck: DiagnosisLogCheck };
}

export interface DiagnosisTaskSummary {
  id: string;
  mode: DiagnosisTaskMode;
  traceId: string | null;
  incidentId?: string;
  actor: string;
  status: DiagnosisTaskStatus;
  submittedAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  policyVersion: string;
  rulesVersion: string;
}

export interface DiagnosisTaskCheckpoint {
  sequence: number;
  atMs: number;
  investigation: LogInvestigationProgress;
}

export interface DiagnosisTask extends DiagnosisTaskSummary {
  report: DiagnosisReport | null;
  checkpoint?: DiagnosisTaskCheckpoint;
  failure: 'trace-unavailable' | 'interrupted' | 'worker-failure' | 'quota-exhausted' | null;
  feedback: { atMs: number; value: DiagnosisFeedback }[];
  alerts: { id: string; finding: DiagnosisFinding; ack: { actor: string; atMs: number } | null }[];
}

export interface DiagnosisAuditFilter {
  fromMs?: number;
  toMs?: number;
  actor?: string;
  action?: string;
  result?: string;
  limit?: number;
}

export interface DiagnosisAuditEvent {
  atMs: number;
  actor: string;
  action: string;
  result: 'success' | 'denied' | 'failed';
  objectRef: string;
}
