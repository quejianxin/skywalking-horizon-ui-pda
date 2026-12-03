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

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import cookie from '@fastify/cookie';
import type { LogRuleDetail, LogRuleSpec, LogRuleVersion } from '@skywalking-horizon-ui/api-client';
import Fastify from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';
import type { ConfigSource } from '../../config/loader.js';
import { configSchema } from '../../config/schema.js';
import { LogRuleStore } from '../../logic/log-rules/rule-store.js';
import { logSourceInputSchema, LogSourceStore } from '../../logs/sources.js';
import { makeRouteAuthHook } from '../../rbac/route-policy.js';
import { SessionStore } from '../../user/sessions.js';
import { registerLogIncidentRoutes } from './log-incidents.js';
import { registerLogRuleRoutes } from './log-rules.js';

const ROOT = '/api/log-rules';
const ES_URL = 'https://es.example.test';
const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(cleanup.splice(0).map((close) => close()));
});

async function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'horizon-log-rule-routes-'));
  const rules = new LogRuleStore(join(directory, 'rules.sqlite'));
  const app = Fastify();
  cleanup.push(async () => { await app.close(); rules.close(); rmSync(directory, { recursive: true, force: true }); });
  const cfg = configSchema.parse({
    rbac: { roles: {
      editor: ['log-rule:read', 'log-rule:write'], publisher: ['log-rule:read', 'log-rule:publish', 'logs:read', 'external-logs:read'],
      scoped: ['log-rule:read', 'log-rule:write', 'log-rule:publish', 'incident:read', 'logs:read@GENERAL[payments]', 'external-logs:read'],
      wildcard: ['*'],
    } },
  });
  const config: ConfigSource = { current: cfg, current_: () => cfg, path: '', onChange: () => () => {}, close: async () => {} };
  const sessions = new SessionStore({ ttlMinutes: 60 });
  cleanup.push(() => sessions.close());
  const headers = (actor: string, role: string) => ({ cookie: `horizon_sid=${sessions.create(actor, [role]).sid}` });
  const sources = new LogSourceStore({ filePath: join(directory, 'sources.json'), allowedBaseUrls: new Set([ES_URL]) });
  const source = logSourceInputSchema.parse({ name: 'test source', url: ES_URL, index: 'app-logs-*' });
  const { id: sourceId } = sources.create(source, 'operator');
  const spec: LogRuleSpec = {
    name: 'Errors', description: '', sourceId, query: 'level:ERROR', environment: 'test', groupBy: [],
    window: { sizeMinutes: 5, everyMinutes: 1, latenessMinutes: 1 },
    condition: { metric: 'count', op: 'gte', value: 1, consecutive: 1, minSample: 1, denominatorQuery: '' },
    recovery: null, noData: 'unknown', severity: 'P3', notification: null,
  };
  await app.register(cookie);
  app.addHook('onRoute', makeRouteAuthHook({ config, sessions }));
  registerLogRuleRoutes(app, { config, sessions, sources, rules, channels: [] });
  registerLogIncidentRoutes(app, { config, sessions });
  await app.ready();
  const editor = headers('editor-a', 'editor');
  const create = await app.inject({ method: 'POST', url: ROOT, headers: editor, payload: spec });
  expect(create.statusCode).toBe(201);
  const draft = create.json<LogRuleDetail>();
  return { app, editor, headers, draft, spec, sources, source, sessions, config: cfg, url: `${ROOT}/${draft.summary.id}` };
}

it('独立浏览器会话更新草稿时，过期哈希返回 HTTP 409 且不覆盖最新草稿', async () => {
  const { app, draft, editor, headers, spec, url } = await setup();
  const other = headers('editor-b', 'editor');
  const before = await app.inject({ url, headers: other });
  expect(before.statusCode).toBe(200);
  const nextSpec = { ...spec, query: 'level:WARN' };
  const updated = await app.inject({ method: 'PUT', url, headers: editor, payload: { spec: nextSpec, expectedDraftHash: draft.draftHash } });
  expect(updated.statusCode).toBe(200);
  const stale = await app.inject({ method: 'PUT', url, headers: other,
    payload: { spec: { ...spec, query: 'level:INFO' }, expectedDraftHash: before.json<LogRuleDetail>().draftHash } });
  expect(stale.statusCode).toBe(409);
  expect(stale.json()).toMatchObject({ code: 'LOG_RULE_CONFLICT' });
  expect((await app.inject({ url, headers: other })).json<LogRuleDetail>().draft).toEqual(nextSpec);
  const remove = (expectedDraftHash: string) => app.inject({ method: 'DELETE', url, headers: other, payload: { expectedDraftHash } });
  expect((await remove(draft.draftHash)).statusCode).toBe(409);
  expect((await app.inject({ url, headers: other })).json<LogRuleDetail>().draft).toEqual(nextSpec);
  expect((await remove(updated.json<LogRuleDetail>().draftHash)).statusCode).toBe(204);
  expect((await app.inject({ url, headers: other })).statusCode).toBe(404);
});

