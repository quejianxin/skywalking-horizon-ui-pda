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
import type { NativeSpan } from '@skywalking-horizon-ui/api-client';
import { describe, expect, it } from 'vitest';
import { MAX_ANALYZED_SPANS } from './native-evidence.js';
import { analyzeNativeTrace, type NativeRulesReport } from './native-rules.js';

const TRACE_ID = 'synthetic-trace';
const START_MS = 1_000;
const DB_TAG = 'db.statement';

function span(spanId: number, fields: Partial<NativeSpan> = {}): NativeSpan {
  return {
    traceId: TRACE_ID, segmentId: 'seg-1', spanId, parentSpanId: 0, refs: [],
    serviceCode: 'order-service', serviceInstanceName: 'instance-a',
    startTime: START_MS, endTime: 1_600, endpointName: 'GET /orders',
    type: 'Local', peer: '', component: '', isError: false, layer: 'Unknown',
    tags: [], logs: [], attachedEvents: [], ...fields,
  };
}

function tags(values: Record<string, string>): NativeSpan['tags'] {
  return Object.entries(values).map(([key, value]) => ({ key, value }));
}

function ruleIds(report: NativeRulesReport): string[] {
  return report.ruleReport.findings.map(({ ruleId }) => ruleId);
}

function sqlSpan(spanId: number, sql: string, durationMs: number): NativeSpan {
  return span(spanId, { layer: 'Database', type: 'Exit', component: 'JDBC', peer: 'private-peer', endpointName: sql,
    endTime: START_MS + durationMs, tags: tags({ [DB_TAG]: sql, 'db.bind': 'private-bind' }) });
}

