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

import type {
  DiagnosisLogCheck, DiagnosisLogFact, DiagnosisReport, NativeTraceReadContext,
} from '@skywalking-horizon-ui/api-client';
import { z } from 'zod';
import { readNativeDiagnosis, type NativeDiagnosisDependencies, type NativeDiagnosisRequest } from './read-native.js';

export type BusinessMapping = ReadonlyMap<string, string>;

const mappingEntries = z.array(z.object({
  service: z.string().min(1).max(128), endpoint: z.string().min(1).max(256),
  operation: z.string().trim().min(1).max(100).regex(/^[^\p{C}]+$/u),
}).strict()).max(500);

export function parseBusinessMapping(raw: string): BusinessMapping {
  if (!raw) return new Map();
  try {
    const entries = mappingEntries.parse(JSON.parse(raw));
    const mapping = new Map(entries.map(({ service, endpoint, operation }) => [JSON.stringify([service, endpoint]), operation]));
    if (mapping.size !== entries.length) throw new Error('业务映射键重复');
    return mapping;
  } catch {
    throw new Error('HORIZON_DIAGNOSIS_BUSINESS_MAPPING 必须是 service、endpoint、operation 不重复的 JSON 数组');
  }
}

export interface TaskEvidence {
  log: DiagnosisLogFact | null;
  trace: NativeDiagnosisRequest | null;
  analysis?: 'log-ai';
}

function unavailable(context: NativeTraceReadContext): NonNullable<DiagnosisReport['trace']> {
  return { context, coverage: 'unavailable', lookupStep: null, note: null, operations: [], findings: [] };
}

async function readTraceReport(
  request: NativeDiagnosisRequest,
  deps: NativeDiagnosisDependencies,
  mapping: BusinessMapping,
): Promise<NonNullable<DiagnosisReport['trace']>> {
  try {
    const trace = await readNativeDiagnosis(request, {
      ...deps, businessOperation: (service, endpoint) => mapping.get(JSON.stringify([service, endpoint])),
    });
    return {
      context: trace.context, lookupStep: trace.lookupStep,
      coverage: trace.traceMissing ? 'missing' : 'observed',
      note: trace.summary.note,
      operations: trace.operations, sqlCheck: trace.sqlCheck,
      findings: trace.ruleReport.findings,
    };
  } catch (error) {
    if (deps.signal?.aborted) throw error;
    return unavailable(request.context);
  }
}

function relate(log: DiagnosisLogFact | null, trace: DiagnosisReport['trace']): DiagnosisReport['relationship'] {
  if (!log || !trace) return 'not-requested';
  if (trace.coverage !== 'observed') return 'trace-unverified';
  // 日志只记录文本提及超时；没有精确 Span 引用，不把它归给任一 Span。
  if (log.mentionsTimeout && trace.operations.length > 0 && trace.operations.every((operation) => !operation.isError)) {
    return 'observations-differ';
  }
  return 'exact-trace-id';
}

export function logModelChecks(report: DiagnosisReport): readonly DiagnosisLogCheck[] {
  const { log, trace } = report;
  if (!log) return [];
  return [
    ...(log.mentionsTimeout ? ['L-VERIFY-TIMEOUT'] as const : []),
    ...(log.signals?.includes('connection') ? ['L-VERIFY-CONNECTION'] as const : []),
    ...(log.signals?.includes('resource') ? ['L-VERIFY-RESOURCE'] as const : []),
    ...(trace ? ['L-CORRELATE-TRACE'] as const : []),
    ...(log.level === 'warn' || log.level === 'error' ? ['L-COMPARE-LEVELS'] as const : []),
    'L-REVIEW-WINDOW',
  ];
}

export async function prepareTaskReport(
  evidence: TaskEvidence,
  deps: NativeDiagnosisDependencies,
  mapping: BusinessMapping,
): Promise<DiagnosisReport> {
  const trace = evidence.trace ? await readTraceReport(evidence.trace, deps, mapping) : null;
  return { log: evidence.log, trace, relationship: relate(evidence.log, trace), model: 'not-used' };
}
