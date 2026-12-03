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
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type {
  DiagnosisLogFact, DiagnosisReport, DiagnosisTaskMode, DiagnosisTaskSummary, InvestigationSearch,
} from '@skywalking-horizon-ui/api-client';
import { z } from 'zod';
import { buildOapOpts } from '../../client/graphql.js';
import { LogQuerySyntaxError, parseLogQuery } from '../../logs/query.js';
import {
  LogSourceConfigurationError, LogSourceNotFoundError, type LogSourceStore,
} from '../../logs/sources.js';
import type { LogSourceRecord } from '../../logs/types.js';
import { sessionHasVerb } from '../../rbac/policy.js';
import type { Session } from '../../user/sessions.js';
import { requireAuth, requireBrowserSession, type AuthDeps } from '../../user/middleware.js';
import { getServerOffsetMinutes } from '../../util/window.js';
import { epochMs, nativeDiagnosisSchema, traceContextSchema, traceIdSchema } from '../../logic/diagnosis/native-request.js';
import type { DiagnosisLogReferences } from '../../logic/diagnosis/log-references.js';
import { NATIVE_RULES_VERSION } from '../../logic/diagnosis/native-rules.js';
import { DiagnosisTaskError, type DiagnosisTaskStore, type TaskAccess } from '../../logic/diagnosis/task-store.js';
import type { DiagnosisTaskWorker } from '../../logic/diagnosis/task-worker.js';
import { logModelChecks, prepareTaskReport, type BusinessMapping, type TaskEvidence } from '../../logic/diagnosis/task-report.js';
import type { DiagnosisPolicyService } from '../../logic/diagnosis-policy/service.js';
import { MODEL_RULE_IDS } from '../../logic/diagnosis-policy/model.js';
import type { IngestDiagnosisClient } from '../../client/ingest-diagnosis.js';
import { intentSignals } from '../../logic/diagnosis/investigation-evidence.js';
import {
  investigationQuestionSchema, investigationSearchSchema,
} from '../../logic/diagnosis/investigation-request.js';
import { bindIncidentInvestigation, type IncidentInvestigationDeps } from '../../logic/diagnosis/incident-investigation.js';
import { LogRuleValidationError } from '../../logic/log-rules/model.js';
import { LogRuleConflictError, LogRuleNotFoundError } from '../../logic/log-rules/rule-store.js';
import { runLogInvestigation, type InvestigationBinding } from '../../logic/diagnosis/log-investigation.js';
import { investigationPlaybookSchema } from '../../logic/diagnosis/investigation-playbooks.js';
import { registerTaskEvidenceRoutes } from './diagnosis-task-evidence.js';
import { registerDiagnosisTaskLiveRoutes } from './diagnosis-task-live.js';
import { type DiagnosisRouteDeps } from './diagnosis.js';

const id = z.string().uuid();
const paramsSchema = z.object({ id, alertId: id.optional() });
const createSchema = z.discriminatedUnion('mode', [
  z.object({ requestId: id, mode: z.literal('log'), logRef: id, analysis: z.literal('log-ai').optional() }).strict(),
  z.object({ requestId: id, mode: z.literal('trace'), trace: nativeDiagnosisSchema }).strict(),
  z.object({ requestId: id, mode: z.literal('joint'), logRef: id, analysis: z.literal('log-ai').optional() }).strict(),
  z.object({
    requestId: id, mode: z.literal('investigation'),
    search: investigationSearchSchema, question: investigationQuestionSchema, playbook: investigationPlaybookSchema.optional(),
  }).strict(),
  z.object({ requestId: id, mode: z.literal('incident'), incidentId: id,
    question: investigationQuestionSchema, playbook: investigationPlaybookSchema.optional() }).strict(),
]);
const feedbackSchema = z.object({ value: z.enum(['helpful', 'incorrect', 'insufficient-evidence']) }).strict();
const listQuery = z.object({
  traceId: traceIdSchema.optional(),
  incidentId: id.optional(),
  status: z.enum(['queued', 'running', 'completed', 'failed', 'canceled']).optional(),
  fromMs: z.coerce.number().pipe(epochMs).optional(), toMs: z.coerce.number().pipe(epochMs).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
}).strict().refine(({ fromMs, toMs }) => fromMs === undefined || toMs === undefined || fromMs <= toMs);

