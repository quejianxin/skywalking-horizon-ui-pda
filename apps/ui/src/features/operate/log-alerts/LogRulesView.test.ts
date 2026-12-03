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
import { stageLogRulePrefill, takeLogRulePrefill } from '@/state/logRulePrefill';
import { resetSessionState } from '@/state/sessionReset';
import { EXTERNAL_LOGS_READ, RULE_PUBLISH, RULE_READ, RULE_WRITE } from './labels';
import { action, mockRequests, mountAlertPage, RULE, RULE_DETAIL, RULE_PATH, RULE_VERSION, RULES_VIEW, rulesRead, SOURCE_ID } from './testFixtures';

enableAutoUnmount(afterEach);
afterEach(() => vi.unstubAllGlobals());

describe('日志规则页面', () => {
  it('同名账号重新登录也不会保留上一会话的预填内容', () => {
    const id = stageLogRulePrefill('operator', { sourceId: SOURCE_ID, query: 'level:ERROR' });
    resetSessionState();
    expect(takeLogRulePrefill(id, 'operator')).toBeUndefined();
  });
  it('仅规则读取权限时显示评估和质量，不访问事件接口或展示写操作', async () => {
    const fetch = mockRequests(rulesRead);
    const { wrapper } = await mountAlertPage(RULE_DETAIL, [RULE_READ]);
    expect(wrapper.text()).toContain('Shard failed');
    expect(wrapper.text()).toContain('Partial');
    expect(wrapper.text()).not.toContain('Log incidents');
    expect(wrapper.text()).not.toContain('Backtest rule');
    expect(wrapper.text()).not.toContain('Edit draft');
    expect(wrapper.text()).not.toContain('Publish draft');
    expect(fetch.mock.calls.every(([, init]) => init?.method === 'GET' && init.signal instanceof AbortSignal)).toBe(true);
  });

  it('在状态目录未配置时不提供创建入口', async () => {
    mockRequests((request) => request.url.pathname === '/api/log-rules'
      ? Response.json({ writable: false, rules: [] }) : rulesRead(request));
    const { wrapper } = await mountAlertPage(RULES_VIEW, [RULE_READ, RULE_WRITE, RULE_PUBLISH]);
    expect(wrapper.text()).toContain('Changes are unavailable');
    expect(wrapper.text()).not.toContain('New log rule');
  });

  it('从日志检索预填草稿，校验分组并只提交结构化内容', async () => {
    const create = vi.fn();
    mockRequests((request) => {
      if (request.method !== 'POST') return rulesRead(request);
      create(request.url.pathname, JSON.parse(String(request.init?.body)), request.init?.signal);
      return Response.json(RULE, { status: 201 });
    });
    const id = stageLogRulePrefill('operator', { sourceId: SOURCE_ID, query: 'level:ERROR' });
    expect(takeLogRulePrefill(id, 'other-operator')).toBeUndefined();
    const { wrapper, router } = await mountAlertPage(`${RULES_VIEW}?new=1&prefill=${id}`, [RULE_READ, RULE_WRITE]);
    expect(router.currentRoute.value.fullPath).not.toMatch(/level|ERROR/);
    expect(takeLogRulePrefill(id, 'operator')).toBeUndefined();
    const form = () => wrapper.get('form');
    expect(form().get<HTMLSelectElement>('select[name=source]').element.value).toBe(SOURCE_ID);
    expect(form().get<HTMLTextAreaElement>('textarea[name=query]').element.value).toBe('level:ERROR');
    expect(create).not.toHaveBeenCalled();
    await form().get('input[name=name]').setValue('  Errors  ');
    await form().get('input[name=environment]').setValue('prod');
    await form().get('input[name=groupBy]').setValue('service, service');
    await form().trigger('submit');
    expect(wrapper.get('[role=alert]').text()).toContain('unique group fields');
    expect(create).not.toHaveBeenCalled();
    await form().get('input[name=groupBy]').setValue('service，endpoint.name');
    await form().get('select[name=metric]').setValue('ratio');
    await form().get('input[name=threshold]').setValue('0.05');
    await form().get('input[name=minSample]').setValue('10');
    await form().get('textarea[name=denominatorQuery]').setValue('service:gateway');
    await form().get('select[name=channel]').setValue('on-call');
    await form().trigger('submit');
    await flushPromises();
    expect(create).toHaveBeenCalledExactlyOnceWith('/api/log-rules', expect.objectContaining({
      name: 'Errors', environment: 'prod', sourceId: SOURCE_ID, query: 'level:ERROR', groupBy: ['service', 'endpoint.name'],
      condition: expect.objectContaining({ metric: 'ratio', value: 0.05, minSample: 10, denominatorQuery: 'service:gateway' }),
      notification: { channelId: 'on-call', repeatMinutes: 60 },
    }), undefined);
    expect(router.currentRoute.value.fullPath).toBe(RULE_DETAIL);
  });

  it('P95 草稿需要数值字段和单位，保存精确配置并允许负阈值', async () => {
    const create = vi.fn();
    mockRequests((request) => {
      if (request.method !== 'POST') return rulesRead(request);
      create(JSON.parse(String(request.init?.body)));
      return Response.json(RULE, { status: 201 });
    });
    const id = stageLogRulePrefill('operator', { sourceId: SOURCE_ID, query: '' });
    const { wrapper } = await mountAlertPage(`${RULES_VIEW}?new=1&prefill=${id}`, [RULE_READ, RULE_WRITE]);
    const form = () => wrapper.get('form');
    await form().get('input[name=name]').setValue('Cold side');
    await form().get('input[name=environment]').setValue('test');
    await form().get('select[name=metric]').setValue('ratio');
    await form().get('textarea[name=denominatorQuery]').setValue('kind:(');
    await form().get('select[name=metric]').setValue('p95');
    await form().trigger('submit');
    expect(wrapper.get('[role=alert]').text()).toMatch(/numeric field and its unit/);
    expect(create).not.toHaveBeenCalled();
    await form().get('input[name=aggregationField]').setValue(' temperature ');
    await form().get('input[name=aggregationUnit]').setValue(' C ');
    await form().get('input[name=threshold]').setValue('-5');
    await form().get('input[name=minSample]').setValue('20');
    await form().trigger('submit');
    await flushPromises();
    expect(create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ condition: expect.objectContaining({
      metric: 'p95', value: -5, minSample: 20, denominatorQuery: '', aggregation: { field: 'temperature', unit: 'C' },
    }) }));
  });

  it('发布权限不依赖写草稿权限，且携带已查看的草稿指纹', async () => {
    const publish = vi.fn();
    mockRequests((request) => {
      if (request.method !== 'POST') return rulesRead(request);
      publish(request.url.pathname, JSON.parse(String(request.init?.body)));
      return Response.json(RULE);
    });
    const { wrapper } = await mountAlertPage(RULE_DETAIL, [RULE_READ, RULE_PUBLISH, 'logs:read', EXTERNAL_LOGS_READ]);
    expect(wrapper.text()).not.toContain('Edit draft');
    await action(wrapper, 'Publish draft').trigger('click');
    await wrapper.get('form textarea').setValue(' On-call review ');
    expect(publish).not.toHaveBeenCalled();
    await wrapper.get('form').trigger('submit');
    await flushPromises();
    expect(publish).toHaveBeenCalledExactlyOnceWith(`${RULE_PATH}/publish`, {
      note: 'On-call review', expectedDraftHash: RULE.draftHash,
    });
  });

  it('源配置变更时允许仅有发布权限的操作员重新发布未改动的草稿', async () => {
    const detail = { ...RULE, draft: RULE_VERSION.spec, sourceBindingChanged: true,
      summary: { ...RULE.summary, draftVersion: RULE.summary.activeVersion } };
    const publish = vi.fn();
    mockRequests((request) => {
      if (request.url.pathname === RULE_PATH) return Response.json(detail);
      if (request.method !== 'POST') return rulesRead(request);
      publish(request.url.pathname, JSON.parse(String(request.init?.body)));
      return Response.json(detail);
    });
    const { wrapper } = await mountAlertPage(RULE_DETAIL, [RULE_READ, RULE_PUBLISH, 'logs:read', EXTERNAL_LOGS_READ]);
    expect(wrapper.text()).not.toContain('Edit draft');
    expect(wrapper.text()).not.toContain('Unpublished changes');
    expect(wrapper.text()).toContain('The log source has changed.');
    await action(wrapper, 'Publish draft').trigger('click');
    await wrapper.get('form').trigger('submit');
    await flushPromises();
    expect(publish).toHaveBeenCalledExactlyOnceWith(`${RULE_PATH}/publish`, { note: '', expectedDraftHash: RULE.draftHash });
  });

  it('明确保存历史版本才替换草稿，不发布或修改活动版', async () => {
    const frozen = { ...RULE_VERSION.spec, condition: { ...RULE_VERSION.spec.condition, minSample: 17, denominatorQuery: 'kind:request' } };
    const active = { ...RULE.active!, query: 'level:WARN' };
    const detail = { ...RULE, active, summary: { ...RULE.summary, activeVersion: 2, draftVersion: 3 } };
    const save = vi.fn();
    const fetch = mockRequests((request) => {
      if (request.method === 'PUT' && request.url.pathname === RULE_PATH) {
        save(JSON.parse(String(request.init?.body)), request.init?.signal);
        return Response.json({ ...detail, draft: frozen });
      }
      if (request.method === 'GET' && request.url.pathname === RULE_PATH) {
        return Response.json(save.mock.calls.length ? { ...detail, draft: frozen } : detail);
      }
      if (request.url.pathname === `${RULE_PATH}/versions`) {
        expect(request.url.searchParams.get('includeVersion')).toBe('1');
        return Response.json({ versions: [{ ...RULE_VERSION, spec: frozen }] });
      }
      return rulesRead(request);
    });
    const { wrapper } = await mountAlertPage(`${RULE_DETAIL}?version=1`, [RULE_READ, RULE_WRITE]);
    const comparison = wrapper.get('details');
    expect(comparison.get('summary').text()).toBe('Compare with active version');
    const queryChange = comparison.findAll('tbody tr').find((row) => row.text().includes('Log query (SLS syntax)'));
    expect(queryChange?.findAll('td').map((cell) => cell.text())).toEqual([active.query, RULE_VERSION.spec.query]);
    const open = () => action(wrapper, 'Use this version as draft').trigger('click');
    await open();
    expect(wrapper.get('[role=note]').text()).toContain('replaces the current draft with version 1');
    expect(wrapper.get<HTMLTextAreaElement>('textarea[name=query]').element.value).toBe(RULE_VERSION.spec.query);
    await action(wrapper, 'Cancel').trigger('click');
    expect(fetch.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
    await open();
    await wrapper.get('form').trigger('submit');
    await flushPromises();
    expect(save).toHaveBeenCalledExactlyOnceWith({ spec: frozen, expectedDraftHash: RULE.draftHash }, undefined);
    expect(wrapper.get<HTMLSelectElement>('select[name=version]').element.value).toBe('draft');
    expect(wrapper.text()).toContain(RULE_VERSION.spec.query);
    await wrapper.get('select[name=version]').setValue(2);
    expect(wrapper.text()).toContain(active.query);
    expect(fetch.mock.calls.map(([, init]) => init?.method).filter((method) => method !== 'GET')).toEqual(['PUT']);
  });

  it('按事件链接直接查看冻结的版本，并将该版本传给可取消的回测', async () => {
    const test = vi.fn();
    mockRequests((request) => {
      if (request.method !== 'POST') return rulesRead(request);
      const input = JSON.parse(String(request.init?.body));
      test(request.url.pathname, input, request.init?.signal);
      return Response.json({ ...input, windows: 10, matchedWindows: 2, estimatedIncidents: 1, estimatedNotifications: 0,
        samples: [], warnings: ['Some windows are incomplete'] });
    });
    const { wrapper } = await mountAlertPage(`${RULE_DETAIL}?version=1`, [RULE_READ, RULE_WRITE, 'logs:read', EXTERNAL_LOGS_READ]);
    expect(wrapper.text()).toContain('First release');
    expect(wrapper.text()).not.toContain('service:gateway');
    await action(wrapper, 'Backtest rule').trigger('click');
    await wrapper.get('form').trigger('submit');
    await flushPromises();
    expect(test).toHaveBeenCalledExactlyOnceWith(`${RULE_PATH}/test`, { fromMs: expect.any(Number), toMs: expect.any(Number), version: 1 }, expect.any(AbortSignal));
    expect(wrapper.text()).toContain('Some windows are incomplete');
  });
});
