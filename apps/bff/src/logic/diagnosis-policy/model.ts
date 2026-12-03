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

import { createHash } from 'node:crypto';
import type { DiagnosisLogCheck, InvestigationReason } from '@skywalking-horizon-ui/api-client';
import { z } from 'zod';
import { normalizeModelBaseUrl } from '../../ai/model-outbound.js';
import type { AiSettingsStore, AiSettingsView } from '../../ai/settings.js';
import type { ModelAvailability } from './types.js';

export type ModelSettings = Pick<AiSettingsStore, 'view'>;
const opaqueRevision = z.string().uuid();

export const MODEL_RULE_IDS = [
  'R-DB-SLOW', 'R-POOL-WAIT', 'R-SQL-REPEAT', 'R-ASYNC-QUEUE', 'R-LOCK-WAIT', 'R-RPC-SLOW',
] as const;
export type ModelRuleId = (typeof MODEL_RULE_IDS)[number];
export const LOG_MODEL_CHECKS = [
  'L-VERIFY-TIMEOUT', 'L-VERIFY-CONNECTION', 'L-VERIFY-RESOURCE', 'L-CORRELATE-TRACE',
  'L-REVIEW-WINDOW', 'L-COMPARE-LEVELS',
] as const satisfies readonly DiagnosisLogCheck[];
/** 调查轮次的候选下一步；模型只能从中选一个，或选择停止。 */
export const INVESTIGATION_CHOICES = [
  'alternate-terms', 'exact-trace', 'exact-request', 'nearby-instance', 'check-symptom', 'stop',
] as const satisfies readonly (Exclude<InvestigationReason, 'initial'> | 'stop')[];
export type InvestigationChoice = (typeof INVESTIGATION_CHOICES)[number];
export interface ApprovedModelBinding {
  targetRef: string;
  revision: string | null;
}

export interface ModelCallInput {
  binding: Readonly<{ targetRef: string; revision: string }>;
  instructions: readonly string[];
  findingIds: readonly (ModelRuleId | DiagnosisLogCheck | InvestigationChoice)[];
  signal: AbortSignal;
}

/**
 * 未接入时不得调用模型。可信适配器需证明保存配置的代际（包括密钥撤销/轮换），
 * UUID 不得由密钥派生；prepare 不出站，返回的函数只发一次已获准请求，不重试、不重定向。
 * 发出请求前再次核验同一代际，并落实 signal 的取消时限；不允许向配置回退到别的模型。
 */
export interface VerifiedModelAdapter {
  revision(): string | null;
  prepare(input: ModelCallInput): (() => Promise<string>) | null;
}

function approvedTarget(view: AiSettingsView): string | null {
  if (view.source !== 'settings-file' || !view.enabled || !view.ready || !view.hasApiKey || !view.model.trim()) return null;
  if (view.provider === 'bedrock') {
    return view.region && view.approvedRegions.includes(view.region) ? view.region : null;
  }
  const url = normalizeModelBaseUrl(view.baseUrl);
  return url && view.approvedBaseUrls.includes(url) ? url : null;
}

export function modelTargetRef(provider: AiSettingsView['provider'], target: string, model: string): string {
  return createHash('sha256').update(JSON.stringify([provider, target, model])).digest('hex');
}

export function savedModelBinding(settings: ModelSettings, adapter?: VerifiedModelAdapter): ApprovedModelBinding | null {
  try {
    const view = settings.view();
    const target = approvedTarget(view);
    if (!target) return null;
    const targetRef = modelTargetRef(view.provider, target, view.model);
    const revision = opaqueRevision.safeParse(adapter?.revision());
    return { targetRef, revision: revision.success ? revision.data : null };
  } catch {
    // 配置或适配器不可读，不能按旧结果、环境变量配置或其他模型继续。
    return null;
  }
}

export function modelAvailability(
  approved: ApprovedModelBinding | null, current: ApprovedModelBinding | null, isRevoked = false,
): ModelAvailability {
  if (isRevoked) return 'model-revoked';
  if (!approved) return 'rules-only';
  if (!current) return 'saved-model-unavailable';
  if (current.targetRef !== approved.targetRef) return 'model-config-changed';
  if (!approved.revision || !current.revision) return 'model-verification-unavailable';
  return current.revision === approved.revision ? 'available' : 'model-config-changed';
}
