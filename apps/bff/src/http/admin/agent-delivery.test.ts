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

import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import type { AgentDeliverySelection } from '@skywalking-horizon-ui/api-client';
import type { ConfigSource } from '../../config/loader.js';
import { configSchema } from '../../config/schema.js';
import { AgentDeliveryStore } from '../../logic/collection/agent-delivery.js';
import { makeRouteAuthHook } from '../../rbac/route-policy.js';
import { SessionStore } from '../../user/sessions.js';
import { registerAgentDeliveryRoutes } from './agent-delivery.js';

const PATH = '/api/admin/collection/agent-delivery';
const NOW = 1_700_000_000_000;
const TARGET = 'a'.repeat(64);
const HOST = 'agent-host.example.test';
const STARTED_AT = '2023-11-14T22:12:20.123456789Z';
const READ = ['collection:read', 'agent-delivery:read'];
const WRITE = [...READ, 'agent-delivery:write'];

async function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'horizon-delivery-'));
  const requests = join(directory, 'requests');
  mkdirSync(requests);
  mkdirSync(join(directory, 'results'));
  const key = randomBytes(32);
  const keyFile = join(directory, 'key');
  writeFileSync(keyFile, key, { mode: 0o600 });
  const selection: AgentDeliverySelection = { id: randomUUID(), executorId: randomUUID(), containerId: TARGET,
    expectedVersion: 'v1', expectedStartedAt: STARTED_AT, version: 'v2' };
  function inventory(executorId = selection.executorId, updatedAt = NOW, hostName: string | null = HOST, startedAt: string | null = STARTED_AT) {
    writeFileSync(join(directory, 'inventory.json'), JSON.stringify({ executorId, updatedAt,
      ...(hostName === null ? {} : { hostName }),
      targets: [{ containerId: TARGET, name: 'fixture', currentVersion: 'v1', versions: ['v1', 'v2'],
        ...(startedAt === null ? {} : { startedAt }) }],
    }));
  }
  inventory();
  const current = configSchema.parse({ rbac: { roles: { reader: READ, operator: WRITE, wildcard: ['*', 'admin', 'agent-delivery:*'] } } });
  const config: ConfigSource = { current, current_: () => current, path: '', onChange: () => () => {}, close: async () => {} };
  const sessions = new SessionStore({ ttlMinutes: 60 });
  const deps = { config, sessions };
  const app = Fastify();
  await app.register(cookie);
  app.addHook('onRoute', makeRouteAuthHook(deps));
  registerAgentDeliveryRoutes(app, deps, new AgentDeliveryStore(directory, keyFile, () => NOW));
  app.addHook('onClose', async () => { await sessions.close(); rmSync(directory, { recursive: true, force: true }); });
  function actor(username: string, role: string) {
    const { sid } = sessions.create(username, [role]);
    const headers = { cookie: `horizon_sid=${sid}` };
    return {
      read: () => app.inject({ url: PATH, headers }),
      submit: (payload: object = selection) => app.inject({ method: 'POST', url: PATH, headers, payload }),
    };
  }
  return { app, actor, inventory, key, selection, requests };
}

