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

/**
 * 受限只读的多轮日志调查。
 *
 * 用户提交一次来源、时间窗和问题；实际查询和证据关联在本机完成。受批准模型只接收
 * 可选步骤编号、覆盖状态和计数。失败或预算耗尽仍保留已采证据。
 */

import type {
  InvestigationEvidence, InvestigationPlaybookSelection, InvestigationReason, InvestigationRelation, InvestigationSearch,
  InvestigationSignal, InvestigationSource, InvestigationStep, InvestigationStop, InvestigationWindow,
  LogInvestigationProgress, LogInvestigationReport,
} from '@skywalking-horizon-ui/api-client';
import type { FetchLike } from '@skywalking-horizon-ui/api-client';
import type { GraphqlOptions } from '../../client/graphql.js';
import type { LogSourceRecord } from '../../logs/types.js';
import { LogQuerySyntaxError } from '../../logs/query.js';
import { fetchLogs } from '../log-search/oap.js';
import { runLogSearch } from '../log-search/search.js';
import { fromEsRow, fromOapRow, type MappedRow } from './investigation-evidence.js';
import { planCandidates, type InvestigationQueryPlan } from './investigation-candidates.js';
import { buildInvestigationLinks } from './investigation-links.js';
import { assessInvestigation } from './investigation-playbooks.js';
import { InvestigationPlanner, type InvestigationModelSelect } from './investigation-planner.js';
import { windowFromRange } from '../../util/window.js';

export interface InvestigationLimits {
  /** 含首轮检索在内的查询总次数。 */
  maxQueries: number;
  deadlineMs: number;
  pageSize: number;
}

// 四轮各 50 条受限证据，外加查询、关系和规则元数据，仍可保留一个有界检查点。
const MAX_EVIDENCE_BYTES = 1536;

export const INVESTIGATION_LIMITS: InvestigationLimits = {
  maxQueries: 4, deadlineMs: 30_000, pageSize: 50,
};

export interface InvestigationOapRuntime {
  opts: GraphqlOptions;
  offsetMinutes: number;
}

export interface InvestigationEsRuntime {
  record: LogSourceRecord;
  fetch?: FetchLike;
  scopeFilters?: readonly Record<string, unknown>[];
}

export type InvestigationRuntime = { scopeRef: string } & (
  | { kind: 'oap'; oap: InvestigationOapRuntime }
  | { kind: 'elasticsearch'; es: InvestigationEsRuntime }
);

export interface InvestigationBinding {
  search: InvestigationSearch;
  source: InvestigationSource;
  scopeRef: string;
  incidentScope?: LogInvestigationReport['incidentScope'];
  resolve(): InvestigationRuntime;
}

export interface LogInvestigationDeps {
  /** 提交时冻结的来源，用于报告；执行前会重新解析并核对代际。 */
  source: InvestigationSource;
  scopeRef: string;
  resolve(): InvestigationRuntime;
  initial: InvestigationSearch;
  intent: InvestigationSignal[];
  playbook?: InvestigationPlaybookSelection;
  chooseNext?: InvestigationModelSelect;
  onProgress?: (progress: LogInvestigationProgress) => void;
  signal?: AbortSignal;
  now?: () => number;
  limits?: Partial<InvestigationLimits>;
}

interface ReadOutcome {
  status: InvestigationStep['status'];
  total: number | null;
  rows: MappedRow[];
}

interface EngineStepPlan {
  reason: InvestigationReason;
  window: InvestigationWindow;
  display: InvestigationStep['query'];
  oap: {
    serviceId: string | null;
    instanceId: string | null;
    traceId?: string;
    keywords?: string[];
    tags?: { key: string; value: string }[];
  } | null;
  es: { expression: string } | null;
  requestKey?: string;
}

function initialPlan(initial: InvestigationSearch): EngineStepPlan {
  const window = { startMs: initial.startMs, endMs: initial.endMs };
  if (initial.source === 'oap') {
    return {
      reason: 'initial', window, display: { keywords: initial.keywords, tags: initial.tags },
      oap: { serviceId: null, instanceId: null, keywords: initial.keywords, tags: initial.tags },
      es: null,
    };
  }
  return {
    reason: 'initial', window, display: { expression: initial.query },
    oap: null, es: { expression: initial.query },
  };
}

