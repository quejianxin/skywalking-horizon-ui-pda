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

import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import cookie from '@fastify/cookie';
import type { DiagnosisTask, DiagnosisTaskSummary, FetchLike, LogRuleSpec } from '@skywalking-horizon-ui/api-client';
import Fastify from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';
import { IngestDiagnosisClient } from '../../client/ingest-diagnosis.js';
import type { ConfigSource } from '../../config/loader.js';
import { configSchema } from '../../config/schema.js';
import { DiagnosisPolicyService } from '../../logic/diagnosis-policy/service.js';
import { DiagnosisLogReferences } from '../../logic/diagnosis/log-references.js';
import { DiagnosisTaskStore } from '../../logic/diagnosis/task-store.js';
import { DiagnosisTaskWorker } from '../../logic/diagnosis/task-worker.js';
import { IncidentStore } from '../../logic/log-rules/incident-store.js';
import { LogRuleStore } from '../../logic/log-rules/rule-store.js';
import { ruleSource } from '../../logic/log-rules/source.js';
import { logSourceInputSchema, LogSourceStore } from '../../logs/sources.js';
import { makeRouteAuthHook } from '../../rbac/route-policy.js';
import { SessionStore } from '../../user/sessions.js';
import { registerDiagnosisTaskRoutes } from './diagnosis-tasks.js';

const ROOT = '/api/diagnosis/tasks';
const NOW = Date.UTC(2026, 11, 2, 12);
const MINUTE = 60_000;
const END = NOW - MINUTE;
const ES = 'https://fixture-es.example.test';
const GROUP = 'same AND service';
const PERMISSIONS = ['diagnosis-task:read', 'diagnosis-task:write', 'external-logs:read', 'logs:read'];
const OPERATOR = [...PERMISSIONS, 'incident:read', 'log-rule:read'];
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

function seedRule(rules: LogRuleStore, sources: LogSourceStore, sourceId: string, consecutive: number) {
  const spec: LogRuleSpec = {
    name: 'Gateway failures', description: '', sourceId, query: 'level:ERROR', environment: 'fixture', groupBy: ['service', 'instance'],
    window: { sizeMinutes: 5, everyMinutes: 1, latenessMinutes: 1 },
    condition: { metric: 'ratio', op: 'gte', value: 0.25, consecutive, minSample: 1, denominatorQuery: 'kind:request' },
    recovery: null, noData: 'unknown', severity: 'P3', notification: null,
  };
  const draft = rules.createRule('editor', spec, NOW - MINUTE);
  const sourceRef = ruleSource(sources, sourceId).ref;
  const id = draft.summary.id;
  rules.publish({ actor: 'publisher', id, sourceRef, expectedDraftHash: draft.draftHash, note: '' }, NOW - MINUTE);
  const [rule] = rules.activeRules();
  const incidents = new IncidentStore(rules);
  const owner = 'test-executor';
  expect(rules.acquireLease(owner, NOW, MINUTE)).toBe(true);
  expect(incidents.applyWindow({ rule, owner, expected: null, evalEndMs: END, notify: false,
    evaluation: { dataQuality: 'complete', tookMs: 1, warnings: [], groups: [{ labels: { service: GROUP }, count: 3, population: 4 }] },
  }, NOW)).toBe(true);
  return { incidents, incidentId: incidents.listIncidents({}).incidents[0].id, id, spec, draft, sourceRef };
}

async function setup(consecutive = 1) {
  const directory = mkdtempSync(join(tmpdir(), 'horizon-incident-task-'));
  const sources = new LogSourceStore({ filePath: join(directory, 'sources.json'), allowedBaseUrls: new Set([ES]) });
  const input = logSourceInputSchema.parse({ name: 'Fixture logs', url: ES, index: 'app-logs' });
  const { id: sourceId } = sources.create(input, 'operator');
  const rules = new LogRuleStore(':memory:');
  const fixture = seedRule(rules, sources, sourceId, consecutive);
  const cfg = configSchema.parse({ rbac: { roles: { operator: OPERATOR, noIncident: PERMISSIONS,
    noRule: [...PERMISSIONS, 'incident:read'] } } });
  const config: ConfigSource = { current: cfg, current_: () => cfg, path: '', onChange: () => () => {}, close: async () => {} };
  const sessions = new SessionStore({ ttlMinutes: 60 });
  const store = new DiagnosisTaskStore(':memory:');
  const policy = new DiagnosisPolicyService({ filePath: ':memory:', settings: { view: () => { throw new Error('未启用模型'); } } });
  const worker = new DiagnosisTaskWorker(store, vi.fn());
  const fetch = vi.fn<FetchLike>().mockImplementation(async () => Response.json({ took: 2, hits: { total: 1, hits: [{
    _id: 'evidence', _index: input.index, _source: { '@timestamp': END - 1, service: GROUP, message: 'RabbitMQ timeout raw-fixture', level: 'ERROR' },
  }] } }));
  const app = Fastify();
  cleanup.push(async () => { await app.close(); await sessions.close(); rules.close(); rmSync(directory, { recursive: true, force: true }); });
  await app.register(cookie);
  app.addHook('onRoute', makeRouteAuthHook({ config, sessions }));
  registerDiagnosisTaskRoutes(app, { config, sessions, store, worker, policy, fetch, logSources: sources, mapping: new Map(),
    logRefs: new DiagnosisLogReferences(), ingest: new IngestDiagnosisClient({}),
    incidentInvestigation: { incidents: fixture.incidents, rules, sources } });
  const headers = (role: string, actor = role) => ({ cookie: `horizon_sid=${sessions.create(actor, [role]).sid}` });
  const operator = headers('operator');
  const payload = { requestId: randomUUID(), mode: 'incident', incidentId: fixture.incidentId, question: 'RabbitMQ timeout' };
  const submit = (auth = operator, body: typeof payload & { playbook?: unknown } = payload) =>
    app.inject({ method: 'POST', url: ROOT, headers: auth, payload: body });
  return { ...fixture, app, submit, headers, operator, fetch, cfg, rules, payload, sources, sourceId, input };
}

