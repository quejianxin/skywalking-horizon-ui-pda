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

import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FetchLike, LogRuleSpec } from '@skywalking-horizon-ui/api-client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { logSourceInputSchema, LogSourceStore } from '../../logs/sources.js';
import { runBacktest } from './backtest.js';
import { evaluationCursor } from './cursor.js';
import { LogRuleEngine } from './engine.js';
import { RULE_LIMITS } from './model.js';
import { NotificationOutbox } from './outbox.js';
import { LogRuleConflictError, LogRuleStore } from './rule-store.js';
import { ruleSource } from './source.js';

const MINUTE = 60_000;
const NOW = Date.UTC(2026, 11, 2, 12);
const ES_URL = 'https://es.example.test';
const CHANNEL = { id: 'on-call', url: 'https://notifications.example.test/events', secret: 'fixture-signature' };
const finishers: (() => void)[] = [];
afterEach(() => {
  for (const finish of finishers.splice(0).reverse()) finish();
  vi.unstubAllGlobals();
});

function windowResult(count: number, population = 8) {
  return Response.json({ took: 1, hits: { total: { value: population, relation: 'eq' }, hits: [] },
    aggregations: { matching: { doc_count: count } } });
}

function setup(patch: Partial<LogRuleSpec> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'horizon-rule-engine-'));
  finishers.push(() => rmSync(dir, { force: true, recursive: true }));
  const path = join(dir, 'rules.sqlite');
  const connect = () => {
    const store = new LogRuleStore(path);
    finishers.push(() => store.close());
    return store;
  };
  const rules = connect();
  const sources = new LogSourceStore({ filePath: join(dir, 'sources.json'), allowedBaseUrls: new Set([ES_URL]) });
  const sourceInput = logSourceInputSchema.parse({ name: 'test source', url: ES_URL, index: 'app-logs-*' });
  const { id: sourceId } = sources.create(sourceInput, 'operator');
  const spec: LogRuleSpec = {
    name: 'Errors', description: '', sourceId, query: 'level:ERROR', environment: 'test', groupBy: [],
    window: { sizeMinutes: 5, everyMinutes: 1, latenessMinutes: 1 },
    condition: { metric: 'count', op: 'gte', value: 2, consecutive: 2, minSample: 1, denominatorQuery: '' },
    recovery: { op: 'lt', value: 1, consecutive: 2 }, noData: 'unknown', severity: 'P3',
    notification: { channelId: CHANNEL.id, repeatMinutes: 1 }, ...patch,
  };
  const { summary: { id }, draftHash } = rules.createRule('editor', spec, NOW);
  const sourceRef = ruleSource(sources, sourceId).ref;
  const publish = { actor: 'publisher', id, expectedDraftHash: draftHash, sourceRef, note: '' };
  rules.publish(publish, NOW);
  const fetch = vi.fn<FetchLike>();
  let now = NOW;
  const makeEngine = (store = rules, esFetch = fetch) => new LogRuleEngine({ rules: store, sources, channels: [CHANNEL],
    now: () => now, reportError: vi.fn(), es: { fetch: esFetch } });
  const engine = makeEngine();
  const evaluate = (response: Response, elapsedMs = MINUTE) => {
    now += elapsedMs;
    fetch.mockResolvedValueOnce(response);
    return engine.evaluateTick();
  };
  return { rules, sources, sourceInput, spec, id, publish, connect, fetch, makeEngine, engine, evaluate, time: () => now };
}

