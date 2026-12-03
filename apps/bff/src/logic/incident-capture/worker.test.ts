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
import { logSourceInputSchema, LogSourceStore } from '../../logs/sources.js';
import { IncidentStore } from '../log-rules/incident-store.js';
import { LogRuleStore } from '../log-rules/rule-store.js';
import { ruleSource } from '../log-rules/source.js';
import { IncidentCaptureStore } from './store.js';
import { IncidentCaptureWorker } from './worker.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const NOW = Date.UTC(2026, 11, 1, 12);
const END = NOW - MINUTE;
const OWNER = 'test-worker';
const ES_URL = 'http://es.example.test:9200';
const finishers: Array<() => void> = [];

afterEach(() => {
  for (const finish of finishers.splice(0)) finish();
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'horizon-incident-capture-'));
  const path = join(dir, 'rules.sqlite');
  const rules = new LogRuleStore(path);
  finishers.push(() => { rules.close(); rmSync(dir, { recursive: true, force: true }); });
  const captures = new IncidentCaptureStore(rules.db, { retentionDays: 1 });
  const incidents = new IncidentStore(rules);
  const sources = new LogSourceStore({ filePath: join(dir, 'sources.json'), allowedBaseUrls: new Set([ES_URL]) });
  const source = logSourceInputSchema.parse({ name: 'test source', url: ES_URL, index: 'app-logs-*' });
  const { id: sourceId } = sources.create(source, 'test');
  const draft = rules.createRule('test', {
    name: 'Errors', description: '', sourceId, query: 'level:ERROR', environment: 'test', groupBy: ['service', 'instance'],
    window: { sizeMinutes: 5, everyMinutes: 1, latenessMinutes: 1 },
    condition: { metric: 'ratio', op: 'gte', value: 0.3, consecutive: 1, minSample: 1, denominatorQuery: 'kind:request' },
    recovery: null, noData: 'unknown', severity: 'P3', notification: null,
  }, END);
  const { id } = draft.summary;
  rules.publish({ actor: 'test', id, expectedDraftHash: draft.draftHash, sourceRef: ruleSource(sources, sourceId).ref, note: '' }, END);
  const [rule] = rules.activeRules();
  rules.acquireLease(OWNER, NOW, MINUTE);
  expect(incidents.applyWindow({ rule, owner: OWNER, expected: null, evalEndMs: END, notify: true,
    evaluation: { dataQuality: 'complete', warnings: [], tookMs: 1, groups: [{ labels: { service: 'gateway' }, count: 2, population: 4 }] },
  }, NOW)).toBe(true);
  const [incident] = incidents.listIncidents({}).incidents;
  return { path, rules, captures, incidents, incident, source, sources, sourceId, id };
}

function result(atMs: number) {
  return Response.json({ took: 3, timed_out: false, hits: { total: { value: 12, relation: 'gte' }, hits: [
    { _index: 'app-logs-2026', _id: 'upstream-id', sort: [String(atMs)], _source: { message: '不得留存的正文' } },
  ] } });
}

