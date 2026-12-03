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
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IngestDiagnosisClient } from '../../client/ingest-diagnosis.js';
import { readCollectionOverview } from './overview.js';
import { CollectionStore } from './store.js';

const agentId = 'agent-1';
const actor = 'operator';
const client = () => new IngestDiagnosisClient({ baseUrl: 'http://localhost:8080', opsToken: 'test', policyVersion: 'v1' });

afterEach(() => vi.unstubAllGlobals());

describe('采集与接入概览', () => {
  it('统计失败时保留策略和最近事件，并接受末页省略 nextCursor', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: URL) => {
      if (url.pathname === '/evidence/stats') return new Response(null, { status: 503 });
      return Response.json({ items: [{ receivedAt: 100, events: [{
        eventId: '00000000-0000-4000-8000-000000000001', eventType: 'SQL', status: 'COMPLETED',
        occurredAt: 99, traceId: 'private-trace', sqlTemplate: 'private-sql',
      }, {
        eventId: '00000000-0000-4000-8000-000000000002', eventType: '入口', status: 'RUNNING',
        occurredAt: 98, traceId: '',
      }] }], total: 1 });
    }));
    const overview = await readCollectionOverview(client(), 50, new AbortController().signal);
    expect(overview.policyVersion).toBe('v1');
    expect(overview.stats).toEqual({ state: 'unavailable', data: null });
    expect(overview.events).toEqual({ state: 'available', data: { limited: false, items: [{
      eventId: '00000000-0000-4000-8000-000000000001', eventType: 'SQL', status: 'COMPLETED', occurredAt: 99,
    }, {
      eventId: '00000000-0000-4000-8000-000000000002', eventType: '入口', status: 'RUNNING', occurredAt: 98,
    }] } });
  });

  it('缺少配置时区分未知状态且不发起请求', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const overview = await readCollectionOverview(new IngestDiagnosisClient({ policyVersion: 'v2' }), 50, new AbortController().signal);
    expect(overview).toEqual({ policyVersion: 'v2', stats: { state: 'unconfigured', data: null }, events: { state: 'unconfigured', data: null } });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('灰度登记', () => {
  it('拒绝越界、错误版本和过期操作，记录失败回滚与审计', () => {
    const dir = mkdtempSync(join(tmpdir(), 'collection-test-'));
    const store = new CollectionStore(join(dir, 'collection.sqlite'));
    try {
      const created = store.create({ targetVersion: 'v2', targets: [{ agentId, previousStableVersion: 'v1' }] }, actor);
      const report = { action: 'failure' as const, targetVersion: 'v2', expectedRevision: 0 };
      expect(() => store.report(created.id, 'other', report, actor)).toThrowError(expect.objectContaining({ code: 'COLLECTION_NOT_TARGETED' }));
      expect(() => store.report(created.id, agentId, { ...report, targetVersion: 'v3' }, actor)).toThrowError(expect.objectContaining({ code: 'COLLECTION_WRONG_VERSION' }));
      const first = store.report(created.id, agentId, report, actor);
      expect(first.targets[0]).toMatchObject({ observedAppliedVersion: null, failureCount: 1, revision: 1 });
      expect(() => store.report(created.id, agentId, report, actor)).toThrowError(expect.objectContaining({ code: 'COLLECTION_STALE_TARGET' }));
      const rolledBack = store.report(created.id, agentId, { ...report, expectedRevision: 1 }, actor);
      expect(rolledBack).toMatchObject({ status: 'rolled_back', rollbackReason: { agentId, failureCount: 2 }, targets: [{ recordedStableVersion: 'v1', observedAppliedVersion: null }] });
      expect(() => store.report(created.id, agentId, { ...report, expectedRevision: 2 }, actor)).toThrowError(expect.objectContaining({ code: 'COLLECTION_FINALIZED' }));
      expect(store.listAudit().map((entry) => entry.result).sort()).toEqual(['denied', 'denied', 'denied', 'denied', 'success', 'success', 'success']);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('全部目标人工确认后只更新登记版本', () => {
    const dir = mkdtempSync(join(tmpdir(), 'collection-test-'));
    const store = new CollectionStore(join(dir, 'collection.sqlite'));
    try {
      const created = store.create({ targetVersion: 'v2', targets: [{ agentId }, { agentId: 'agent-2' }] }, actor);
      expect(store.list(25).items).toMatchObject([{ id: created.id, status: 'rollout' }]);
      const report = { action: 'confirm' as const, targetVersion: 'v2', expectedRevision: 0 };
      expect(store.report(created.id, agentId, report, actor).status).toBe('rollout');
      const active = store.report(created.id, 'agent-2', report, actor);
      expect(active.status).toBe('active');
      expect(active.targets.every((target) => target.recordedStableVersion === 'v2' && target.observedAppliedVersion === null)).toBe(true);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