type Create = z.infer<typeof createSchema>;
type InvestigationCreate = Extract<Create, { mode: 'investigation' | 'incident' }>;
type DiagnosisCreate = Exclude<Create, InvestigationCreate>;

export interface DiagnosisTasksDeps extends DiagnosisRouteDeps {
  store: DiagnosisTaskStore;
  worker: DiagnosisTaskWorker;
  logRefs: DiagnosisLogReferences;
  policy: DiagnosisPolicyService;
  mapping: BusinessMapping;
  ingest: IngestDiagnosisClient;
  logSources: Pick<LogSourceStore, 'runtime'>;
  incidentInvestigation?: IncidentInvestigationDeps;
}

function allows(deps: AuthDeps, session: Session, verb: string): boolean {
  return sessionHasVerb(deps.config.current, session, verb);
}

export function diagnosisTaskAccess(deps: AuthDeps, session: Session): TaskAccess {
  const modes: DiagnosisTaskMode[] = [];
  if (!allows(deps, session, 'diagnosis-task:read')) return { actor: session.username, modes };
  const logs = allows(deps, session, 'logs:read');
  const traces = allows(deps, session, 'traces:read') && allows(deps, session, 'diagnosis:read');
  if (logs) modes.push('log', 'investigation');
  if (traces) modes.push('trace');
  if (logs && traces) modes.push('joint');
  return {
    actor: session.username, modes,
    canReadExternalLogs: logs && allows(deps, session, 'external-logs:read'),
    canReadOapInvestigation: logs && allows(deps, session, 'cluster:read'),
    canReadIncidents: allows(deps, session, 'incident:read') && allows(deps, session, 'log-rule:read'),
  };
}

function allowsSource(access: TaskAccess, mode: DiagnosisTaskMode, source?: DiagnosisLogFact['source']): boolean {
  if (source === 'elasticsearch') return access.canReadExternalLogs === true;
  return mode !== 'investigation' || access.canReadOapInvestigation === true;
}

function resolveEvidence(input: DiagnosisCreate, deps: DiagnosisTasksDeps, session: Session): TaskEvidence | null {
  if (input.mode === 'trace') return { log: null, trace: input.trace };
  const selected = deps.logRefs.resolve(session, input.logRef);
  if (!selected) return null;
  if (input.mode === 'log') return { log: selected.fact, trace: null, analysis: input.analysis };
  if (!selected.traceId) return null;
  const context = traceContextSchema.safeParse({
    stage: selected.fact.stage ?? 'default', window: { ...selected.fact.window, step: 'SECOND' },
  });
  if (!context.success) return null;
  return { log: selected.fact, trace: { traceId: selected.traceId, context: context.data }, analysis: input.analysis };
}

function bad(reply: FastifyReply, code = 'BAD_DIAGNOSIS_TASK') {
  return reply.code(400).send({ code, message: '诊断任务参数不合法' });
}

