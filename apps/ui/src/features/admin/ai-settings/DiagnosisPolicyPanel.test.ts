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
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { i18n } from '@/i18n';
import DiagnosisPolicyPanel from './DiagnosisPolicyPanel.vue';

const { grants, api } = vi.hoisted(() => ({
  grants: new Set<string>(),
  api: { overview: vi.fn(), quota: vi.fn(), quotaAll: vi.fn(), runs: vi.fn(), catalog: vi.fn(), tools: vi.fn(), submit: vi.fn(), decide: vi.fn(), revoke: vi.fn(), runTool: vi.fn(), evaluate: vi.fn() },
}));
vi.mock('@/state/auth', () => ({ useAuthStore: () => ({ hasVerb: (verb: string) => grants.has(verb) }) }));
vi.mock('@/api/client', () => ({ bff: { diagnosisPolicy: api }, describeApiError: (err: Error) => err.message }));

beforeEach(() => {
  grants.clear();
  vi.resetAllMocks();
  api.overview.mockResolvedValue({ current: { version: 0, status: 'baseline', mode: 'rules-only', modelAvailability: 'rules-only' }, requests: [], canRequestModel: false });
  api.quota.mockResolvedValue({ day: '2023-11-14', runsUsed: 1, runsPerDay: 10, modelCallsUsed: 0, modelCallsPerDay: 5, circuit: { state: 'unavailable', retryAtMs: null, inFlight: false } });
  api.quotaAll.mockResolvedValue({ day: '2023-11-14', totalScopes: 1, totalRuns: 1, totalModelCalls: 0, scopes: [], runsPerDay: 10, modelCallsPerDay: 5 });
  api.runs.mockResolvedValue([]);
  api.catalog.mockResolvedValue({ version: 'v1', workflow: [], prompt: [] });
  api.tools.mockResolvedValue([]);
});

function render() { return mount(DiagnosisPolicyPanel, { global: { plugins: [i18n] } }); }

describe('诊断策略面板', () => {
  it('无权时不请求治理数据', async () => {
    const wrapper = render();
    await flushPromises();
    expect(api.overview).not.toHaveBeenCalled();
    expect(api.runs).not.toHaveBeenCalled();
    expect(api.quotaAll).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain('You do not have permission');
    wrapper.unmount();
  });

  it('分开校验运行记录和全局配额所需的组合权限', async () => {
    grants.add('diagnosis-policy:read');
    grants.add('diagnosis-policy:quota-all');
    const wrapper = render();
    await flushPromises();
    expect(api.overview).toHaveBeenCalledOnce();
    expect(api.runs).not.toHaveBeenCalled();
    expect(api.quotaAll).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain('No model approved for this policy.');
    wrapper.unmount();
    grants.add('diagnosis-task:read');
    grants.add('logs:read');
    grants.add('admin');
    const permitted = render();
    await flushPromises();
    expect(api.runs).toHaveBeenCalledOnce();
    expect(api.quotaAll).toHaveBeenCalledOnce();
    expect(permitted.text()).toContain('Showing');
    permitted.unmount();
  });

  it('审批必须选择允许的理由后才发送决策', async () => {
    grants.add('diagnosis-policy:read');
    grants.add('diagnosis-policy:approve');
    api.overview.mockResolvedValue({
      current: { version: 0, status: 'baseline', mode: 'rules-only', modelAvailability: 'rules-only' },
      requests: [{ id: 'request-1', baseVersion: 0, mode: 'rules-only', status: 'pending', version: null,
        requestedBy: 'alice', requestedAtMs: 1, decidedBy: null, decidedAtMs: null, decisionReason: null,
        revokedBy: null, revokedAtMs: null, revocationReason: null }], canRequestModel: false,
    });
    api.decide.mockResolvedValue({});
    const wrapper = render();
    await flushPromises();
    const approve = wrapper.findAll('button').find((button) => button.text() === 'Approve');
    expect(approve).toBeDefined();
    await approve!.trigger('click');
    expect(api.decide).not.toHaveBeenCalled();
    await wrapper.find('select').setValue('rules-only-required');
    await wrapper.find('form').trigger('submit');
    await flushPromises();
    expect(api.decide).toHaveBeenCalledWith('request-1', { decision: 'approve', reason: 'rules-only-required' });
    wrapper.unmount();
  });

  it('单个接口失败时显示错误且不隐藏其他治理数据', async () => {
    grants.add('diagnosis-policy:read');
    api.quota.mockRejectedValue(new Error('quota unavailable'));
    const wrapper = render();
    await flushPromises();
    expect(wrapper.text()).toContain('quota unavailable');
    expect(wrapper.text()).toContain('Current diagnosis policy');
    wrapper.unmount();
  });
});
