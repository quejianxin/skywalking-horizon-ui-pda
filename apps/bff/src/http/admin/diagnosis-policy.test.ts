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
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import type { DiagnosisTaskMode } from '@skywalking-horizon-ui/api-client';
import type { ConfigSource } from '../../config/loader.js';
import { configSchema } from '../../config/schema.js';
import { DiagnosisPolicyService } from '../../logic/diagnosis-policy/service.js';
import { DiagnosisTaskStore } from '../../logic/diagnosis/task-store.js';
import { makeRouteAuthHook } from '../../rbac/route-policy.js';
import { SessionStore } from '../../user/sessions.js';
import { registerDiagnosisPolicyRoutes } from './diagnosis-policy.js';

const RUNS = '/api/admin/diagnosis-policy/runs';
const GOVERNANCE = ['diagnosis-policy:read', 'diagnosis-task:read'];
const LOGS = 'logs:read';
const TRACES = ['traces:read', 'diagnosis:read'];
const ALICE = 'alice';
const BOB = 'bob';

async function setup() {
  const full = [...GOVERNANCE, LOGS, ...TRACES];
  const makeConfig = (reader: string[]) => configSchema.parse({ rbac: { roles: { reader, full, wildcard: ['*'] } } });
  let cfg = makeConfig(full);
  const config: ConfigSource = { get current() { return cfg; }, current_: () => cfg,
    path: '', onChange: () => () => {}, close: async () => {} };
  const sessions = new SessionStore({ ttlMinutes: 60 });
  const tasks = new DiagnosisTaskStore(':memory:');
  const policy = new DiagnosisPolicyService({ filePath: ':memory:', settings: { view: () => { throw new Error('规则模式不读取模型'); } } });
  const app = Fastify();
  await app.register(cookie);
  app.addHook('onRoute', makeRouteAuthHook({ config, sessions }));
  registerDiagnosisPolicyRoutes(app, { config, sessions, policy, tasks });
  app.addHook('onClose', async () => { await sessions.close(); policy.close(); tasks.close(); });
  const seed = (actor: string, mode: DiagnosisTaskMode, logSource?: 'oap' | 'elasticsearch') => {
    const { task } = tasks.admit({ actor, mode, requestId: randomUUID(), requestHash: randomUUID(), logSource,
      traceId: mode === 'log' || mode === 'investigation' ? null : 'fixture-trace', policyVersion: '0', rulesVersion: 'fixture/v1' });
    policy.freezeRun({ actor, runId: task.id });
    return task.id;
  };
  const signIn = (actor: string, role = 'reader') => sessions.create(actor, [role]);
  const read = (sid: string) => app.inject({ url: RUNS, headers: { cookie: `horizon_sid=${sid}` } });
  return { app, policy, seed, signIn, read, revoke: (sid: string) => sessions.destroy(sid), setGrants: (grants: string[]) => { cfg = makeConfig(grants); } };
}

function ids(response: Awaited<ReturnType<Awaited<ReturnType<typeof setup>>['read']>>) {
  expect(response.statusCode).toBe(200);
  expect(response.headers['cache-control']).toBe('no-store');
  return response.json<{ runId: string }[]>().map(({ runId }) => runId).sort();
}

describe('冻结诊断运行的访问范围', () => {
  it('只返回本人的任务，降权后按当前全局数据权限重新过滤', async () => {
    const ctx = await setup();
    try {
      const logId = ctx.seed(ALICE, 'log', 'oap');
      const traceId = ctx.seed(ALICE, 'trace');
      const jointId = ctx.seed(ALICE, 'joint', 'oap');
      ctx.seed(ALICE, 'log');
      const bobId = ctx.seed(BOB, 'log', 'oap');
      ctx.policy.freezeRun({ actor: ALICE, runId: randomUUID() });
      const alice = ctx.signIn(ALICE);
      expect(ids(await ctx.read(alice.sid))).toEqual([logId, traceId, jointId].sort());
      expect(ids(await ctx.read(ctx.signIn(BOB, 'full').sid))).toEqual([bobId]);
      ctx.setGrants([...GOVERNANCE, LOGS]);
      expect(ids(await ctx.read(alice.sid))).toEqual([logId]);
      ctx.setGrants([...GOVERNANCE, ...TRACES]);
      expect(ids(await ctx.read(alice.sid))).toEqual([traceId]);
      ctx.setGrants([...GOVERNANCE, `${LOGS}@GENERAL[orders]`, `${TRACES[0]}@GENERAL[orders]`, TRACES[1]]);
      expect(ids(await ctx.read(alice.sid))).toEqual([]);
    } finally { await ctx.app.close(); }
  });

  it('撤销外部日志或 OAP 调查授权后隐藏对应的历史运行', async () => {
    const ctx = await setup();
    try {
      const externalId = ctx.seed(ALICE, 'investigation', 'elasticsearch');
      const oapId = ctx.seed(ALICE, 'investigation', 'oap');
      const { sid } = ctx.signIn(ALICE);
      ctx.setGrants([...GOVERNANCE, LOGS, 'external-logs:read', 'cluster:read']);
      expect(ids(await ctx.read(sid))).toEqual([externalId, oapId].sort());
      ctx.setGrants([...GOVERNANCE, LOGS, 'cluster:read']);
      expect(ids(await ctx.read(sid))).toEqual([oapId]);
      ctx.setGrants([...GOVERNANCE, LOGS, 'external-logs:read']);
      expect(ids(await ctx.read(sid))).toEqual([externalId]);
    } finally { await ctx.app.close(); }
  });

  it('全局配额同时需要管理员能力和显式诊断授权', async () => {
    const ctx = await setup();
    try {
      const { sid } = ctx.signIn(ALICE);
      const read = () => ctx.app.inject({ url: '/api/admin/diagnosis-policy/quota/all', headers: { cookie: `horizon_sid=${sid}` } });
      const grants = ['diagnosis-policy:read', 'diagnosis-policy:quota-all'];
      ctx.setGrants(grants);
      expect((await read()).statusCode).toBe(403);
      ctx.setGrants(['admin']);
      expect((await read()).statusCode).toBe(403);
      ctx.setGrants(['admin', ...grants]);
      expect((await read()).statusCode).toBe(200);
    } finally { await ctx.app.close(); }
  });

  it('不接受通配治理授权，注销和缺失会话不能读取', async () => {
    const ctx = await setup();
    try {
      const alice = ctx.signIn(ALICE);
      expect((await ctx.app.inject(RUNS)).statusCode).toBe(401);
      expect((await ctx.read(ctx.signIn(ALICE, 'wildcard').sid)).statusCode).toBe(403);
      ctx.revoke(alice.sid);
      expect((await ctx.read(alice.sid)).statusCode).toBe(401);
    } finally { await ctx.app.close(); }
  });
});
