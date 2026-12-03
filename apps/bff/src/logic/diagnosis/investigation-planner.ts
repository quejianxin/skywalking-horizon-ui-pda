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

import type { InvestigationSignal, InvestigationStep, LogInvestigationReport } from '@skywalking-horizon-ui/api-client';
import { MAX_INVESTIGATION_MODEL_CALLS } from '../diagnosis-policy/quota.js';
import type { InvestigationChoice } from '../diagnosis-policy/model.js';
import type { ModelResult } from '../diagnosis-policy/service.js';
import type { InvestigationQueryPlan } from './investigation-candidates.js';

interface ModelInput {
  candidates: readonly InvestigationChoice[];
  context: readonly string[];
}
export type InvestigationModelSelect = (
  input: ModelInput, ordinal: number, signal: AbortSignal,
) => Promise<ModelResult>;

type PlannerDecision = { candidate: InvestigationQueryPlan; isModel: boolean } | { stop: 'model-stop' | 'no-next-query' };

function summarize(intent: readonly InvestigationSignal[], steps: readonly InvestigationStep[]): string[] {
  // 白名单信号和计数；不能把查询、时间、定位符、日志字段或自由文本送入模型。
  const coverage = steps.map(({ reason, status, total, evidence }) => `${reason}: ${status}; rows=${evidence.length}; total=${total ?? 'unknown'}`);
  const signals = (['timeout', 'connection', 'resource', 'exception'] as const).filter((value) => intent.includes(value));
  return [`Intent signals: ${signals.join(', ') || 'none'}`, ...coverage];
}

export class InvestigationPlanner {
  private calls = 0;
  private fallbackReason: LogInvestigationReport['modelFallback'];

  constructor(private readonly select?: InvestigationModelSelect) {}

  fallback(): LogInvestigationReport['modelFallback'] {
    return this.fallbackReason;
  }

  async choose(
    candidates: readonly InvestigationQueryPlan[], steps: readonly InvestigationStep[],
    intent: readonly InvestigationSignal[], signal: AbortSignal,
  ): Promise<PlannerDecision> {
    const [first] = candidates;
    if (!first) return { stop: 'no-next-query' };
    const fallback = { candidate: first, isModel: false };
    if (!this.select || this.fallbackReason || this.calls >= MAX_INVESTIGATION_MODEL_CALLS || signal.aborted) return fallback;
    const result = await this.select({ candidates: [...candidates.map(({ reason }) => reason), 'stop'],
      context: summarize(intent, steps) }, ++this.calls, signal).catch((): ModelResult => ({ status: 'model-call-failed' }));
    if (result.status === 'completed') {
      if (result.summary === 'stop') return { stop: 'model-stop' };
      const chosen = candidates.find(({ reason }) => reason === result.summary);
      if (chosen) return { candidate: chosen, isModel: true };
    }
    this.fallbackReason = result.status === 'rules-only' ? 'rules-only' : 'model-unavailable';
    return fallback;
  }
}
