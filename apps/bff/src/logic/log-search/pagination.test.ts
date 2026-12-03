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

import type { FetchLike } from '@skywalking-horizon-ui/api-client';
import { describe, expect, it, vi } from 'vitest';
import type { LogSearchRequest, LogSourceRecord } from '../../logs/types.js';
import { LogSearchPagination, PIT_TTL_MS } from './pagination.js';

const NOW = Date.UTC(2026, 10, 25, 12, 0, 0);
const TIMESTAMP = '2026-11-25T11:59:59.123456789Z';
const source: LogSourceRecord = {
  id: 'source-a', name: '日志', url: 'https://es.example.test/proxy', index: 'app-*,sys-*',
  timeField: '@timestamp', auth: 'apiKey', username: '', credential: 'es-secret-never-returned', tlsVerify: true,
  defaultWindowMinutes: 60, maxRows: 512, traceIdFields: ['traceId'], messageFields: ['message'],
};
const auth = { principal: 'reader-session', sourceRevision: 1 };
const request: LogSearchRequest = { sourceId: source.id, query: 'level:ERROR', pageSize: 1 };
const openedPit = 'pit-id-for-first-request';
const renewedPit = 'pit-id-for-next-request';

function json(payload: unknown, status = 200): Response {
  return Response.json(payload, { status });
}

function hit(id: string, shardDoc: number) {
  return { _id: id, _index: 'app-1', _source: { '@timestamp': TIMESTAMP }, sort: [TIMESTAMP, shardDoc] };
}

function searchResult(hits: unknown[], pit_id = renewedPit) {
  return { took: 3, timed_out: false, hits: { total: 10001, hits }, pit_id };
}

function fetchPages() {
  return vi.fn<FetchLike>()
    .mockImplementation(() => Promise.reject(new Error('没有为这次 ES 请求设置响应')))
    .mockResolvedValueOnce(json({ id: openedPit }))
    .mockResolvedValueOnce(json(searchResult([hit('a', 10), hit('b', 20)])));
}