function relationOf(reason: InvestigationReason): InvestigationRelation {
  switch (reason) {
    case 'exact-trace': return 'exact-trace';
    case 'exact-request': return 'exact-request';
    case 'nearby-instance': return 'possibly-related';
    default: return 'search-match';
  }
}

async function readOap(
  runtime: InvestigationOapRuntime,
  plan: EngineStepPlan,
  signal: AbortSignal | undefined,
  pageSize: number,
): Promise<ReadOutcome> {
  if (!plan.oap) return { status: 'unavailable', total: null, rows: [] };
  const window = windowFromRange('SECOND', plan.window.startMs, plan.window.endMs, runtime.offsetMinutes);
  if (!window) return { status: 'unavailable', total: null, rows: [] };
  const opts = signal ? { ...runtime.opts, signal } : runtime.opts;
  const response = await fetchLogs(
    opts,
    {
      serviceId: plan.oap.serviceId,
      serviceInstanceId: plan.oap.instanceId,
      traceId: plan.oap.traceId,
      keywordsOfContent: plan.oap.keywords,
      tags: plan.oap.tags,
    },
    { start: window.start, end: window.end },
    { pageNum: 1, pageSize },
    false,
  );
  if (!response.reachable) return { status: 'unavailable', total: null, rows: [] };
  const relation = relationOf(plan.reason);
  const rows = selectRows(response.logs.map((row) => fromOapRow(row, relation)), plan);
  return { status: response.hasNext ? 'partial' : 'ok', total: null, rows };
}

async function readEs(
  runtime: InvestigationEsRuntime,
  plan: EngineStepPlan,
  signal: AbortSignal | undefined,
  pageSize: number,
  sourceId: string,
): Promise<ReadOutcome> {
  if (!plan.es) return { status: 'unavailable', total: null, rows: [] };
  try {
    const response = await runLogSearch(runtime.record, {
      sourceId,
      query: plan.es.expression,
      startMs: plan.window.startMs,
      endMs: plan.window.endMs,
      pageSize,
    }, { fetch: runtime.fetch, signal, scopeFilters: runtime.scopeFilters, requireIndices: true });
    if (!response.reachable) return { status: 'unavailable', total: null, rows: [] };
    const relation = relationOf(plan.reason);
    const mapped = response.logs.map((row) => fromEsRow(row, relation, runtime.record.index));
    const rows = selectRows(mapped, plan);
    const isPartial = response.truncated || response.hasNext || mapped.some((row) => row === null);
    const isExact = plan.reason === 'exact-trace' || plan.reason === 'exact-request';
    return { status: isPartial ? 'partial' : 'ok', total: isExact ? null : response.total, rows };
  } catch (err) {
    if (err instanceof LogQuerySyntaxError) return { status: 'unavailable', total: null, rows: [] };
    throw err;
  }
}

async function execute(
  runtime: InvestigationRuntime,
  plan: EngineStepPlan,
  signal: AbortSignal | undefined,
  pageSize: number,
  sourceId: string,
): Promise<ReadOutcome> {
  return runtime.kind === 'oap'
    ? readOap(runtime.oap, plan, signal, pageSize)
    : readEs(runtime.es, plan, signal, pageSize, sourceId);
}

function evidenceOf(log: MappedRow['log']): InvestigationEvidence {
  const { traceId: _traceId, requestId: _requestId, ...rest } = log;
  return rest;
}

/** ES 查询语法可能命中分词结果；只有行里实际带着标识才可作精确证据。 */
function selectRows(rows: readonly (MappedRow | null)[], plan: EngineStepPlan): MappedRow[] {
  return rows.filter((row): row is MappedRow => {
    if (!row || row.log.timestamp < plan.window.startMs || row.log.timestamp >= plan.window.endMs) return false;
    if (plan.reason === 'exact-trace') return row.correlation.traceKey === plan.display.traceId;
    if (plan.reason === 'exact-request') return row.correlation.requestKey === plan.requestKey;
    return true;
  });
}

/** 报告里的筛选条件必须与实际查询一致。 */
function toEnginePlan(plan: InvestigationQueryPlan): EngineStepPlan {
  return {
    reason: plan.reason,
    window: plan.window,
    display: { ...plan.display, ...(plan.oap?.tags?.length ? { tags: plan.oap.tags } : {}) },
    requestKey: plan.requestKey,
    oap: plan.oap ? { ...plan.oap } : null,
    es: plan.es ? { ...plan.es } : null,
  };
}