describe('日志规则版本', () => {
  it('第二个连接不能用过期草稿哈希覆盖编辑或发布', () => {
    const { rules, id, spec, publish, connect } = setup();
    const other = connect();
    const draft = rules.updateDraft('editor', id, { ...spec, query: 'level:WARN' }, publish.expectedDraftHash, NOW + 1);
    expect(() => other.updateDraft('another-editor', id, { ...spec, query: 'level:INFO' }, publish.expectedDraftHash, NOW + 2))
      .toThrow(LogRuleConflictError);
    expect(() => other.publish(publish, NOW + 2)).toThrow(LogRuleConflictError);
    expect(other.getRule(id)).toEqual(draft);
    expect(draft.active?.query).toBe(spec.query);
    expect(other.listVersions(id)).toHaveLength(1);
    expect(other.listAudit({ action: 'rule.draft.update' })).toHaveLength(1);
  });

  it('源修订变更可重新发布同一内容，旧事件的历史版本仍有界可读', () => {
    const { rules, sources, sourceInput, spec, id, publish } = setup();
    const maxRecent = 100;
    sources.update(spec.sourceId, { ...sourceInput, index: 'new-logs-*' }, 'operator');
    const changed = ruleSource(sources, spec.sourceId).ref;
    expect(changed).not.toBe(publish.sourceRef);
    expect(rules.publish({ ...publish, sourceRef: changed }, NOW + 1).summary.activeVersion).toBe(2);
    const last = maxRecent + 2;
    let hash = publish.expectedDraftHash;
    for (let version = 3; version <= last; version++) {
      const draft = rules.updateDraft('editor', id, { ...spec, description: `版本 ${version}` }, hash, NOW + version);
      hash = draft.draftHash;
      rules.publish({ ...publish, expectedDraftHash: hash, sourceRef: changed }, NOW + version);
    }
    expect(rules.listVersions(id)).toHaveLength(maxRecent);
    expect(rules.listVersions(id, 1)).toMatchObject([{ version: last }, ...rules.listVersions(id).slice(1), { version: 1, spec }]);
    expect(rules.listVersions(id, last + 1)).toHaveLength(maxRecent);
  });
});