describe('PIT 分页', () => {
  it('同一时间戳跨分片、并发插入且 PIT ID 更新时，按快照顺序只返回原有文档', async () => {
    let documents = [hit('a', 10), hit('b', 20), hit('c', 30)];
    let snapshot = documents;
    const fetch = vi.fn<FetchLike>(async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith('/app-*,sys-*/_pit')) {
        snapshot = [...documents];
        return json({ id: openedPit });
      }
      const body = JSON.parse(String(init?.body));
      if (init?.method === 'DELETE') {
        expect(body).toEqual({ id: renewedPit });
        return json({ succeeded: true });
      }
      expect(path).toBe('/proxy/_search');
      const rows = body.pit.id === openedPit || body.pit.id === renewedPit ? snapshot : documents;
      const offset = body.search_after ? rows.findIndex(({ sort }) => sort[1] === body.search_after[1]) + 1 : 0;
      return json(searchResult(rows.slice(offset, offset + body.size)));
    });
    let now = NOW;
    const target = new LogSearchPagination(() => now);
    const first = await target.read(source, request, auth, { fetch });
    documents = [hit('late-before', 5), ...documents, hit('late-after', 40)];
    now += 1000;
    const second = await target.read(source, { ...request, cursor: first.nextCursor }, auth, { fetch });
    const third = await target.read(source, { ...request, cursor: second.nextCursor }, auth, { fetch });
    expect([first, second, third].flatMap(({ logs }) => logs.map(({ id }) => id))).toEqual(['a', 'b', 'c']);
    expect(first).toMatchObject({ paginationMode: 'pit', page: 1, hasNext: true });
    expect(second).toMatchObject({ paginationMode: 'pit', page: 2, hasNext: true, window: first.window });
    expect(third).toMatchObject({ paginationMode: 'pit', page: 3, hasNext: false });
    expect(third.nextCursor).toBeUndefined();
    expect(JSON.stringify(first)).not.toMatch(/pit-id-for|es-secret|es\.example/);
    expect(fetch.mock.calls[0]).toEqual([
      `${source.url}/app-*,sys-*/_pit?keep_alive=${PIT_TTL_MS}ms`,
      expect.objectContaining({ method: 'POST', redirect: 'manual', headers: expect.objectContaining({ authorization: `ApiKey ${source.credential}` }) }),
    ]);
    const firstBody = JSON.parse(String(fetch.mock.calls[1]?.[1]?.body));
    expect(firstBody).toMatchObject({
      size: 2, sort: [{ '@timestamp': { order: 'desc' } }, { _shard_doc: 'asc' }],
      pit: { id: openedPit, keep_alive: `${PIT_TTL_MS}ms` },
      query: { bool: { filter: [
        { range: { '@timestamp': { gte: first.window.startMs, lt: first.window.endMs, format: 'epoch_millis' } } },
        { match: { level: 'ERROR' } },
      ] } },
    });
    expect(firstBody).not.toHaveProperty('from');
    expect(firstBody).not.toHaveProperty('terminate_after');
    expect(firstBody).not.toHaveProperty('search_after');
    expect(JSON.parse(String(fetch.mock.calls[2]?.[1]?.body))).toMatchObject({
      query: firstBody.query, pit: { id: renewedPit, keep_alive: `${PIT_TTL_MS - 1000}ms` }, search_after: [TIMESTAMP, 10],
    });
    expect(fetch.mock.calls.at(-1)?.[1]?.method).toBe('DELETE');
  });

  it('篡改、换源、换查询条件、排序或时间的游标不触及 ES', async () => {
    const target = new LogSearchPagination(() => NOW);
    const fetch = fetchPages();
    const { nextCursor: cursor } = await target.read(source, request, auth, { fetch });
    const current = { ...request, cursor };
    const mismatches: LogSearchRequest[] = [
      { ...current, cursor: `${cursor!.startsWith('A') ? 'B' : 'A'}${cursor!.slice(1)}` },
      { ...current, query: 'level:WARN' },
      { ...current, mode: 'text' },
      { ...current, filters: [{ field: 'tenant', op: 'eq', value: 'another' }] },
      { ...current, sort: 'asc' },
      { ...current, windowMinutes: 20 },
      { ...current, pageSize: 2 },
      { ...current, page: 3 },
    ];
    for (const mismatch of mismatches) {
      await expect(target.read(source, mismatch, auth, { fetch })).rejects.toMatchObject({ expired: false });
    }
    await expect(target.read({ ...source, id: 'source-b' }, { ...current, sourceId: 'source-b' }, auth, { fetch }))
      .rejects.toMatchObject({ expired: false });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('续页不会续期游标；到达绝对 TTL 时直接拒绝，不访问 ES', async () => {
    let now = NOW;
    const target = new LogSearchPagination(() => now);
    const fetch = fetchPages();
    const first = await target.read(source, request, auth, { fetch });
    now += PIT_TTL_MS - 1;
    fetch.mockResolvedValueOnce(json(searchResult([hit('b', 20), hit('c', 30)])));
    const second = await target.read(source, { ...request, cursor: first.nextCursor }, auth, { fetch });
    now += 1;
    await expect(target.read(source, { ...request, cursor: second.nextCursor }, auth, { fetch }))
      .rejects.toMatchObject({ expired: true });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('尚未登记游标的首屏仍占用 PIT 配额，读取完成后释放', async () => {
    const limit = 128;
    const allSearching = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let searches = 0;
    const fetch = vi.fn<FetchLike>(async (url, init) => {
      if (init?.method === 'DELETE') return json({ succeeded: true });
      if (new URL(String(url)).pathname.endsWith('/_pit')) return json({ id: openedPit });
      if (++searches === limit) allSearching.resolve();
      await release.promise;
      return json(searchResult([hit('a', 10)]));
    });
    const target = new LogSearchPagination(() => NOW);
    const inFlight = Array.from({ length: limit }, () => target.read(source, request, auth, { fetch }));
    try {
      await allSearching.promise;
      expect(await target.read(source, request, auth, { fetch: vi.fn() })).toMatchObject({
        reachable: false, error: '开放的检索快照过多，请稍后重新检索',
      });
      expect(fetch).toHaveBeenCalledTimes(limit * 2);
    } finally {
      release.resolve();
      await Promise.all(inFlight);
    }
    expect(await target.read(source, request, auth, { fetch })).toMatchObject({ reachable: true, hasNext: false });
  });

  it('已使用的游标不会重放；同一游标并发续页仅发起一次', async () => {
    const target = new LogSearchPagination(() => NOW);
    const fetch = fetchPages();
    const { nextCursor: cursor } = await target.read(source, request, auth, { fetch });
    fetch.mockResolvedValueOnce(json(searchResult([hit('b', 20), hit('c', 30)])));
    const next = { ...request, cursor };
    const winner = target.read(source, next, auth, { fetch });
    await expect(target.read(source, next, auth, { fetch })).rejects.toMatchObject({ expired: true });
    expect((await winner).nextCursor).toBeTruthy();
    await expect(target.read(source, next, auth, { fetch })).rejects.toMatchObject({ expired: true });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it.each([{ timed_out: true }, { _shards: { failed: 1 } }, { terminated_early: true }])(
    '不把不完整的 PIT 结果作为成功：%j', async (partial) => {
      const fetch = vi.fn<FetchLike>()
        .mockResolvedValueOnce(json({ id: openedPit }))
        .mockResolvedValueOnce(json({ ...searchResult([hit('a', 10)]), ...partial }))
        .mockResolvedValueOnce(json({ succeeded: true }));
      const result = await new LogSearchPagination(() => NOW).read(source, request, auth, { fetch });
      expect(result).toMatchObject({ reachable: false, hasNext: false, logs: [] });
      expect(result.nextCursor).toBeUndefined();
      expect(fetch.mock.calls.at(-1)?.[1]).toMatchObject({ method: 'DELETE', body: JSON.stringify({ id: renewedPit }) });
    },
  );
});

describe('旧版 Elasticsearch 回退', () => {
  it('仅在旧版明确拒绝 PIT 端点时使用有界分页，并标明非稳定', async () => {
    const fetch = vi.fn<FetchLike>()
      .mockResolvedValueOnce(json({ error: 'no handler found for uri [/app-*,sys-*/_pit?keep_alive=120000ms] and method [POST]' }, 400))
      .mockResolvedValueOnce(json({ hits: { total: { value: 10_000, relation: 'gte' }, hits: [hit('x', 0)] }, took: 2 }));
    const target = new LogSearchPagination(() => NOW);
    const legacy = { ...request, page: 20, pageSize: 500 };
    const result = await target.read(source, legacy, auth, { fetch });
    expect(result).toMatchObject({ reachable: true, paginationMode: 'offset', hasNext: false, truncated: true, page: 20 });
    expect(result.nextCursor).toBeUndefined();
    expect(String(fetch.mock.calls[1]?.[0])).toBe(`${source.url}/app-*,sys-*/_search`);
    expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toMatchObject({ from: 9500, size: 500 });
    await expect(target.read(source, { ...legacy, page: 21 }, auth, { fetch })).rejects.toThrow('翻页深度超过');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([401, 403, 404, 500])('上游 HTTP %d 不是 PIT 能力缺失，不触发回退', async (status) => {
    const fetch = vi.fn<FetchLike>(async () => json({ error: { type: 'index_not_found_exception', reason: source.credential } }, status));
    const result = await new LogSearchPagination(() => NOW).read(source, request, auth, { fetch });
    expect(result).toMatchObject({ paginationMode: 'pit', reachable: false, logs: [] });
    expect(result.error).not.toContain(source.credential);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('支持 PIT 的集群不能通过页码跳转为 offset', async () => {
    const fetch = vi.fn<FetchLike>().mockResolvedValueOnce(json({ id: openedPit })).mockResolvedValueOnce(json({ succeeded: true }));
    const target = new LogSearchPagination(() => NOW);
    await expect(target.read(source, { ...request, page: 2 }, auth, { fetch })).rejects.toThrow('必须使用上一页返回的游标');
    expect(fetch.mock.calls.map(([, opts]) => opts?.method)).toEqual(['POST', 'DELETE']);
  });
});