it('限定服务的日志权限和通配权限不能读取外部来源或发布规则', async () => {
  const { app, url, headers, draft } = await setup();
  const fieldCaps = vi.fn();
  vi.stubGlobal('fetch', fieldCaps);
  for (const role of ['scoped', 'wildcard']) {
    const auth = headers(role, role);
    expect((await app.inject({ method: 'POST', url: `${url}/publish`, headers: auth,
      payload: { expectedDraftHash: draft.draftHash } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `${url}/test`, headers: auth,
      payload: { fromMs: Date.now() - 600_000, toMs: Date.now() } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `${url}/enable`, headers: auth, payload: {} })).statusCode).toBe(403);
    expect((await app.inject({ url: `/api/log-incidents/${draft.summary.id}/capture`, headers: auth })).statusCode).toBe(403);
  }
  expect(fieldCaps).not.toHaveBeenCalled();
});

it.each(['权限', '会话', '来源', '草稿'] as const)('字段校验期间%s变化时不发布旧快照', async (changed) => {
  const { app, url, editor, config, draft, spec, sources, source, sessions } = await setup();
  const session = sessions.create('publisher', ['publisher']);
  const publisher = { cookie: `horizon_sid=${session.sid}` };
  const requested = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Response>();
  vi.stubGlobal('fetch', vi.fn(() => { requested.resolve(); return response.promise; }));
  const publish = app.inject({ method: 'POST', url: `${url}/publish`, headers: publisher,
    payload: { expectedDraftHash: draft.draftHash } });
  await requested.promise;
  try {
    if (changed === '权限') config.rbac.roles.publisher = ['log-rule:read'];
    if (changed === '会话') sessions.destroy(session.sid);
    if (changed === '来源') sources.update(spec.sourceId, { ...source, index: 'fresh-logs-*' }, 'operator');
    if (changed === '草稿') {
      const updated = await app.inject({ method: 'PUT', url, headers: editor,
        payload: { spec: { ...spec, query: 'level:WARN' }, expectedDraftHash: draft.draftHash } });
      expect(updated.statusCode).toBe(200);
    }
  } finally {
    response.resolve(Response.json({ fields: { '@timestamp': { date: { searchable: true } } } }));
  }
  expect((await publish).statusCode).toBe(changed === '权限' || changed === '会话' ? 403 : 409);
  expect((await app.inject({ url, headers: editor })).json<LogRuleDetail>().summary.activeVersion).toBeNull();
});

it('P95 字段映射冲突时拒绝发布，未发起聚合查询', async () => {
  const { app, url, editor, headers, spec, draft } = await setup();
  const created = await app.inject({ method: 'PUT', url, headers: editor, payload: {
    expectedDraftHash: draft.draftHash, spec: { ...spec, condition: { ...spec.condition, metric: 'p95',
      aggregation: { field: 'latency_ms', unit: 'ms' } } },
  } });
  expect(created.statusCode).toBe(200);
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json({ fields: {
    '@timestamp': { date: { searchable: true } }, latency_ms: { keyword: { aggregatable: true }, long: { aggregatable: true } },
  } }));
  vi.stubGlobal('fetch', fetch);
  const publisher = headers('publisher', 'publisher');
  const result = await app.inject({ method: 'POST', url: `${url}/publish`, headers: publisher,
    payload: { expectedDraftHash: created.json<LogRuleDetail>().draftHash } });
  expect(result.statusCode).toBe(400);
  expect(result.json()).toMatchObject({ details: [{ path: 'condition.aggregation.field', message: 'latency_ms' }] });
  expect(fetch).toHaveBeenCalledOnce();
  const requestUrl = new URL(String(fetch.mock.calls[0][0]));
  expect(requestUrl.pathname).toContain('_field_caps');
  expect(requestUrl.searchParams.get('fields')).toContain('latency_ms');
});

it('源配置变更可由独立发布者重新绑定，历史版可按版本号定位', async () => {
  const { app, url, headers, draft, sources, source, spec } = await setup();
  const publisher = headers('publisher', 'publisher');
  const fieldCaps = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json({
    fields: { '@timestamp': { date: { searchable: true } } },
  }));
  vi.stubGlobal('fetch', fieldCaps);
  const publish = () => app.inject({ method: 'POST', url: `${url}/publish`, headers: publisher,
    payload: { expectedDraftHash: draft.draftHash } });
  expect((await publish()).statusCode).toBe(200);
  sources.update(spec.sourceId, { ...source, index: 'new-logs-*' }, 'operator');
  const changed = await app.inject({ url, headers: publisher });
  expect(changed.json()).toMatchObject({ sourceBindingChanged: true, summary: { activeVersion: 1 } });
  const rebound = await publish();
  expect(rebound.statusCode).toBe(200);
  expect(rebound.json()).toMatchObject({ summary: { activeVersion: 2 }, active: spec });
  expect(String(fieldCaps.mock.calls.at(-1)?.[0])).toContain('/new-logs-*/_field_caps');
  expect((await app.inject({ url, headers: publisher })).json()).toMatchObject({ sourceBindingChanged: false });
  const history = await app.inject({ url: `${url}/versions?includeVersion=1`, headers: publisher });
  expect(history.statusCode).toBe(200);
  const { versions } = history.json<{ versions: LogRuleVersion[] }>();
  expect(versions.map(({ version, hash }) => [version, hash])).toEqual([[2, draft.draftHash], [1, draft.draftHash]]);
  expect(versions.every((version) => !Object.hasOwn(version, 'sourceRef'))).toBe(true);
});