describe('analyzeNativeTrace', () => {
  it('保持空 Trace 的完整报告结构，不填造任何证据', () => {
    const report = analyzeNativeTrace(TRACE_ID, []);
    const status = { traceId: TRACE_ID, traceMissing: true };
    expect(report).toMatchObject({
      ...status, version: expect.any(String), operations: [],
      summary: { ...status, note: expect.any(String), entryCount: 0, databaseCount: 0, inferredCount: 0 },
      ruleReport: { traceId: TRACE_ID, modelAvailable: false, findings: [] },
      sql: { ...status, aggregates: [] }, locks: { ...status, waits: [] },
      async: { ...status, phases: [] }, threads: { ...status, threads: [] },
    });
  });

  it('只选真实 Entry，按段和 Span ID 去重并隐藏不安全端点片段', () => {
    const entry = span(0, {
      type: 'Entry', parentSpanId: -1, endpointName: 'GET /privateroot/123/lowentropy?key=private-query#private-fragment',
      isError: true, tags: tags({ 'authorization': 'private-auth' }),
      logs: [{ time: START_MS, data: tags({ message: 'private-log' }) }],
    });
    const report = analyzeNativeTrace(TRACE_ID, Object.freeze([
      entry, entry, span(1, { type: 'Exit' }), span(2, { parentSpanId: -1 }),
      span(0, { segmentId: 'seg-2', type: 'Entry', endpointName: '/warehouse/{inventoryId}', endTime: 1_200 }),
      span(3, { type: 'Entry', traceId: 'unrelated-trace' }),
      span(4, { type: 'Entry', endTime: Number.NaN }),
      span(5, { type: 'Entry', endpointName: 'SELECT a.private_column FROM t' }),
    ]));
    expect(report.summary).toMatchObject({ traceMissing: false, entryCount: 3, inferredCount: 0 });
    expect(report.operations).toEqual([
      { service: 'order-service', endpoint: expect.stringMatching(/^GET \/:redacted\/:redacted\/:redacted \[[a-f\d]{32}\]$/),
        spanRef: 'seg-1#0', durationMs: 600, isError: true },
      { service: 'order-service', endpoint: expect.stringMatching(/^\/:redacted\/:param \[[a-f\d]{32}\]$/),
        spanRef: 'seg-2#0', durationMs: 200, isError: false },
      { service: 'order-service', endpoint: expect.stringMatching(/^Withheld \[[a-f\d]{32}\]$/),
        spanRef: 'seg-1#5', durationMs: 600, isError: false },
    ]);
    expect(JSON.stringify(report)).not.toMatch(/privateroot|lowentropy|warehouse|inventoryId|private-|private_column|unrelated-trace/);
  });

  it('正反顺序的冲突记录均不生成 Entry 或诊断发现', () => {
    const entry = span(0, { type: 'Entry' });
    const conflicting = span(0, { type: 'Exit', peer: 'synthetic-remote' });
    const invalid = span(0, { endTime: Number.NaN });
    for (const input of [[entry, conflicting], [conflicting, entry], [entry, invalid], [invalid, entry]]) {
      const report = analyzeNativeTrace(TRACE_ID, input);
      expect(report.operations).toEqual([]);
      expect(report.ruleReport.findings).toEqual([]);
      expect(report.summary.note).toContain('conflicting evidence');
    }
  });

  it('聚合确切重复语句与耗时，仅呈现安全分类及报告内摘要', () => {
    const query = 'SELECT "highly_sensitive", $$dangerous-literal$$ FROM "private_table" WHERE secret = 7';
    const other = 'SELECT 8';
    const unknown = '/* private-comment */ SELECT 8';
    const inputs = [
      ...Array.from({ length: 10 }, (_, i) => sqlSpan(i, query, i * 100)),
      sqlSpan(10, other, 55), sqlSpan(11, unknown, 50),
      span(12, { layer: 'Database', endpointName: 'Connection/close' }),
      span(13, { tags: tags({ [DB_TAG]: 'SELECT unrelated' }) }),
      span(14, { layer: 'Database', tags: tags({ [DB_TAG]: 'SELECT nonSql', 'db.type': 'document' }) }),
    ];
    const report = analyzeNativeTrace(TRACE_ID, inputs);
    expect(report.summary.databaseCount).toBe(14);
    expect(report.sql.aggregates).toHaveLength(3);
    const [repeat, single, fallback] = report.sql.aggregates;
    expect(repeat).toMatchObject({ template: /^SELECT \[[a-f\d]{64}\]$/, count: 10, totalMs: 4_500, minMs: 0, maxMs: 900 });
    expect(repeat.samples.map((sample) => sample.statement)).toEqual(['SELECT', 'SELECT', 'SELECT']);
    expect(single).toMatchObject({ template: /^SELECT \[[a-f\d]{64}\]$/, count: 1, totalMs: 55 });
    expect(fallback).toMatchObject({ template: /^SQL \(withheld\) \[[a-f\d]{64}\]$/, count: 1 });
    expect(ruleIds(report)).toEqual([...Array(5).fill('R-DB-SLOW'), 'R-SQL-REPEAT']);
    expect(report.ruleReport.findings.at(-1)?.evidence).toEqual(['seg-1#0', 'seg-1#1', 'seg-1#2']);
    const serialized = JSON.stringify(report);
    expect(serialized).not.toMatch(/highly_sensitive|dangerous-literal|private_|private-|SELECT 8|Connection\/close/);
    expect(serialized).not.toContain(createHash('sha256').update(other).digest('hex'));
    expect(analyzeNativeTrace(TRACE_ID, inputs).sql.aggregates[1]?.template).not.toBe(single.template);
  });

  it('把有采集证据的连接池获取和远程 Exit 分开，不把 close 或数据库连接误报为远程慢调用', () => {
    const report = analyzeNativeTrace(TRACE_ID, [
      span(0, { type: 'Entry', parentSpanId: -1, endTime: 2_000 }),
      span(1, { component: 'HikariCP', endpointName: 'connection.waitFor', layer: 'Database', endTime: 1_100 }),
      span(2, { component: 'HikariCP', endpointName: 'connection.close', type: 'Exit', peer: 'synthetic-pool' }),
      span(3, { type: 'Exit', peer: 'synthetic-remote', layer: 'Http' }),
      span(4, { type: 'Exit', layer: 'RPCFramework' }),
      span(5, { type: 'Exit', component: 'postgresql', peer: 'synthetic-db' }),
      span(6, { type: 'Local', peer: 'synthetic-remote' }),
    ]);
    expect(report.summary.databaseCount).toBe(1);
    expect(report.ruleReport.findings.map(({ ruleId, evidence }) => [ruleId, evidence])).toEqual([
      ['R-POOL-WAIT', ['seg-1#1']], ['R-RPC-SLOW', ['seg-1#3']],
    ]);
    expect(JSON.stringify(report)).not.toMatch(/synthetic-(?:pool|remote|db)/);
  });

  it('锁等待只要求已记录的时长和数据库会话，不回退到 Span 耗时', () => {
    const rawSession = '10';
    const lock = { 'db.lock.type': 'private-lock-type', 'db.session.id': rawSession };
    const report = analyzeNativeTrace(TRACE_ID, [
      span(0, { layer: 'Database', tags: tags({ ...lock, 'db.lock.wait.ms': '500' }) }),
      span(1, { layer: 'Database', tags: tags({ ...lock, 'db.lock.wait.ms': '0' }) }),
      span(2, { layer: 'Database', tags: tags({ ...lock, 'db.lock.wait.ms': '1e3' }) }),
      span(3, { layer: 'Database', tags: tags({ 'db.wait.event': 'lock row', 'db.lock.wait.ms': '550' }) }),
      span(4, { layer: 'Database', tags: tags({ ...lock, 'db.lock.wait.ms': '-1' }) }),
      span(5, { tags: tags({ ...lock, 'db.lock.wait.ms': '500' }) }),
      span(6, { layer: 'Database', tags: tags({ ...lock, 'db.session': '2', 'db.lock.wait.ms': '500' }) }),
      span(7, { layer: 'Database', tags: tags({ ...lock, 'db.lock.wait.ms': '601' }) }),
    ]);
    expect(report.locks.waits.map(({ verified, waitMs }) => [verified, waitMs])).toEqual([
      [true, 500], [true, 0], [false, 0], [false, 550], [false, 0], [false, 500], [false, 0],
    ]);
    expect(report.locks.waits[0]?.sessionId).toMatch(/^session-[a-f\d]{64}$/);
    expect(report.locks.waits[0]?.sessionId).toBe(report.locks.waits[1]?.sessionId);
    expect(report.locks.waits[0]?.sessionId).not.toContain(createHash('sha256').update(rawSession).digest('hex'));
    expect(JSON.stringify(report)).not.toContain('private-lock-type');
    expect(report.ruleReport.findings.map(({ ruleId, evidence }) => [ruleId, evidence])).toEqual([
      ['R-LOCK-WAIT', ['seg-1#0']],
    ]);
  });

  it('异步拆分需要有序入队与出队，缺项、倒序与超出结束时间不判慢', () => {
    const report = analyzeNativeTrace(TRACE_ID, [
      span(0, { component: 'executor', tags: tags({ 'queue.submit.time': '900', 'queue.enqueue.time': '1000', 'queue.dequeue.time': '1300' }) }),
      span(1, { component: 'executor', tags: tags({ 'queue.enqueue.time': '1000' }) }),
      span(2, { tags: tags({ 'queue.enqueue.time': '1400', 'queue.dequeue.time': '1300' }) }),
      span(3, { tags: tags({ 'queue.enqueue.time': '1400', 'queue.dequeue.time': '1700' }) }),
      span(4, { component: 'ordinary', tags: tags({ async: 'false', 'thread.pool.name': 'private-pool' }) }),
      span(5, { startTime: 1_200, tags: tags({ 'queue.enqueue.time': '1100', 'queue.dequeue.time': '1200' }) }),
      span(6, { startTime: 100_000_000, endTime: 100_000_100,
        tags: tags({ 'queue.enqueue.time': '100000', 'queue.dequeue.time': '100000000' }) }),
      span(7, { tags: tags({ 'queue.enqueue.time': '1000', 'queue.dequeue.time': '1000' }) }),
    ]);
    expect(report.async.phases.map(({ verified, enqueueMs, queueWaitMs, executeMs }) => [verified, enqueueMs, queueWaitMs, executeMs]))
      .toEqual([[true, 100, 300, 300], [false, 0, 0, 0], [false, 0, 0, 0], [false, 0, 0, 0],
        [true, 0, 100, 400], [false, 0, 0, 0], [true, 0, 0, 600]]);
    expect(ruleIds(report)).toEqual(['R-ASYNC-QUEUE', 'R-ASYNC-QUEUE']);
    expect(JSON.stringify(report)).not.toContain('private-pool');
  });

  it('按服务、实例及明确的线程 ID 分组，不转发线程名或以同名猜测归属', () => {
    const thread = tags({ 'thread.id': '42', 'thread.name': 'private-thread-name' });
    const { threads } = analyzeNativeTrace(TRACE_ID, [
      span(0, { tags: thread }), span(1, { tags: thread, endTime: 1_050 }),
      span(2, { tags: thread, serviceInstanceName: 'instance-b' }),
      span(3, { tags: thread, serviceCode: 'other-service' }),
      span(4, { tags: tags({ 'thread.name': 'private-thread-name' }) }),
    ]).threads;
    expect(threads.map(({ serviceInstance, spanCount, totalMs, maxMs }) => [serviceInstance, spanCount, totalMs, maxMs]))
      .toEqual([['instance-a', 2, 650, 600], ['instance-b', 1, 600, 600], ['instance-a', 1, 600, 600]]);
    expect(new Set(threads.map(({ threadKey }) => threadKey)).size).toBe(3);
    for (const group of threads) {
      expect(group.threadName).toBe('Withheld');
      expect(group.threadKey).toMatch(/^thread-[a-f\d]{64}$/);
    }
    expect(JSON.stringify(threads)).not.toContain('private-thread-name');
  });

  it('各明细达展示预算时保留已扫描数量', () => {
    const rowCount = 105;
    const entries = Array.from({ length: rowCount }, (_, i) => span(i, {
      type: 'Entry', layer: 'Database', tags: tags({
        [DB_TAG]: `SELECT ${i}`, 'thread.id': String(i + 1), 'db.lock.wait.ms': '0',
        'db.session.id': 'synthetic-session', 'queue.enqueue.time': '1000', 'queue.dequeue.time': '1000',
      }),
    }));
    const report = analyzeNativeTrace(TRACE_ID, entries);
    expect(report.summary).toMatchObject({ entryCount: rowCount, databaseCount: rowCount, lockWaitCount: rowCount, asyncCount: rowCount });
    expect(report.summary.note).toContain('at most 100 rows');
    for (const rows of [report.operations, report.sql.aggregates, report.locks.waits, report.async.phases, report.threads.threads]) {
      expect(rows).toHaveLength(100);
    }
  });

  it('忽略冲突或过长的证据，并报告 Span 扫描与规则展示截断', () => {
    const report = analyzeNativeTrace(TRACE_ID, [
      sqlSpan(0, 'S'.repeat(5_000), 600),
      span(1, { layer: 'Database', tags: [{ key: DB_TAG, value: 'SELECT 1' }, { key: DB_TAG, value: 'SELECT 2' }] }),
      span(2, { layer: 'Database', tags: [...Array.from({ length: 100 }, () => ({ key: 'unused', value: 'x' })),
        { key: DB_TAG, value: 'SELECT 3' }] }),
      ...Array.from({ length: MAX_ANALYZED_SPANS }, (_, i) => span(i + 3, { type: 'Exit', peer: 'remote' })),
      span(MAX_ANALYZED_SPANS + 3, { type: 'Entry' }),
    ]);
    expect(report.summary.note).toContain(`first ${MAX_ANALYZED_SPANS} spans`);
    expect(report.summary.note).toContain('at most 100 rows');
    expect(report.ruleReport.findings).toHaveLength(100);
    expect(new Set(ruleIds(report))).toEqual(new Set(['R-RPC-SLOW']));
    expect(report.sql.aggregates).toEqual([]);
    expect(report.operations).toEqual([]);
  });
});