it('事件调查冻结触发版本、精确分组、统计总体和窗口，且只给发起者查看', async () => {
  const { app, submit, headers, fetch, incidentId, operator, rules, id, sourceRef, draft, spec } = await setup();
  const updated = rules.updateDraft('editor', id, { ...spec, query: 'level:WARN' }, draft.draftHash, NOW + 1);
  rules.publish({ actor: 'publisher', id, expectedDraftHash: updated.draftHash, sourceRef, note: '' }, NOW + 2);
  const created = await submit();
  expect(created.statusCode).toBe(202);
  const task = created.json<DiagnosisTaskSummary>();
  expect(task).toMatchObject({ incidentId, traceId: null, mode: 'investigation' });
  expect((await submit()).json<DiagnosisTaskSummary>().id).toBe(task.id);
  const detail = `${ROOT}/${task.id}`;
  await vi.waitFor(async () => {
    const reply = await app.inject({ url: detail, headers: operator });
    expect(reply.json<DiagnosisTask>().status).toBe('completed');
  });
  const result = (await app.inject({ url: detail, headers: operator })).json<DiagnosisTask>();
  expect(result.report?.investigation).toMatchObject({ window: { startMs: END - 5 * MINUTE, endMs: END },
    incidentScope: { ruleVersion: 1, groups: [{ field: 'service', value: GROUP }, { field: 'instance', value: null }], denominatorQuery: 'kind:request' } });
  expect(result.report?.investigation?.steps[0].query.expression).toBe('level:ERROR');
  expect(result.report?.investigation?.steps[0].evidence).toHaveLength(1);
  expect(JSON.stringify(result)).not.toContain('raw-fixture');
  expect(fetch).toHaveBeenCalled();
  for (const [, init] of fetch.mock.calls) {
    expect(JSON.parse(String(init?.body)).query.bool.filter).toEqual(expect.arrayContaining([
      { term: { service: GROUP } }, { bool: { must_not: [{ exists: { field: 'instance' } }] } }, { match: { kind: 'request' } },
    ]));
  }
  const list = `${ROOT}?incidentId=${incidentId}&limit=1`;
  expect((await app.inject({ url: list, headers: operator })).json()).toMatchObject({ tasks: [{ id: task.id }] });
  expect((await app.inject({ url: list, headers: headers('operator', 'other') })).json()).toEqual({ tasks: [] });
  expect((await app.inject({ url: list, headers: headers('noIncident', 'operator') })).json()).toEqual({ tasks: [] });
  expect((await app.inject({ url: detail, headers: headers('noIncident', 'operator') })).statusCode).toBe(404);
  expect((await app.inject({ url: detail, headers: headers('noRule', 'operator') })).statusCode).toBe(404);
});

it('拒绝空数组、重复项和未知排查手册，合法多选进入同一份任务报告', async () => {
  const { app, submit, payload, operator, fetch } = await setup();
  for (const playbook of [[], ['cosmic-mq', 'cosmic-mq'], ['unknown']]) {
    expect((await submit(operator, { ...payload, playbook })).statusCode).toBe(400);
  }
  expect(fetch).not.toHaveBeenCalled();
  const accepted = await submit(operator, { ...payload, playbook: ['cosmic-mq', 'cosmic-schedule'] });
  expect(accepted.statusCode).toBe(202);
  const detail = `${ROOT}/${accepted.json<DiagnosisTaskSummary>().id}`;
  await vi.waitFor(async () => {
    const result = (await app.inject({ url: detail, headers: operator })).json<DiagnosisTask>();
    expect(result).toMatchObject({ status: 'completed', report: { investigation: {
      assessment: { playbookId: 'cosmic-mq' },
      additionalAssessments: [{ playbookId: 'cosmic-schedule' }],
    } } });
  });
});

