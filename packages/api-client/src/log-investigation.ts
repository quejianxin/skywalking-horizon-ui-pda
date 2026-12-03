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

import type { LogTagFilter } from './logs.js';

export type InvestigationWindow = { startMs: number; endMs: number };
export type InvestigationStage = 'default' | 'cold';
export type InvestigationSearch = InvestigationWindow & (
  | { source: 'oap'; keywords: string[]; tags: LogTagFilter[] }
  | { source: 'elasticsearch'; sourceId: string; query: string }
);
export type InvestigationSource = { kind: 'oap'; stage: InvestigationStage }
  | { kind: 'elasticsearch'; id: string; name: string; index: string };
export type InvestigationSignal = 'timeout' | 'connection' | 'resource' | 'exception';
export type InvestigationReason = 'initial' | 'alternate-terms' | 'exact-trace' | 'exact-request' | 'nearby-instance' | 'check-symptom';
export type InvestigationStop = 'model-stop' | 'rules-only' | 'model-unavailable' | 'no-next-query'
  | 'query-limit' | 'deadline' | 'source-unavailable';
export type InvestigationRelation = 'search-match' | 'exact-trace' | 'exact-request' | 'possibly-related';
export const INVESTIGATION_PLAYBOOK_IDS = [
  'cosmic-login', 'cosmic-mq', 'cosmic-schedule', 'cosmic-botp',
  'cosmic-orm', 'cosmic-performance', 'cosmic-integration',
] as const;
export type InvestigationPlaybookId = typeof INVESTIGATION_PLAYBOOK_IDS[number];
export type InvestigationPlaybookSelection = InvestigationPlaybookId | InvestigationPlaybookId[];

export interface InvestigationEvidenceLink {
  from: string;
  to: string;
  basis: 'trace-id' | 'namespaced-request-id' | 'business-key';
  confidence: 'exact' | 'strong' | 'candidate';
}

export interface InvestigationAssessment {
  playbookId: InvestigationPlaybookId;
  version: number;
  status: 'supported' | 'contradicted' | 'inconclusive';
  supportEvidenceIds: string[];
  contradictEvidenceIds: string[];
  nextCheck: string;
}

export interface InvestigationEvidence {
  key: string;
  timestamp: number;
  service: string | null;
  instance: string | null;
  logger: string | null;
  exception: string | null;
  level: string | null;
  signals: InvestigationSignal[];
  relation: InvestigationRelation;
  locator: { kind: 'elasticsearch'; index: string; id: string } | {
    kind: 'oap'; serviceId: string | null; instanceId: string | null; traceId: string | null;
  };
}

export interface InvestigationLog extends InvestigationEvidence {
  message: string;
  messageTruncated: boolean;
  traceId: string | null;
  requestId: string | null;
}

export interface InvestigationPreview {
  source: InvestigationSource;
  rows: InvestigationLog[];
  status: 'ok' | 'partial' | 'unavailable';
  total: number | null;
}

export interface InvestigationStep extends InvestigationWindow {
  queryId?: string;
  capturedAt?: number;
  selectedByModel?: true;
  reason: InvestigationReason;
  query: {
    expression?: string;
    keywords?: string[];
    tags?: LogTagFilter[];
    traceId?: string;
    serviceId?: string;
    instanceId?: string;
    exactFields?: { field: string; value: string }[];
  };
  status: InvestigationPreview['status'];
  total: number | null;
  evidence: InvestigationEvidence[];
}

export type LogInvestigationProgress = Omit<LogInvestigationReport, 'stop'>;

export interface LogInvestigationReport {
  source: InvestigationSource;
  scopeRef: string;
  window: InvestigationWindow;
  intent: InvestigationSignal[];
  steps: InvestigationStep[];
  links?: InvestigationEvidenceLink[];
  assessment?: InvestigationAssessment;
  additionalAssessments?: InvestigationAssessment[];
  modelFallback?: 'rules-only' | 'model-unavailable';
  incidentScope?: { ruleVersion: number; groups: { field: string; value: string | null }[]; denominatorQuery?: string };
  stop: InvestigationStop;
}