function digest(parts: readonly (string | number | boolean)[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
}

async function resolveOapInvestigation(
  search: InvestigationSearch & { source: 'oap' }, deps: DiagnosisTasksDeps,
): Promise<InvestigationBinding> {
  const offsetMinutes = await getServerOffsetMinutes(deps.config, deps.fetch);
  const baseUrl = deps.config.current.oap.queryUrl;
  const ref = (queryUrl: string): string => digest([queryUrl, offsetMinutes]);
  const scopeRef = ref(baseUrl);
  return {
    search, source: { kind: 'oap', stage: 'default' }, scopeRef,
    resolve: () => {
      const queryUrl = deps.config.current.oap.queryUrl;
      return {
        scopeRef: ref(queryUrl), kind: 'oap',
        oap: { opts: buildOapOpts(deps.config.current, deps.fetch), offsetMinutes },
      };
    },
  };
}

function esScopeRef(record: LogSourceRecord): string {
  return digest([
    record.id, record.url, record.index, record.timeField, record.auth, record.username,
    record.tlsVerify, record.maxRows, JSON.stringify(record.traceIdFields), JSON.stringify(record.messageFields),
  ]);
}

async function resolveEsInvestigation(
  search: InvestigationSearch & { source: 'elasticsearch' }, deps: DiagnosisTasksDeps,
): Promise<InvestigationBinding> {
  // 与检索页同一套语法校验：非法查询在提交时拒绝，不进入后台任务。
  parseLogQuery(search.query);
  const record = deps.logSources.runtime(search.sourceId);
  return {
    search, source: { kind: 'elasticsearch', id: record.id, name: record.name, index: record.index },
    scopeRef: esScopeRef(record),
    resolve: () => {
      const current = deps.logSources.runtime(record.id);
      if (current.credential !== record.credential) throw new Error('日志数据源凭据已更新');
      return { scopeRef: esScopeRef(current), kind: 'elasticsearch', es: { record: current, fetch: deps.fetch } };
    },
  };
}

function resolveInvestigation(search: InvestigationSearch, deps: DiagnosisTasksDeps): Promise<InvestigationBinding> {
  return search.source === 'oap' ? resolveOapInvestigation(search, deps) : resolveEsInvestigation(search, deps);
}

function respondInvestigationError(reply: FastifyReply, error: unknown) {
  if (error instanceof LogQuerySyntaxError) {
    return reply.code(400).send({ code: 'BAD_LOG_QUERY', message: error.message, position: error.position });
  }
  if (error instanceof LogSourceNotFoundError || error instanceof LogSourceConfigurationError || error instanceof LogRuleValidationError) {
    return reply.code(422).send({ code: 'LOG_SOURCE_UNAVAILABLE', message: error.message });
  }
  if (error instanceof LogRuleNotFoundError) return reply.code(404).send({ code: 'LOG_INCIDENT_NOT_FOUND' });
  if (error instanceof LogRuleConflictError) return reply.code(409).send({ code: 'LOG_INCIDENT_NOT_INVESTIGABLE', message: error.message });
  return respondError(reply, error);
}

function respondError(reply: FastifyReply, error: unknown) {
  if (!(error instanceof DiagnosisTaskError)) throw error;
  const status = error.code === 'not-found' ? 404 : error.code === 'queue-full' ? 429 : 409;
  return reply.code(status).send({ code: error.code });
}

function canRun(
  req: FastifyRequest, deps: DiagnosisTasksDeps, mode: DiagnosisTaskMode, source?: DiagnosisLogFact['source'], needsIncident = false,
): () => boolean {
  const { sid, username } = req.session!;
  const queryUrl = deps.config.current.oap.queryUrl;
  return () => {
    const current = deps.sessions.get(sid);
    if (current?.username !== username || deps.config.current.oap.queryUrl !== queryUrl) return false;
    const access = diagnosisTaskAccess(deps, current);
    return allows(deps, current, 'diagnosis-task:write') && access.modes.includes(mode)
      && allowsSource(access, mode, source) && (!needsIncident || access.canReadIncidents === true);
  };
}

function enqueue(task: DiagnosisTaskSummary, req: FastifyRequest, deps: DiagnosisTasksDeps, evidence: TaskEvidence): void {
  const isAllowed = canRun(req, deps, task.mode, evidence.log?.source);
  const ref = { runId: task.id, actor: task.actor };
  deps.worker.append({ task, isAllowed,
    begin: () => {
      deps.policy.freezeRun({ ...ref, policyVersion: Number(task.policyVersion) });
      return deps.policy.startRun(ref) !== 'quota-exhausted';
    },
    run: async (signal) => {
      const report = await prepareTaskReport(evidence, { ...deps, signal }, deps.mapping);
      if (signal.aborted || !isAllowed()) return report;
      if (evidence.analysis === 'log-ai') {
        const checks = logModelChecks(report);
        const model = await deps.policy.invokeLogModel(ref, checks, signal);
        const nextLogCheck = model.status === 'completed' && checks.find((check) => check === model.summary);
        return { ...report, model: nextLogCheck ? { nextLogCheck } : 'unavailable' };
      }
      const ids = MODEL_RULE_IDS.filter((id) => report.trace?.findings.some((finding) => finding.ruleId === id));
      if (ids.length === 0) return report;
      const model = await deps.policy.invokeModel(ref, ids, signal);
      if (model.status === 'rules-only') return report;
      const prioritizedRuleId = model.status === 'completed' && ids.find((id) => id === model.summary);
      return { ...report, model: prioritizedRuleId ? { prioritizedRuleId } : 'unavailable' };
    },
  });
}

function enqueueInvestigation(
  task: DiagnosisTaskSummary, req: FastifyRequest, deps: DiagnosisTasksDeps,
  binding: InvestigationBinding, input: InvestigationCreate,
): void {
  const isAllowed = canRun(req, deps, 'investigation', binding.source.kind, input.mode === 'incident');
  const ref = { runId: task.id, actor: task.actor };
  deps.worker.append({ task, isAllowed,
    begin: () => {
      deps.policy.freezeRun({ ...ref, policyVersion: Number(task.policyVersion) });
      return deps.policy.startRun(ref) !== 'quota-exhausted';
    },
    run: async (signal): Promise<DiagnosisReport> => {
      const scope = binding.incidentScope ? { incidentScope: binding.incidentScope } : {};
      const investigation = await runLogInvestigation({
        source: binding.source, scopeRef: binding.scopeRef,
        resolve: () => {
          if (!isAllowed()) throw new Error('日志调查权限已变更');
          return binding.resolve();
        },
        initial: binding.search, intent: intentSignals(input.question), playbook: input.playbook, signal,
        onProgress: (progress) => { if (isAllowed() && !signal.aborted) deps.store.checkpoint(task, { ...progress, ...scope }); },
        chooseNext: (choice, ordinal, choiceSignal) => isAllowed() && !choiceSignal.aborted
          ? deps.policy.invokeInvestigation(ref, choice, ordinal, choiceSignal)
          : Promise.resolve({ status: 'model-call-failed' }),
      });
      return { log: null, trace: null, relationship: 'not-requested', model: 'not-used', investigation: {
        ...investigation, ...scope,
      } };
    },
  });
}

interface TaskKey { actor: string; requestId: string; requestHash: string }

function taskKey(access: TaskAccess, input: Create): TaskKey {
  return {
    actor: access.actor, requestId: input.requestId,
    requestHash: createHash('sha256').update(JSON.stringify(input)).digest('hex'),
  };
}

function submitDiagnosis(
  req: FastifyRequest, reply: FastifyReply, deps: DiagnosisTasksDeps,
  input: DiagnosisCreate, session: Session, key: TaskKey,
) {
  const evidence = resolveEvidence(input, deps, session);
  if (!evidence) return reply.code(422).send({ code: 'LOG_REFERENCE_UNAVAILABLE' });
  const source = evidence.log?.source;
  if (!allowsSource(diagnosisTaskAccess(deps, session), input.mode, source)) {
    return reply.code(403).send({ code: 'permission_denied' });
  }
  const { created, task } = deps.store.admit({ ...key, mode: input.mode, traceId: evidence.trace?.traceId ?? null,
    logSource: source, policyVersion: String(deps.policy.current().version), rulesVersion: NATIVE_RULES_VERSION });
  if (created) enqueue(task, req, deps, evidence);
  return reply.code(created ? 202 : 200).send(task);
}

async function submitInvestigation(
  req: FastifyRequest, reply: FastifyReply, deps: DiagnosisTasksDeps,
  input: InvestigationCreate, key: TaskKey,
) {
  const access = diagnosisTaskAccess(deps, req.session!);
  const source = input.mode === 'incident' ? 'elasticsearch' : input.search.source;
  const incidentId = input.mode === 'incident' ? input.incidentId : undefined;
  // 调查不能按行过滤 OAP 层，也不能把 OAP 层授权映射到外部索引。
  if (!allowsSource(access, 'investigation', source) || (incidentId && !access.canReadIncidents)) {
    return reply.code(403).send({ code: 'permission_denied', reason: 'not_attributable_to_a_service' });
  }
  const prior = deps.store.findRequest(key);
  if (prior) return reply.send(prior);
  const isAllowed = canRun(req, deps, 'investigation', source, !!incidentId);
  const binding = input.mode === 'investigation' ? await resolveInvestigation(input.search, deps)
    : deps.incidentInvestigation && bindIncidentInvestigation(deps.incidentInvestigation, input.incidentId, deps.fetch);
  if (!binding) return reply.code(503).send({ code: 'LOG_INCIDENT_INVESTIGATION_UNAVAILABLE' });
  if (!isAllowed()) return reply.code(403).send({ code: 'permission_denied' });
  const { created, task } = deps.store.admit({ ...key, mode: 'investigation', traceId: null, incidentId,
    logSource: binding.source.kind, policyVersion: String(deps.policy.current().version), rulesVersion: NATIVE_RULES_VERSION });
  if (created) enqueueInvestigation(task, req, deps, binding, input);
  return reply.code(created ? 202 : 200).send(task);
}

async function submit(req: FastifyRequest, reply: FastifyReply, deps: DiagnosisTasksDeps) {
  if (!requireBrowserSession(req, reply)) return reply;
  const parsed = createSchema.safeParse(req.body);
  if (!parsed.success) return bad(reply);
  const input = parsed.data;
  const session = req.session!;
  const access = diagnosisTaskAccess(deps, session);
  const mode = input.mode === 'incident' ? 'investigation' : input.mode;
  if (!access.modes.includes(mode)) return reply.code(403).send({ code: 'permission_denied' });
  const key = taskKey(access, input);
  try {
    if (input.mode === 'investigation' || input.mode === 'incident') return await submitInvestigation(req, reply, deps, input, key);
    return submitDiagnosis(req, reply, deps, input, session, key);
  } catch (error) {
    return mode === 'investigation' ? respondInvestigationError(reply, error) : respondError(reply, error);
  }
}

function mutate(req: FastifyRequest, reply: FastifyReply, deps: DiagnosisTasksDeps, action: 'feedback' | 'ack') {
  if (!requireBrowserSession(req, reply)) return reply;
  const params = paramsSchema.safeParse(req.params);
  if (!params.success) return bad(reply);
  const access = diagnosisTaskAccess(deps, req.session!);
  try {
    if (action === 'ack' && params.data.alertId) {
      return reply.send(deps.store.acknowledge(access, params.data.id, params.data.alertId));
    }
    const body = feedbackSchema.safeParse(req.body);
    if (!body.success) return bad(reply);
    return reply.send(deps.store.feedback(access, params.data.id, body.data.value));
  } catch (error) {
    return respondError(reply, error);
  }
}

export function registerDiagnosisTaskRoutes(app: FastifyInstance, deps: DiagnosisTasksDeps): void {
  const preHandler = [requireAuth(deps), async (_req: FastifyRequest, reply: FastifyReply) => {
    reply.header('Cache-Control', 'no-store');
  }];
  const path = '/api/diagnosis/tasks';
  app.addHook('onClose', async () => {
    try { await deps.worker.close(); } finally { deps.policy.close(); }
  });
  app.get(path, { preHandler }, (req, reply) => {
    const query = listQuery.safeParse(req.query);
    if (!query.success) return bad(reply);
    return reply.send({ tasks: deps.store.list(diagnosisTaskAccess(deps, req.session!), query.data) });
  });
  app.get(`${path}/:id`, { preHandler }, (req, reply) => {
    const params = paramsSchema.safeParse(req.params);
    if (!params.success) return bad(reply);
    try { return reply.send(deps.store.read(diagnosisTaskAccess(deps, req.session!), params.data.id)); }
    catch (error) { return respondError(reply, error); }
  });
  const access = (session: Session) => diagnosisTaskAccess(deps, session);
  registerTaskEvidenceRoutes(app, deps, access);
  registerDiagnosisTaskLiveRoutes(app, path, deps, access);
  app.post(path, { preHandler }, (req, reply) => submit(req, reply, deps));
  app.post(`${path}/:id/feedback`, { preHandler }, (req, reply) => mutate(req, reply, deps, 'feedback'));
  app.post(`${path}/:id/alerts/:alertId/ack`, { preHandler }, (req, reply) => mutate(req, reply, deps, 'ack'));
}
