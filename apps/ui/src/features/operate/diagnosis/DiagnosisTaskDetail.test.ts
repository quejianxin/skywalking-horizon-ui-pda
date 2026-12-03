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

import type { DiagnosisTask } from '@skywalking-horizon-ui/api-client';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { createPinia } from 'pinia';
import { afterEach, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import { useAuthStore } from '@/state/auth';
import DiagnosisTaskDetail from './DiagnosisTaskDetail.vue';

const ID = '94e95050-a573-437e-be86-653822ca17cd';
const ROUTE = `/api/diagnosis/tasks/${ID}`;
const AT = 1_796_000_000_000;
const window = { startMs: AT - 60_000, endMs: AT };
const TASK: DiagnosisTask = { id: ID, actor: 'operator', mode: 'investigation', traceId: null, status: 'running',
  submittedAt: AT, startedAt: AT, finishedAt: null, policyVersion: '0', rulesVersion: 'fixture', report: null,
  failure: null, feedback: [], alerts: [] };
const PROGRESS: DiagnosisTask = { ...TASK, checkpoint: { sequence: 1, atMs: AT, investigation: {
  source: { kind: 'oap', stage: 'default' }, scopeRef: 'fixture', window, intent: [],
  steps: [{ ...window, queryId: 'q1', reason: 'initial', query: { keywords: ['timeout'] }, evidence: [], status: 'ok', total: 1 }],
} } };
const CANCELED: DiagnosisTask = { ...PROGRESS, status: 'canceled', finishedAt: AT + 1 };
const sessions: FakeEventSource[] = [];

class FakeEventSource extends EventTarget {
  static readonly CLOSED = 2;
  readonly close = vi.fn();
  onerror: (() => void) | null = null;
  readyState = 1;
  constructor(readonly url: string) { super(); sessions.push(this); }
  snapshot(value: DiagnosisTask): void {
    this.dispatchEvent(new MessageEvent('task', { data: JSON.stringify(value) }));
  }
}

enableAutoUnmount(afterEach);
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); sessions.length = 0; });

async function render(canWrite = true) {
  const request = vi.fn((url: string) => Promise.resolve(Response.json(url.endsWith('/cancel') ? CANCELED : TASK)));
  vi.stubGlobal('fetch', request);
  vi.stubGlobal('EventSource', FakeEventSource);
  const pinia = createPinia();
  const auth = useAuthStore(pinia);
  auth.user = { username: 'operator', roles: [], verbs: ['diagnosis-task:read', ...(canWrite ? ['diagnosis-task:write'] : [])] };
  const wrapper = mount(DiagnosisTaskDetail, { props: { id: ID },
    global: { plugins: [pinia, i18n], stubs: { Teleport: true } } });
  await flushPromises();
  return { wrapper, request };
}

it('实时保存的证据单独展示，取消后关闭连接并保留回放', async () => {
  const { wrapper, request } = await render();
  const [source] = sessions;
  expect(source.url).toBe(`${ROUTE}/stream`);
  expect(wrapper.text()).not.toContain('Last saved progress');
  source.snapshot(PROGRESS);
  await flushPromises();
  expect(wrapper.text()).toContain('Last saved progress');
  expect(wrapper.text()).toContain('Initial search');
  await wrapper.findAll('button').find((button) => button.text() === 'Cancel task')!.trigger('click');
  await flushPromises();
  expect(request).toHaveBeenLastCalledWith(`${ROUTE}/cancel`, expect.objectContaining({ method: 'POST' }));
  expect(wrapper.text()).toContain('Canceled');
  expect(wrapper.text()).toContain('Initial search');
  expect(source.close).toHaveBeenCalledOnce();
  source.snapshot(TASK);
  await flushPromises();
  expect(wrapper.text()).toContain('Canceled');
});

it('撤权通知之后收到取消响应时，不重新显示旧检查点', async () => {
  const { wrapper, request } = await render();
  let deliver!: (result: Response) => void;
  const delayed = new Promise<Response>((resolve) => { deliver = resolve; });
  request.mockImplementationOnce(() => delayed);
  const [source] = sessions;
  source.snapshot(PROGRESS);
  await flushPromises();
  await wrapper.findAll('button').find((button) => button.text() === 'Cancel task')!.trigger('click');
  source.dispatchEvent(new Event('revoked'));
  deliver(Response.json(CANCELED));
  await flushPromises();
  expect(wrapper.text()).not.toContain('Initial search');
  expect(wrapper.text()).toContain('Could not read the diagnosis report.');
});

it('实时连接被拒绝后使用有退避的读取直到终态', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { wrapper, request } = await render();
  request.mockResolvedValueOnce(Response.json(PROGRESS)).mockResolvedValueOnce(Response.json(CANCELED));
  const [source] = sessions;
  source.readyState = FakeEventSource.CLOSED;
  source.onerror?.();
  await flushPromises();
  expect(wrapper.text()).toContain('Live progress connection interrupted.');
  await vi.advanceTimersByTimeAsync(1000);
  await flushPromises();
  expect(wrapper.text()).toContain('Initial search');
  await vi.advanceTimersByTimeAsync(2000);
  await flushPromises();
  expect(wrapper.text()).toContain('Canceled');
  expect(wrapper.text()).not.toContain('Live progress connection interrupted.');
  await vi.advanceTimersByTimeAsync(8000);
  expect(request).toHaveBeenCalledTimes(3);
});

it('卸载时的迟到降级读取不能再安排轮询', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { wrapper, request } = await render();
  let fail!: (reason: Error) => void;
  const reading = new Promise<Response>((_resolve, reject) => { fail = reject; });
  request.mockImplementationOnce(() => reading);
  const [source] = sessions;
  source.readyState = FakeEventSource.CLOSED;
  source.onerror?.();
  await vi.advanceTimersByTimeAsync(1000);
  expect(request).toHaveBeenCalledTimes(2);
  wrapper.unmount();
  fail(new Error('已关闭页面'));
  await flushPromises();
  await vi.advanceTimersByTimeAsync(8000);
  expect(request).toHaveBeenCalledTimes(2);
});

it('只读用户不显示取消操作，权限失效时立即清空进度', async () => {
  const { wrapper } = await render(false);
  const [source] = sessions;
  source.snapshot(PROGRESS);
  await flushPromises();
  expect(wrapper.text()).not.toContain('Cancel task');
  expect(wrapper.text()).toContain('Initial search');
  source.dispatchEvent(new Event('revoked'));
  await flushPromises();
  expect(source.close).toHaveBeenCalledOnce();
  expect(wrapper.text()).not.toContain('Initial search');
  expect(wrapper.text()).toContain('Could not read the diagnosis report.');
});