describe('故障前后留证', () => {
  it('以半开窗口、原版本查询和精确分组取样，且不留存 ES 原始正文和标识', async () => {
    const { rules, captures, incident, sources } = setup();
    const reportError = vi.fn();
    const fetch = vi.fn(async () => result(END - 1));
    const prefetch = new IncidentCaptureWorker({ store: captures, rules, sources, now: () => NOW, reportError, es: { fetch } });
    await prefetch.runOnce();
    const read = captures.read(incident.id, NOW);
    expect(read?.trigger).toEqual({ evalEndMs: END, value: 0.5, sampleCount: 2 });
    expect(read?.windows).toMatchObject([
      { phase: 'pre', startMs: END - 5 * MINUTE, endMs: END, capturedAtMs: NOW,
        readout: { status: 'saved', matches: 12, relation: 'gte', samples: [{ fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/), atMs: END - 1 }] } },
      { phase: 'post', startMs: END, endMs: END + 10 * MINUTE, dueAtMs: END + 11 * MINUTE, readout: null },
    ]);
    expect(read?.profiling).toEqual({ status: 'not_started', reason: 'no_oap_target_binding' });
    const snapshot = JSON.stringify(read);
    expect(snapshot).not.toContain('不得留存');
    expect(snapshot).not.toContain('upstream-id');
    expect(snapshot).not.toContain('app-logs-2026');
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ body: expect.stringContaining('"_source":false') }));
    expect(fetch).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ body: expect.stringContaining('"lt":'+END) }));
    expect(fetch).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ body: expect.stringContaining('"exists":{"field":"instance"}') }));
    expect(fetch).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ body: expect.stringContaining('"term":{"service":"gateway"}') }));
    expect(fetch).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ body: expect.stringContaining('"match":{"level":"ERROR"}') }));
    expect(fetch).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ body: expect.stringContaining('"match":{"kind":"request"}') }));
    expect(reportError).not.toHaveBeenCalled();
  });

  it('到期后不可读取，过期领取的写入也不能覆盖新领取者', () => {
    const { captures, rules, incident } = setup();
    captures.scan(NOW);
    const stale = captures.claim(NOW)!;
    expect(captures.claim(NOW)).toBeNull();
    const replacement = captures.claim(NOW + MINUTE)!;
    captures.finish(replacement, { status: 'skipped', reason: 'source_changed' }, NOW + MINUTE);
    captures.finish(stale, { status: 'unavailable', reason: 'log_read_failed' }, NOW + MINUTE);
    expect(captures.read(incident.id, NOW + MINUTE)?.windows[0].readout).toEqual({ status: 'skipped', reason: 'source_changed' });
    expect(captures.read(incident.id, NOW + DAY)).toBeNull();
    captures.scan(NOW + DAY);
    expect(rules.db.prepare('SELECT COUNT(*) AS n FROM log_capture_stage').get()?.n).toBe(0);
  });

  it('快照读取后即使另一连接停用并重新启用同一版本，也不保存旧证据', () => {
    const { path, rules, captures, incident, id } = setup();
    captures.scan(NOW);
    const job = captures.claim(NOW)!;
    expect(job.generation).toBe(rules.activeGeneration(id, job.ruleVersion));
    const writer = new LogRuleStore(path);
    try {
      writer.setEnabled('reviewer', id, false, '暂停', NOW + 1);
      writer.setEnabled('reviewer', id, true, '恢复', NOW + 2);
      expect(rules.activeGeneration(id, job.ruleVersion)).not.toBe(job.generation);
      captures.finish(job, { status: 'saved', relation: 'eq', matches: 1, samples: [] }, NOW + 3);
      expect(captures.read(incident.id, NOW + 3)?.windows[0].readout).toEqual({ status: 'skipped', reason: 'rule_inactive' });
    } finally {
      writer.close();
    }
  });

  it('关闭新留证后仍删除到期数据，不查询 ES 或推进调度游标', async () => {
    const { rules, captures, incident, sources } = setup();
    captures.scan(NOW);
    const cursor = () => rules.db.prepare('SELECT transitionId FROM log_capture_cursor').get()?.transitionId;
    const previous = cursor();
    const fetch = vi.fn();
    const worker = new IncidentCaptureWorker({ store: captures, rules, sources, isCaptureEnabled: false,
      now: () => NOW + DAY, reportError: vi.fn(), es: { fetch } });
    expect(captures.read(incident.id, NOW)).not.toBeNull();
    await worker.runOnce();
    expect(fetch).not.toHaveBeenCalled();
    expect(cursor()).toBe(previous);
    expect(rules.db.prepare('SELECT COUNT(*) AS n FROM log_capture').get()?.n).toBe(0);
    expect(rules.db.prepare('SELECT COUNT(*) AS n FROM log_capture_stage').get()?.n).toBe(0);
  });

  it('重新启动后不补采关闭期间触发的事件，已排队窗口与新事件仍可读取', async () => {
    const { rules, captures, incidents, incident, sources, path } = setup();
    const fetch = vi.fn(async () => result(END - 1));
    captures.scan(NOW);
    const [rule] = rules.activeRules();
    const fire = (name: string, step: number) => {
      const now = NOW + step * MINUTE;
      rules.acquireLease(OWNER, now, MINUTE);
      expect(incidents.applyWindow({ rule, owner: OWNER, expected: rules.readCheckpoint(rule.id),
        evalEndMs: now - MINUTE, notify: false,
        evaluation: { dataQuality: 'complete', warnings: [], tookMs: 1,
          groups: [{ labels: { service: name }, count: 2, population: 4 }] },
      }, now)).toBe(true);
      return incidents.listIncidents({}).incidents.find(({ groupLabels }) => groupLabels.service === name)!.id;
    };
    const beforePause = fire('before-pause', 1);
    expect(captures.read(beforePause, NOW + MINUTE)).toBeNull();
    let now = NOW + MINUTE;
    const disabled = new IncidentCaptureWorker({ store: captures, rules, sources, isCaptureEnabled: false,
      now: () => now, reportError: vi.fn(), es: { fetch } });
    await disabled.runOnce();
    const whileDisabled = fire('disabled', 2);
    now += MINUTE;
    await disabled.runOnce();
    expect(fetch).not.toHaveBeenCalled();
    const writer = new LogRuleStore(path);
    finishers.unshift(() => writer.close());
    const resumedStore = new IncidentCaptureStore(writer.db, { retentionDays: 1 });
    const resumed = new IncidentCaptureWorker({ store: resumedStore, rules: writer, sources,
      now: () => now, reportError: vi.fn(), es: { fetch } });
    await resumed.runOnce();
    expect(resumedStore.read(incident.id, now)?.windows[0].readout?.status).toBe('saved');
    expect(resumedStore.read(beforePause, now)?.windows[0].readout?.status).toBe('saved');
    expect(resumedStore.read(whileDisabled, now)).toBeNull();
    const afterResume = fire('resumed', 3);
    now += MINUTE;
    await resumed.runOnce();
    expect(resumedStore.read(afterResume, now)?.windows[0].readout?.status).toBe('saved');
    expect(resumedStore.read(whileDisabled, now)).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('ES 查询期间若数据源代际变化，丢弃收到的证据', async () => {
    const { rules, captures, incident, source, sources, sourceId } = setup();
    const fetch = vi.fn(async () => {
      sources.update(sourceId, { ...source, index: 'other-logs-*' }, 'test');
      return result(END - 1);
    });
    const worker = new IncidentCaptureWorker({ store: captures, rules, sources, now: () => NOW, reportError: vi.fn(), es: { fetch } });
    await worker.runOnce();
    expect(captures.read(incident.id, NOW)?.windows[0].readout).toEqual({ status: 'skipped', reason: 'source_changed' });
  });

  it('ES 分片失败时报告不可用而不是零命中，后置窗口仍可补录', async () => {
    const { rules, captures, incident, sources } = setup();
    let now = NOW;
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ took: 3, _shards: { failed: 1 }, hits: { total: 0, hits: [] } }))
      .mockImplementation(async () => result(END + MINUTE));
    const reportError = vi.fn();
    const worker = new IncidentCaptureWorker({ store: captures, rules, sources, now: () => now, reportError, es: { fetch } });
    await worker.runOnce();
    expect(captures.read(incident.id, now)?.windows[0].readout).toEqual({ status: 'unavailable', reason: 'log_read_failed' });
    now = END + 11 * MINUTE;
    await worker.runOnce();
    expect(captures.read(incident.id, now)?.windows[1].readout).toMatchObject({ status: 'saved', samples: [{ atMs: END + MINUTE }] });
    expect(reportError).toHaveBeenCalledOnce();
  });
});