function currentRuntime(deps: LogInvestigationDeps): InvestigationRuntime | null {
  let runtime: InvestigationRuntime;
  try {
    runtime = deps.resolve();
  } catch {
    return null;
  }
  return runtime.scopeRef === deps.scopeRef && runtime.kind === deps.source.kind ? runtime : null;
}

export async function runLogInvestigation(deps: LogInvestigationDeps): Promise<LogInvestigationReport> {
  const limits = { ...INVESTIGATION_LIMITS, ...deps.limits };
  const now = deps.now ?? Date.now;
  const steps: InvestigationStep[] = [];
  const evidence = new Map<string, MappedRow>();
  const used = new Set<InvestigationReason>(['initial']);
  const startedAt = now();
  const signal = deps.signal ? AbortSignal.any([deps.signal, AbortSignal.timeout(limits.deadlineMs)])
    : AbortSignal.timeout(limits.deadlineMs);
  const sourceId = deps.source.kind === 'elasticsearch' ? deps.source.id : '';
  const planner = new InvestigationPlanner(deps.chooseNext);
  const playbooks = typeof deps.playbook === 'string' ? [deps.playbook] : deps.playbook ?? [];
  const progress = (): LogInvestigationProgress => {
    const collected = [...evidence.values()];
    const modelFallback = planner.fallback();
    const [assessment, ...additionalAssessments] = playbooks.map((item) => assessInvestigation(item, collected));
    return {
      source: deps.source, scopeRef: deps.scopeRef, window: { startMs: deps.initial.startMs, endMs: deps.initial.endMs },
      intent: deps.intent, steps: [...steps], links: buildInvestigationLinks(collected),
      ...(modelFallback ? { modelFallback } : {}),
      ...(assessment ? { assessment } : {}),
      ...(additionalAssessments.length ? { additionalAssessments } : {}),
    };
  };
  const report = (stop: InvestigationStop): LogInvestigationReport => ({ ...progress(), stop });

  let plan = initialPlan(deps.initial);
  let selectedByModel = false;
  while (steps.length < limits.maxQueries) {
    if (signal.aborted || (steps.length > 0 && now() - startedAt >= limits.deadlineMs)) return report('deadline');
    const runtime = currentRuntime(deps);
    if (!runtime) return report('source-unavailable');
    const read = await execute(runtime, plan, signal, limits.pageSize, sourceId).catch((error: unknown) => {
      if (signal.aborted) return null;
      throw error;
    });
    if (signal.aborted || !read) return report('deadline');
    if (!currentRuntime(deps)) return report('source-unavailable');
    const plannedRows = read.rows.filter(({ log }) => Buffer.byteLength(JSON.stringify(evidenceOf(log))) <= MAX_EVIDENCE_BYTES);
    const status = read.status === 'ok' && plannedRows.length < read.rows.length ? 'partial' : read.status;
    const unique = new Map(plannedRows.map((row) => [row.log.key, row]));
    for (const [key, row] of unique) if (!evidence.has(key)) evidence.set(key, row);
    steps.push({
      ...plan.window, queryId: `q${steps.length + 1}`, capturedAt: now(), ...(selectedByModel ? { selectedByModel: true } : {}),
      reason: plan.reason, query: plan.display, status, total: read.total,
      evidence: [...unique.values()].map(({ log }) => evidenceOf(log)),
    });
    if (deps.onProgress) deps.onProgress(progress());
    if (read.status === 'unavailable') return report('source-unavailable');
    used.add(plan.reason);
    if (steps.length >= limits.maxQueries) return report('query-limit');
    const candidates = planCandidates({
      source: deps.source.kind, initial: deps.initial,
      traceField: runtime.kind === 'elasticsearch' ? runtime.es.record.traceIdFields[0] : undefined,
      evidence: [...evidence.values()], intent: deps.intent, used,
    });
    const next = await planner.choose(candidates, steps, deps.intent, signal);
    if (signal.aborted) return report('deadline');
    if ('stop' in next) return report(next.stop);
    plan = toEnginePlan(next.candidate);
    selectedByModel = next.isModel;
  }
  return report('query-limit');
}
