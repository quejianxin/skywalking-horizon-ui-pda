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

export const FAILURE_THRESHOLD = 2;
export const MAX_TARGETS = 100;
const RELEASE_VERSION = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/);
export const agentIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/);
const targetSchema = z.object({
  agentId: agentIdSchema,
  previousStableVersion: RELEASE_VERSION.optional(),
}).strict();

export const createRolloutSchema = z.object({
  targetVersion: RELEASE_VERSION,
  targets: z.array(targetSchema).min(1).max(MAX_TARGETS),
}).strict().refine(({ targets }) => new Set(targets.map(({ agentId }) => agentId)).size === targets.length);

export const reportSchema = z.object({
  action: z.enum(['confirm', 'failure']),
  targetVersion: RELEASE_VERSION,
  expectedRevision: z.number().int().min(0).safe(),
}).strict();

export type CreateRollout = z.infer<typeof createRolloutSchema>;
export type ReportAgent = z.infer<typeof reportSchema>;
export type RolloutStatus = 'rollout' | 'active' | 'rolled_back';

export interface RolloutSummary {
  id: string;
  targetVersion: string;
  status: RolloutStatus;
  createdAt: number;
  updatedAt: number;
}

export interface RolloutTarget {
  agentId: string;
  previousStableVersion: string | null;
  recordedStableVersion: string | null;
  observedAppliedVersion: null;
  manuallyConfirmed: boolean;
  failureCount: number;
  revision: number;
}

export interface RolloutDetail extends RolloutSummary {
  rollbackReason: { code: 'consecutive_failures'; agentId: string; failureCount: number } | null;
  targets: RolloutTarget[];
}

export type RolloutErrorCode =
  | 'COLLECTION_AGENT_BUSY' | 'COLLECTION_BASELINE_CHANGED' | 'COLLECTION_NOT_FOUND'
  | 'COLLECTION_NOT_TARGETED' | 'COLLECTION_WRONG_VERSION' | 'COLLECTION_FINALIZED'
  | 'COLLECTION_STALE_TARGET' | 'COLLECTION_ALREADY_CONFIRMED';

export class RolloutRejected extends Error {
  constructor(readonly code: RolloutErrorCode) {
    super('未登记灰度操作');
  }
}

export function applyReport(target: RolloutTarget, report: ReportAgent): RolloutTarget {
  if (report.expectedRevision !== target.revision) throw new RolloutRejected('COLLECTION_STALE_TARGET');
  if (report.action === 'confirm' && target.manuallyConfirmed) {
    throw new RolloutRejected('COLLECTION_ALREADY_CONFIRMED');
  }
  const manuallyConfirmed = report.action === 'confirm';
  return {
    ...target,
    manuallyConfirmed,
    failureCount: manuallyConfirmed ? 0 : target.failureCount + 1,
    revision: target.revision + 1,
  };
}