describe('评估、事件和通知', () => {
  it('连续命中、评估未知、静默和恢复不会重复发送首次告警', async () => {
    const { engine, evaluate, time } = setup();
    const webhook = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', webhook);
    const observe = () => engine.incidents.listIncidents({ status: 'all' }).incidents[0];
    await evaluate(windowResult(3));
    expect(observe().status).toBe('PENDING');
    await evaluate(Response.json({ error: 'unavailable' }, { status: 503 }));
    expect(observe()).toMatchObject({ status: 'PENDING', dataQuality: 'unknown' });
    await evaluate(windowResult(3));
    expect(observe().status).toBe('PENDING');
    await evaluate(windowResult(3));
    await engine.dispatchTick();
    expect(observe().status).toBe('FIRING');
    const body = String(webhook.mock.calls[0][1]?.body);
    const headers = new Headers(webhook.mock.calls[0][1]?.headers);
    expect(headers.get('x-horizon-idempotency-key')).toMatch(/:firing:/);
    expect(headers.get('x-horizon-signature')).toBe(`sha256=${createHmac('sha256', CHANNEL.secret).update(body).digest('hex')}`);
    engine.incidents.silenceIncident(observe().id, 'operator', time() + 3 * MINUTE, time());
    await evaluate(windowResult(0, 0));
    expect(observe()).toMatchObject({ status: 'FIRING', value: null, dataQuality: 'unknown' });
    await evaluate(windowResult(3));
    await engine.dispatchTick();
    expect(webhook).toHaveBeenCalledOnce();
    await evaluate(windowResult(0));
    expect(observe().status).toBe('RECOVERY_OBSERVATION');
    await evaluate(windowResult(0));
    expect(observe().status).toBe('RECOVERED');
    await engine.dispatchTick();
    expect(webhook).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(webhook.mock.calls[1][1]?.body))).toMatchObject({ event: 'log-rule.recovery' });
    expect(engine.incidents.getIncident(observe().id).transitions.map(({ type }) => type))
      .toEqual(['PENDING', 'FIRING', 'RECOVERY_OBSERVATION', 'RECOVERED']);
  });

  it('另一个连接接管过期租约并按检查点回补，旧 worker 的结果不能提交', async () => {
    const { engine, connect, makeEngine, fetch, id, rules, evaluate } = setup();
    const started = Promise.withResolvers<void>();
    const delayed = Promise.withResolvers<Response>();
    fetch.mockImplementationOnce(() => { started.resolve(); return delayed.promise; });
    const old = engine.evaluateTick();
    await started.promise;
    const other = makeEngine(connect(), vi.fn<FetchLike>().mockImplementation(async () => windowResult(3)));
    try {
      await other.evaluateTick();
      expect(rules.listEvaluations(id, {}).evaluations).toHaveLength(0);
      await evaluate(windowResult(3));
      await other.evaluateTick();
    } finally {
      delayed.resolve(windowResult(7));
      await old;
    }
    expect(rules.listEvaluations(id, {}).evaluations).toMatchObject([{ status: 'PENDING', value: 3 }]);
    expect(rules.readCheckpoint(id)).toBe(NOW + MINUTE);
    const restarted = makeEngine(connect());
    await restarted.evaluateTick();
    expect(rules.listEvaluations(id, {}).evaluations).toHaveLength(1);
  });

  it('历史补跑不发通知，追上当前窗口后重试复用同一个幂等键', async () => {
    const { engine, evaluate, rules, id } = setup();
    const webhook = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', webhook);
    await evaluate(windowResult(3));
    await evaluate(windowResult(3), 3 * MINUTE);
    expect(rules.listEvaluations(id, {}).evaluations[0]).toMatchObject({ evalEndMs: NOW + MINUTE, status: 'FIRING' });
    await evaluate(windowResult(3), 0);
    await engine.dispatchTick();
    expect(webhook).not.toHaveBeenCalled();
    await evaluate(windowResult(3), 0);
    await engine.dispatchTick();
    await engine.dispatchTick();
    expect(webhook).toHaveBeenCalledOnce();
    expect(engine.outbox.counts().pendingNotifications).toBe(1);
    await evaluate(windowResult(3));
    await engine.dispatchTick();
    expect(webhook).toHaveBeenCalledTimes(2);
    const [initial, retry] = webhook.mock.calls.map(([, request]) => new Headers(request?.headers).get('x-horizon-idempotency-key'));
    expect(initial).toMatch(/:firing:/);
    expect(retry).toBe(initial);
    expect(engine.outbox.counts()).toEqual({ pendingNotifications: 0, failedNotifications: 0 });
    expect(engine.incidents.listIncidents({ status: 'all' }).incidents).toHaveLength(1);
  });

  it.each([2000, 2001])('每次只查询一次：%i 个分组按上限判定完整性', async (size) => {
    const { evaluate, fetch, rules, id } = setup({ groupBy: ['service'] });
    const buckets = Array.from({ length: size }, (_, index) => ({
      key: { service: `gateway-${index}` }, doc_count: 5, matching: { doc_count: 3 },
    }));
    await evaluate(Response.json({ hits: { hits: [] }, aggregations: { groups: { buckets, after_key: buckets.at(-1)?.key } } }));
    expect(fetch).toHaveBeenCalledOnce();
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toMatchObject({
      aggs: { groups: { composite: { size: 2001, sources: [{ service: { terms: { field: 'service', missing_bucket: true } } }] } } },
    });
    const [result] = rules.listEvaluations(id, {}).evaluations;
    expect(result.dataQuality).toBe(size > 2000 ? 'partial' : 'complete');
    expect(result.value).toBe(size > 2000 ? null : 3);
  });

  it('开放与当窗分组并集超限时暂缓新分组，缺样本仍中断已有分组的连续命中', async () => {
    const { evaluate, engine, rules, id } = setup({ groupBy: ['service'] });
    const retained = [{ key: { service: 'retained' }, doc_count: 5, matching: { doc_count: 3 } }];
    const newGroups = Array.from({ length: RULE_LIMITS.groupsPerWindow }, (_, index) => ({
      ...retained[0], key: { service: `new-${index}` },
    }));
    const grouped = (buckets: typeof retained) => Response.json({ hits: { hits: [] }, aggregations: { groups: { buckets } } });
    await evaluate(grouped(retained));
    const [pending] = engine.incidents.listIncidents({}).incidents;
    expect(pending.status).toBe('PENDING');
    await evaluate(grouped(newGroups));
    const evaluations = rules.listEvaluations(id, { limit: 4 }).evaluations;
    expect(evaluations).toHaveLength(3);
    expect(evaluations).toEqual(expect.arrayContaining([
      expect.objectContaining({ groupKey: '[]', dataQuality: 'partial', value: null, note: expect.stringContaining('总数超过评估上限') }),
      expect.objectContaining({ groupLabels: { service: 'retained' }, status: 'PENDING', dataQuality: 'unknown' }),
    ]));
    expect(engine.incidents.listIncidents({}).incidents).toMatchObject([{ id: pending.id, status: 'PENDING' }]);
    await evaluate(grouped(retained));
    expect(engine.incidents.getIncident(pending.id).incident.status).toBe('PENDING');
    expect(engine.outbox.counts().pendingNotifications).toBe(0);
    await evaluate(grouped(retained));
    expect(engine.incidents.getIncident(pending.id).incident.status).toBe('FIRING');
  });

  it('完整查询持续换组时仍可恢复已有事件并为新分组释放容量', async () => {
    const { evaluate, engine, spec } = setup({ groupBy: ['service'], notification: null });
    const bucket = (service: string, count: number) => ({ key: { service }, doc_count: 5, matching: { doc_count: count } });
    const grouped = (buckets: ReturnType<typeof bucket>[]) => Response.json({ hits: { hits: [] }, aggregations: { groups: { buckets } } });
    const starting = [bucket('recovering', 3), bucket('missing', 3)];
    for (let hit = 0; hit < spec.condition.consecutive; hit++) await evaluate(grouped(starting));
    const replacing = [bucket('recovering', 0), bucket('new', 3), ...Array.from(
      { length: RULE_LIMITS.groupsPerWindow - starting.length }, (_, index) => bucket(`steady-${index}`, 0),
    )];
    for (let hit = 0; hit < spec.recovery!.consecutive; hit++) await evaluate(grouped(replacing));
    const status = () => Object.fromEntries(engine.incidents.listIncidents({ status: 'all' }).incidents
      .map((incident) => [incident.groupLabels.service, [incident.status, incident.dataQuality]]));
    expect(status()).toEqual({ recovering: ['RECOVERED', 'complete'], missing: ['FIRING', 'unknown'] });
    // 已恢复分组不再占用配额，并集仍包含缺失分组。
    await evaluate(grouped(replacing.slice(1)));
    expect(status()).toMatchObject({ new: ['PENDING', 'complete'] });
  });

  it('可用最大长度的 JSON 转义分组键继续翻页', async () => {
    const fields = Array.from({ length: RULE_LIMITS.groupFields }, (_, index) =>
      `field${index}`.padEnd(RULE_LIMITS.fieldChars, 'x'));
    const { evaluate, rules, id } = setup({ groupBy: fields });
    const buckets = ['\u0001', '\u001f'].map((char) => ({
      key: Object.fromEntries(fields.map((field) => [field, char.repeat(RULE_LIMITS.groupLabelChars)])),
      doc_count: 5, matching: { doc_count: 3 },
    }));
    await evaluate(Response.json({ hits: { hits: [] }, aggregations: { groups: { buckets } } }));
    const first = rules.listEvaluations(id, { limit: 1 });
    const [row] = first.evaluations;
    const decoded = evaluationCursor.parse(first.nextCursor);
    expect(decoded).toEqual([row.evalEndMs, row.groupKey, row.version]);
    expect(row.groupLabels).toEqual(buckets[0].key);
    const second = rules.listEvaluations(id, { limit: 1, cursor: decoded });
    expect(second.evaluations).toMatchObject([{ groupLabels: buckets[1].key }]);
    expect(second.nextCursor).toBeNull();
  });

  it('不能用超出安全整数精度的 ES 分组建立事件', async () => {
    const { evaluate, rules, id, engine } = setup({ groupBy: ['instance'] });
    const bucket = { key: { instance: Number.MAX_SAFE_INTEGER + 1 }, doc_count: 5, matching: { doc_count: 3 } };
    await evaluate(Response.json({ hits: { hits: [] }, aggregations: { groups: { buckets: [bucket] } } }));
    expect(rules.listEvaluations(id, {}).evaluations).toMatchObject([{ dataQuality: 'unknown', value: null }]);
    expect(engine.incidents.listIncidents({ status: 'all' }).incidents).toEqual([]);
  });

  it('停用再启用时，在途 Webhook 失败不能将旧投递恢复为待发', async () => {
    const { engine, evaluate, connect, id, time } = setup();
    const started = Promise.withResolvers<void>();
    const response = Promise.withResolvers<Response>();
    const webhook = vi.fn(() => { started.resolve(); return response.promise; });
    vi.stubGlobal('fetch', webhook);
    await evaluate(windowResult(3));
    await evaluate(windowResult(3));
    const sent = engine.dispatchTick();
    await started.promise;
    try {
      const writer = connect();
      writer.setEnabled('publisher', id, false, '', time());
      writer.setEnabled('publisher', id, true, '', time());
    } finally {
      response.resolve(new Response(null, { status: 503 }));
      await sent;
    }
    const [incident] = engine.incidents.listIncidents({ status: 'all' }).incidents;
    const row = connect().db.prepare('SELECT status, attempts, claimToken FROM log_notification_outbox WHERE incidentId = ?').get(incident.id);
    expect(row).toMatchObject({ status: 'suppressed', attempts: 1, claimToken: null });
    expect(engine.outbox.claim(time() + MINUTE)).toBeUndefined();
    expect(webhook).toHaveBeenCalledOnce();
  });

  it('领取过期后不能提交结果，即使尚未被另一连接接管', async () => {
    const { engine, evaluate, connect, time } = setup();
    await evaluate(windowResult(3));
    await evaluate(windowResult(3));
    const original = engine.outbox.claim(time())!;
    const later = time() + MINUTE;
    const success = { ok: true, retryable: false, status: 204, error: null };
    expect(engine.outbox.complete(original, success, later)).toBe(false);
    const backup = new NotificationOutbox(connect().db);
    const retried = backup.claim(later)!;
    expect(retried).toMatchObject({ id: original.id, idempotencyKey: original.idempotencyKey, attempts: 2 });
    expect(retried.claimToken).not.toBe(original.claimToken);
    expect(backup.complete(retried, success, later)).toBe(true);
    expect(backup.counts().pendingNotifications).toBe(0);
  });

  it('不存在匹配索引或分片失败不是业务空窗，完整空窗才按配置告警', async () => {
    const { engine, evaluate, fetch, rules, id } = setup({ noData: 'alert', notification: null,
      condition: { metric: 'count', op: 'gte', value: 2, consecutive: 1, minSample: 1, denominatorQuery: '' } });
    const empty = (total: number, failed: number) => Response.json({ took: 1, _shards: { total, failed },
      hits: { total: 0, hits: [] }, aggregations: { matching: { doc_count: 0 } } });
    await evaluate(empty(0, 0));
    await evaluate(empty(2, 1));
    expect(rules.listEvaluations(id, {}).evaluations.map(({ dataQuality }) => dataQuality)).toEqual(['unknown', 'unknown']);
    expect(engine.incidents.listIncidents({}).incidents).toEqual([]);
    await evaluate(empty(2, 0));
    expect(engine.incidents.listIncidents({}).incidents).toMatchObject([{ status: 'FIRING', value: null }]);
    expect(new URL(String(fetch.mock.calls[0][0])).searchParams.get('allow_no_indices')).toBe('false');
  });

  it('按组评估近似 P95，样本不足不恢复且通知带原始单位', async () => {
    const { engine, evaluate, fetch, id, rules } = setup({ groupBy: ['service'],
      condition: { metric: 'p95', op: 'gte', value: 1000, consecutive: 1, minSample: 2, denominatorQuery: '',
        aggregation: { field: 'latency_ms', unit: 'ms' } },
      recovery: { op: 'lt', value: 900, consecutive: 1 },
    });
    const payload = (count: number, estimate: number | null) => Response.json({ hits: { hits: [] }, aggregations: { groups: { buckets: [{
      key: { service: 'gateway' }, doc_count: 12, matching: { doc_count: 5, samples: { value: count }, estimate: { values: { '95.0': estimate } } },
    }] } } });
    const webhook = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', webhook);
    await evaluate(payload(7, 1420));
    const [firing] = engine.incidents.listIncidents({}).incidents;
    expect(firing).toMatchObject({ status: 'FIRING', value: 1420, sampleCount: 7 });
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toMatchObject({ aggs: { groups: { aggs: { matching: {
      filter: { match: { level: 'ERROR' } },
      aggs: { samples: { value_count: { field: 'latency_ms' } }, estimate: { percentiles: { field: 'latency_ms', percents: [95] } } },
    } } } } });
    await engine.dispatchTick();
    expect(JSON.parse(String(webhook.mock.calls[0][1]?.body))).toMatchObject({ value: 1420, valueUnit: 'ms', sampleCount: 7 });
    await evaluate(payload(1, 200));
    expect(engine.incidents.getIncident(firing.id).incident).toMatchObject({ status: 'FIRING', dataQuality: 'unknown' });
    await evaluate(payload(0, null));
    expect(engine.incidents.getIncident(firing.id).incident).toMatchObject({ status: 'FIRING', sampleCount: 0 });
    await evaluate(payload(3, 850));
    expect(engine.incidents.getIncident(firing.id).incident).toMatchObject({ status: 'RECOVERED', value: 850 });
    expect(rules.listEvaluations(id, { limit: 1 }).evaluations[0]).toMatchObject({ denominator: null, sampleCount: 3 });
  });

  it('非分组 P95 回测不写生产记录，且记录近似值与实际数值样本量', async () => {
    const { rules, sources, fetch, id } = setup({
      condition: { metric: 'p95', op: 'gt', value: -10, consecutive: 1, minSample: 2, denominatorQuery: '',
        aggregation: { field: 'temperature', unit: 'C' } },
    });
    fetch.mockImplementation(async () => Response.json({ hits: { total: 5, hits: [] }, aggregations: { matching: {
      doc_count: 4, samples: { value: 3 }, estimate: { values: { '95.0': -5 } },
    } } }));
    const result = await runBacktest(sources, rules.activeRules()[0], { fromMs: NOW - 6 * MINUTE, toMs: NOW - MINUTE }, { fetch }, NOW);
    expect(result).toMatchObject({ windows: 1, matchedWindows: 1, samples: [{ value: -5, sampleCount: 3 }] });
    expect(rules.listEvaluations(id, {}).evaluations).toHaveLength(0);
  });

  it('回测返回匹配与通知估算且不写入生产记录', async () => {
    const { sources, rules, fetch, id, engine } = setup();
    const [rule] = rules.activeRules();
    fetch.mockImplementation(async () => windowResult(3));
    const result = await runBacktest(sources, rule, { fromMs: NOW - 8 * MINUTE, toMs: NOW - MINUTE }, { fetch }, NOW);
    expect(result).toMatchObject({ windows: 3, matchedWindows: 3, estimatedIncidents: 1, estimatedNotifications: 2 });
    expect(rules.listEvaluations(id, {}).evaluations).toHaveLength(0);
    expect(engine.incidents.listIncidents({ status: 'all' }).incidents).toHaveLength(0);
    expect(engine.outbox.counts().pendingNotifications).toBe(0);
  });
});