describe('Agent 手动下发', () => {
  it('只有显式授权的浏览器用户能签发，读取与重试不重复写入', async () => {
    const { app, actor, key, selection, requests } = await setup();
    try {
      expect((await app.inject(PATH)).statusCode).toBe(401);
      expect((await actor('wild', 'wildcard').read()).statusCode).toBe(403);
      expect((await actor('guest', 'reader').submit()).statusCode).toBe(403);
      const alice = actor('alice', 'operator');
      const inventory = await alice.read();
      expect(inventory.statusCode).toBe(200);
      expect(inventory.json()).toMatchObject({ executorId: selection.executorId, hostName: HOST, jobs: [] });
      expect(readdirSync(requests)).toEqual([]);
      const queued = await alice.submit();
      expect(queued.statusCode).toBe(202);
      expect(queued.json()).toMatchObject({ id: selection.id, state: 'queued' });
      expect((await alice.submit()).json()).toEqual(queued.json());
      expect((await alice.submit({ ...selection, id: randomUUID() })).json().code).toBe('AGENT_DELIVERY_BUSY');
      expect((await actor('bob', 'operator').read()).json().jobs).toEqual([]);
      expect((await actor('bob', 'operator').submit()).statusCode).toBe(409);
      const canonical = JSON.stringify([selection.id, TARGET, 'v1', 'v2', 'alice', NOW, selection.executorId, STARTED_AT]);
      const [file] = readdirSync(requests);
      expect(JSON.parse(readFileSync(join(requests, file!), 'utf8'))).toEqual({ ...selection, actor: 'alice',
        submittedAt: NOW, signature: createHmac('sha256', key).update(canonical).digest('hex'),
      });
    } finally { await app.close(); }
  });

  it('兼容无主机名和运行代际的旧库存与历史，但拒绝未绑定的提交', async () => {
    const { app, actor, inventory, key, selection, requests } = await setup();
    try {
      const alice = actor('alice', 'operator');
      inventory(selection.executorId, NOW, null, null);
      const legacy = await alice.read();
      expect(legacy.json()).toMatchObject({ state: 'available', executorId: selection.executorId });
      expect(legacy.json()).not.toHaveProperty('hostName');
      expect(legacy.json().targets[0]).not.toHaveProperty('startedAt');
      const spoofedHost = { ...selection, hostName: 'untrusted.example.test' };
      expect((await alice.submit(spoofedHost)).statusCode).toBe(400);
      const { expectedStartedAt, ...legacySelection } = selection;
      expect((await alice.submit(legacySelection)).statusCode).toBe(400);
      expect((await alice.submit({ ...legacySelection, expectedStartedAt })).statusCode).toBe(409);
      expect(readdirSync(requests)).toEqual([]);
      const canonical = JSON.stringify([selection.id, TARGET, 'v1', 'v2', 'alice', NOW, selection.executorId]);
      writeFileSync(join(requests, `${selection.id}.json`), JSON.stringify({ ...legacySelection, actor: 'alice',
        submittedAt: NOW, signature: createHmac('sha256', key).update(canonical).digest('hex') }));
      expect((await alice.read()).json().jobs).toEqual([expect.objectContaining({ id: selection.id, state: 'queued' })]);
    } finally { await app.close(); }
  });

  it('校验库存中的运行代际并将其绑定到新请求及重试', async () => {
    const { app, actor, inventory, selection, requests } = await setup();
    try {
      const alice = actor('alice', 'operator');
      const changed = '2023-11-14T22:12:30Z';
      expect((await alice.read()).json().targets[0]).toMatchObject({ startedAt: STARTED_AT });
      expect((await alice.submit({ ...selection, expectedStartedAt: 'not-a-date' })).statusCode).toBe(400);
      inventory(selection.executorId, NOW, HOST, changed);
      expect((await alice.submit()).statusCode).toBe(409);
      expect(readdirSync(requests)).toEqual([]);
      inventory();
      expect((await alice.submit()).statusCode).toBe(202);
      expect((await alice.submit()).statusCode).toBe(202);
      expect((await alice.submit({ ...selection, expectedStartedAt: changed })).json().code).toBe('AGENT_REQUEST_CONFLICT');
    } finally { await app.close(); }
  });

  it('过期库存、旧执行器确认、非登记容器和任意路径都不入队', async () => {
    const { app, actor, inventory, selection, requests } = await setup();
    try {
      const alice = actor('alice', 'operator');
      const extra = { ...selection, path: '/untrusted' };
      expect((await alice.submit(extra)).statusCode).toBe(400);
      expect((await alice.submit({ ...selection, containerId: 'b'.repeat(64) })).statusCode).toBe(409);
      expect((await alice.submit({ ...selection, expectedVersion: 'old' })).statusCode).toBe(409);
      inventory(randomUUID());
      expect((await alice.submit()).statusCode).toBe(409);
      inventory(selection.executorId, NOW - 60_000);
      expect((await alice.submit()).statusCode).toBe(503);
      expect(readdirSync(requests)).toEqual([]);
    } finally { await app.close(); }
  });
});