it('没有事件权限，或来源代际变化，拒绝调查且不查 Elasticsearch', async () => {
  const { submit, headers, fetch, sources, sourceId, input } = await setup();
  expect((await submit(headers('noIncident'))).statusCode).toBe(403);
  expect((await submit(headers('noRule'))).statusCode).toBe(403);
  sources.update(sourceId, { ...input, index: 'replacement-logs' }, 'operator');
  expect((await submit()).statusCode).toBe(409);
  expect(fetch).not.toHaveBeenCalled();
});

it('保存已完成步骤，取消后忽略迟到证据，断线重连可读最后进度', async () => {
  const { app, submit, headers, fetch, operator } = await setup();
  const second = Promise.withResolvers<AbortSignal>();
  const late = Promise.withResolvers<Response>();
  fetch.mockResolvedValueOnce(Response.json({ took: 2, hits: { total: 1, hits: [{
    _id: 'initial', _index: 'app-logs', sort: [String(END - 1)], _source: { service: GROUP, message: 'timeout private-body' },
  }] } }));
  fetch.mockImplementationOnce((_url, init) => {
    second.resolve(init!.signal!);
    return late.promise;
  });
  const { id } = (await submit()).json<DiagnosisTaskSummary>();
  const signal = await second.promise;
  const detail = `${ROOT}/${id}`;
  try {
    const inFlight = (await app.inject({ url: detail, headers: operator })).json<DiagnosisTask>();
    expect(inFlight).toMatchObject({ status: 'running', report: null, checkpoint: { sequence: 1 } });
    expect(inFlight.checkpoint?.investigation.steps[0].evidence[0]).toMatchObject({ timestamp: END - 1 });
    expect(JSON.stringify(inFlight)).not.toContain('private-body');
    expect((await app.inject({ method: 'POST', url: `${detail}/cancel`, headers: headers('operator', 'other') })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `${detail}/cancel`, headers: operator })).json()).toMatchObject({ status: 'canceled' });
    expect(signal.aborted).toBe(true);
    expect((await app.inject({ method: 'POST', url: `${detail}/cancel`, headers: operator })).statusCode).toBe(200);
  } finally {
    late.resolve(Response.json({ hits: { total: 0, hits: [] } }));
  }
  const stream = await app.inject({ url: `${detail}/stream`, headers: { ...operator, 'last-event-id': 'running:1' } });
  expect(stream.statusCode).toBe(200);
  expect(stream.headers['content-type']).toContain('text/event-stream');
  expect(stream.headers['cache-control']).toContain('no-store');
  expect(stream.body).toContain('id: canceled:1\nevent: task');
  const body = stream.body.split('\n').find((line) => line.startsWith('data: '))!;
  expect(JSON.parse(body.slice('data: '.length))).toMatchObject({ status: 'canceled', report: null, checkpoint: { sequence: 1 } });
  expect((await app.inject({ url: `${detail}/stream`, headers: headers('noRule', 'operator') })).statusCode).toBe(404);
});

it('关停前已收到但未开始的 SSE 请求明确结束', async () => {
  const { app, submit, operator } = await setup();
  const entered = Promise.withResolvers<void>();
  const continueRequest = Promise.withResolvers<void>();
  const preClose = Promise.withResolvers<void>();
  app.addHook('preHandler', async (req) => {
    if (!req.url.endsWith('/stream')) return;
    entered.resolve();
    await continueRequest.promise;
  });
  app.addHook('preClose', async () => { preClose.resolve(); });
  const { id } = (await submit()).json<DiagnosisTaskSummary>();
  const stream = app.inject({ url: `${ROOT}/${id}/stream`, headers: operator }).then((response) => response);
  await entered.promise;
  const closing = app.close();
  await preClose.promise;
  continueRequest.resolve();
  const response = await stream;
  expect(response.statusCode).toBe(503);
  expect(response.json()).toMatchObject({ code: 'DIAGNOSIS_STREAM_CLOSING' });
  await closing;
});

it('没有有效索引时把事件回查标为来源不可用，而非完整零命中', async () => {
  const { app, submit, fetch, operator } = await setup();
  fetch.mockResolvedValueOnce(Response.json({ took: 1, hits: { total: 0, hits: [] }, _shards: { total: 0, failed: 0 } }));
  const { id } = (await submit()).json<DiagnosisTaskSummary>();
  await vi.waitFor(async () => {
    const read = (await app.inject({ url: `${ROOT}/${id}`, headers: operator })).json<DiagnosisTask>();
    expect(read.report?.investigation).toMatchObject({ stop: 'source-unavailable', steps: [{ status: 'unavailable', total: null }] });
  });
  expect(fetch).toHaveBeenCalledOnce();
  expect(new URL(String(fetch.mock.calls[0][0])).searchParams.get('allow_no_indices')).toBe('false');
});

it('没有触发窗口或客户端自产范围时拒绝调查', async () => {
  const { submit, fetch, payload, operator } = await setup(2);
  expect((await submit()).statusCode).toBe(409);
  const forged = { ...payload, search: { source: 'oap' } };
  expect((await submit(operator, forged)).statusCode).toBe(400);
  expect(fetch).not.toHaveBeenCalled();
});
