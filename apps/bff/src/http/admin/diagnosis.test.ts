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

import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import type { FetchLike } from '@skywalking-horizon-ui/api-client';
import { configSchema } from '../../config/schema.js';
import type { ConfigSource } from '../../config/loader.js';
import { SessionStore } from '../../user/sessions.js';
import { makeRouteAuthHook } from '../../rbac/route-policy.js';
import { registerDiagnosisRoutes } from './diagnosis.js';

const DETAIL = '/api/diagnosis/traces/t1?source=native&stage=default';
const START = Date.UTC(2026, 10, 30, 10);
const ENTRY = {
  traceId: 't1', segmentId: 'seg', spanId: 0, parentSpanId: -1, refs: [],
  startTime: START, endTime: START + 123, type: 'Entry', endpointName: '/orders', serviceCode: 'orders',
};

async function setup(fetch: FetchLike, tasksEnabled = false) {
  const cfg = configSchema.parse({});
  const config: ConfigSource = { current: cfg, current_: () => cfg, path: '', onChange: () => () => {}, close: async () => {} };
  const sessions = new SessionStore({ ttlMinutes: 60 });
  const app = Fastify();
  await app.register(cookie);
  app.addHook('onRoute', makeRouteAuthHook({ config, sessions }));
  registerDiagnosisRoutes(app, { config, sessions, fetch, tasksEnabled });
  const headers = (role = 'operator') => ({ cookie: `horizon_sid=${sessions.create(role, [role]).sid}` });
  return { app, headers };
}

describe('原生 Trace 诊断', () => {
  it('rejects missing session, missing permission and invalid stage before OAP reads', async () => {
    const fetch = vi.fn<FetchLike>();
    const { app, headers } = await setup(fetch);
    try {
      expect((await app.inject(DETAIL)).statusCode).toBe(401);
      expect((await app.inject({ url: DETAIL, headers: headers('viewer') })).statusCode).toBe(403);
      expect((await app.inject({ url: DETAIL.replace('default', 'cold'), headers: headers() })).statusCode).toBe(400);
      expect(fetch).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it('preserves the selected cold window, uses HOUR lookup and excludes other IDs', async () => {
    const fetch = vi.fn<FetchLike>(async (_url, init) => {
      const { query } = JSON.parse(String(init?.body));
      return Response.json({ data: query.includes('getTimeInfo') ? { getTimeInfo: { timezone: '+0000' } }
        : { trace: { spans: [ENTRY, { ...ENTRY, traceId: 't2', segmentId: 'other' }] } } });
    });
    const { app, headers } = await setup(fetch, true);
    const url = `${DETAIL.replace('default', 'cold')}&startMs=${START}&endMs=${START + 200}&step=SECOND`;
    try {
      const res = await app.inject({ url, headers: headers() });
      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.json()).toMatchObject({ traceId: 't1', traceMissing: false, tasksEnabled: true,
        lookupStep: 'HOUR', context: { stage: 'cold', window: { startMs: START, endMs: START + 200, step: 'SECOND' } } });
      expect(res.json().operations).toHaveLength(1);
      expect(JSON.parse(String(fetch.mock.lastCall?.[1]?.body)).variables).toEqual({ traceId: 't1',
        duration: { start: '2026-11-30 10', end: '2026-11-30 10', step: 'HOUR', coldStage: true } });
      const later = await app.inject({ url: url.replace(String(START), String(START + 150)), headers: headers() });
      expect(later.json()).toMatchObject({ traceMissing: true, operations: [] });
    } finally { await app.close(); }
  });

  it('reports an invalid or unreachable OAP response without upstream details', async () => {
    for (const fetch of [async () => Response.json({ data: { unexpected: true } }), async () => new Response('server-private-detail', { status: 401 })]) {
      const { app, headers } = await setup(fetch);
      try {
        const res = await app.inject({ url: DETAIL, headers: headers() });
        expect(res.statusCode).toBe(502);
        expect(res.json().code).toBe('DIAGNOSIS_TRACE_UNREACHABLE');
        expect(res.body).not.toContain('server-private-detail');
      } finally { await app.close(); }
    }
  });
});
