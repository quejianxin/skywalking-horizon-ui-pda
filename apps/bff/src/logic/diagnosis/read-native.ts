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

import type { FetchLike, NativeSpan, NativeTraceReadContext } from '@skywalking-horizon-ui/api-client';
import type { ConfigSource } from '../../config/loader.js';
import { buildOapOpts } from '../../client/graphql.js';
import { readNativeTraceSpans, type NativeTraceDuration } from '../../client/native-trace.js';
import { getServerOffsetMinutes, windowFromRange } from '../../util/window.js';
import { inspectSqlProjection } from './sql-verification.js';
import { analyzeNativeTrace, type BusinessOperationLookup } from './native-rules.js';

export interface NativeDiagnosisRequest {
  traceId: string;
  context: NativeTraceReadContext;
}

export interface NativeDiagnosisDependencies {
  config: ConfigSource;
  fetch?: FetchLike;
  signal?: AbortSignal;
  businessOperation?: BusinessOperationLookup;
}

async function resolveDuration(
  context: NativeTraceReadContext,
  deps: NativeDiagnosisDependencies,
): Promise<NativeTraceDuration | undefined> {
  if (!context.window) return undefined;
  const { startMs, endMs, step } = context.window;
  // 原生列表的 SECOND 与按 ID 查询的 HOUR 是不同协议精度。保留原绝对范围，明确报告实际回查精度。
  const detailStep = step === 'SECOND' ? 'HOUR' : step;
  const offset = await getServerOffsetMinutes(deps.config, deps.fetch, deps.signal);
  const window = windowFromRange(detailStep, startMs, endMs, offset);
  if (!window) throw new Error('诊断时间范围无效');
  return { ...window, ...(context.stage === 'cold' ? { coldStage: true } : {}) };
}

export async function readNativeDiagnosis(
  request: NativeDiagnosisRequest,
  deps: NativeDiagnosisDependencies,
) {
  const { traceId, context } = request;
  const duration = await resolveDuration(context, deps);
  const opts = buildOapOpts(deps.config.current, deps.fetch, deps.signal);
  const spans = await readNativeTraceSpans(opts, traceId, duration);
  // 拒绝把 OAP 返回的其他 ID 拼入当前报告；同一个列表行可能聚合多个实际 ID。
  const exact = spans.filter((span) => span.traceId === traceId);
  const evidence = hasWindowEvidence(exact, context.window) ? exact : [];
  return {
    ...analyzeNativeTrace(traceId, evidence, deps.businessOperation),
    sqlCheck: inspectSqlProjection(traceId, evidence),
    source: 'native' as const,
    context,
    lookupStep: duration?.step ?? null,
  };
}

function hasWindowEvidence(spans: readonly NativeSpan[], window: NativeTraceReadContext['window']): boolean {
  if (!window) return true;
  // OAP 按桶回查，只有实际 Span 与原查询窗口相交才保留整条链路。
  return spans.some(({ startTime, endTime }) => Number.isSafeInteger(startTime) && Number.isSafeInteger(endTime)
    && startTime <= endTime && startTime <= window.endMs && endTime >= window.startMs);
}
