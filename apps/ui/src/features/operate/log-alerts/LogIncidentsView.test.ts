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

import { afterEach, describe, expect, it, vi } from 'vitest';
import { enableAutoUnmount, flushPromises } from '@vue/test-utils';
import { EXTERNAL_LOGS_READ, INCIDENT_ACK, INCIDENT_READ, MINUTE_MS, RULE_READ } from './labels';
import { action, INC_DETAIL, INCIDENT, INCIDENT_ID, INCIDENT_PATH, INCIDENTS_VIEW, mockRequests, mountAlertPage, RULE_ID } from './testFixtures';

enableAutoUnmount(afterEach);
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('日志事件页面', () => {
  it('仅有事件读取权限时可看状态和质量，不请求规则或暴露操作', async () => {
    const fetch = mockRequests(() => Response.json(INCIDENT));
    const { wrapper } = await mountAlertPage(INC_DETAIL, [INCIDENT_READ]);
    expect(wrapper.text()).toContain('Incident timeline');
    expect(wrapper.text()).toContain('Partial');
    expect(wrapper.text()).not.toContain('Acknowledge incident');
    expect(wrapper.text()).not.toContain('Silence notifications');
    expect(wrapper.find('a[href*="log-rules"]').exists()).toBe(false);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(INCIDENT_PATH, expect.objectContaining({ method: 'GET', signal: expect.any(AbortSignal) }));
  });

  it('分页用不透明游标，重新筛选时取消旧请求并从第一页开始', async () => {
    const cursor = 'same+time/id=';
    const fetch = mockRequests(({ url }) => Response.json({
      incidents: url.searchParams.has('after') ? [] : [INCIDENT.incident],
      nextCursor: url.searchParams.has('after') ? null : cursor,
    }));
    const { wrapper } = await mountAlertPage(`${INCIDENTS_VIEW}?ruleId=${RULE_ID}`, [INCIDENT_READ]);
    await action(wrapper, 'Next').trigger('click');
    await flushPromises();
    const [secondUrl, secondInit] = fetch.mock.calls[1];
    expect(new URL(secondUrl, 'http://example.test').searchParams.get('after')).toBe(cursor);
    await wrapper.get('select[name=status]').setValue('closed');
    await wrapper.get('form').trigger('submit');
    await flushPromises();
    const [thirdUrl] = fetch.mock.calls[2];
    expect(secondInit?.signal?.aborted).toBe(true);
    expect(Object.fromEntries(new URL(thirdUrl, 'http://example.test').searchParams)).toEqual({ ruleId: RULE_ID, status: 'closed' });
  });

  it('从路由离开即取消读，迟来的事件数据不能覆盖新页面', async () => {
    let complete: ((response: Response) => void) | undefined;
    const fetch = mockRequests(({ url }) => url.pathname === '/api/log-incidents'
      ? new Promise<Response>((resolve) => { complete = resolve; }) : Response.json(INCIDENT));
    const { wrapper, router } = await mountAlertPage(INCIDENTS_VIEW, [INCIDENT_READ]);
    expect(wrapper.get('[role=status]').text()).toContain('Reading data');
    await router.push(INC_DETAIL);
    await flushPromises();
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
    complete?.(Response.json({ incidents: [{ ...INCIDENT.incident, ruleName: 'Old result' }], nextCursor: null }));
    await flushPromises();
    expect(wrapper.text()).toContain('Incident timeline');
    expect(wrapper.text()).not.toContain('Old result');
  });

  it('只为授权的已触发事件提交调查，并回到现有诊断任务页', async () => {
    const create = vi.fn();
    const taskId = '94e95050-a573-437e-be86-653822ca17cd';
    const tasksPath = '/api/diagnosis/tasks';
    const fetch = mockRequests(({ url, method, init }) => {
      if (url.pathname === `${INCIDENT_PATH}/capture`) return Response.json({ enabled: false, capture: null });
      if (url.pathname !== tasksPath) return Response.json({ ...INCIDENT, transitions: [] });
      if (method === 'GET') {
        expect(url.searchParams.get('incidentId')).toBe(INCIDENT_ID);
        return Response.json({ tasks: create.mock.calls.length ? [{ id: taskId }] : [] });
      }
      create(JSON.parse(String(init?.body)), init?.signal);
      return Response.json({ id: taskId }, { status: 202 });
    });
    const permissions = [INCIDENT_READ, RULE_READ, 'logs:read', EXTERNAL_LOGS_READ, 'diagnosis-task:read'];
    const { auth, wrapper } = await mountAlertPage(INC_DETAIL, [...permissions, 'diagnosis-task:write']);
    await action(wrapper, 'New investigation').trigger('click');
    expect(create).not.toHaveBeenCalled();
    await wrapper.get('textarea[name=question]').setValue('  RabbitMQ timeout  ');
    await wrapper.get('form').trigger('submit');
    await flushPromises();
    expect(create).toHaveBeenCalledExactlyOnceWith({ mode: 'incident', incidentId: INCIDENT_ID,
      question: 'RabbitMQ timeout', requestId: expect.any(String) }, undefined);
    expect(wrapper.get(`a[href*="task=${taskId}"]`).text()).toBe('Open diagnosis task');
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'GET').every(([, init]) => init?.signal instanceof AbortSignal)).toBe(true);
    auth.user = { username: 'operator', roles: [], verbs: [INCIDENT_READ] };
    await flushPromises();
    expect(wrapper.find(`a[href*="task=${taskId}"]`).exists()).toBe(false);
    expect(wrapper.text()).not.toContain('New investigation');
  });

  it('确认与静默发送准确请求体且不取消写请求', async () => {
    const changed = vi.fn();
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    mockRequests((request) => {
      if (request.method === 'POST') changed(request.url.pathname, JSON.parse(String(request.init?.body)), request.init?.signal);
      return Response.json(INCIDENT);
    });
    const { wrapper } = await mountAlertPage(INC_DETAIL, [INCIDENT_READ, INCIDENT_ACK]);
    await action(wrapper, 'Acknowledge incident').trigger('click');
    await wrapper.get('form textarea').setValue('  Investigating  ');
    await wrapper.get('form').trigger('submit');
    await flushPromises();
    await action(wrapper, 'Silence notifications').trigger('click');
    await wrapper.get('form input[name=minutes]').setValue('15');
    await wrapper.get('form').trigger('submit');
    await flushPromises();
    expect(changed.mock.calls).toEqual([
      [`${INCIDENT_PATH}/ack`, { note: 'Investigating' }, undefined],
      [`${INCIDENT_PATH}/silence`, { untilMs: Date.now() + 15 * MINUTE_MS }, undefined],
    ]);
  });
});
