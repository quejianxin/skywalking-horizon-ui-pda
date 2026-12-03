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

import type { AgentDeliveryView } from '@skywalking-horizon-ui/api-client';
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createI18n } from 'vue-i18n';
import AgentDeployment from './AgentDeployment.vue';

const { grants, api } = vi.hoisted(() => ({
  grants: new Set<string>(),
  api: { readAgentDelivery: vi.fn(), submitAgentDelivery: vi.fn() },
}));
vi.mock('@/state/auth', () => ({ useAuthStore: () => ({ hasVerb: (verb: string) => grants.has(verb) }) }));
vi.mock('@/api/client', () => ({ bff: { collection: api }, BffApiError: class extends Error {} }));

const HOST_NAME = 'application-host.example.test';
const EXECUTOR_ID = 'a6c3cdad-5b06-4188-a9b6-29271d9be04d';
const CONTAINER_ID = 'a'.repeat(64);
const STARTED_AT = '2026-01-01T00:00:00.123456789Z';
const HOST = '#agent-delivery-host';
const CONTAINER = '#agent-delivery-container';
const VERSION = '#agent-delivery-version';
const INVENTORY: AgentDeliveryView = {
  state: 'available', hostName: HOST_NAME, executorId: EXECUTOR_ID, jobs: [],
  targets: [{ containerId: CONTAINER_ID, name: 'application', currentVersion: 'v1', startedAt: STARTED_AT, versions: ['v1', 'v2'] }],
};

enableAutoUnmount(afterEach);
beforeEach(() => {
  grants.clear();
  vi.resetAllMocks();
  api.readAgentDelivery.mockResolvedValue(INVENTORY);
  api.submitAgentDelivery.mockResolvedValue({ state: 'queued' });
});

function render() {
  const i18n = createI18n({ legacy: false, locale: 'en', missingWarn: false, fallbackWarn: false });
  return mount(AgentDeployment, { attachTo: document.body, global: { plugins: [i18n], stubs: { Teleport: true } } });
}

async function chooseUpgrade(wrapper: VueWrapper): Promise<void> {
  await wrapper.get('input[value="upgrade"]').setValue();
  await flushPromises();
}

async function chooseTarget(wrapper: VueWrapper): Promise<void> {
  await wrapper.get(HOST).setValue(EXECUTOR_ID);
  await wrapper.get(CONTAINER).setValue(CONTAINER_ID);
}

async function download(wrapper: VueWrapper, filename: string): Promise<string> {
  const url = 'blob:agent-setup';
  const create = vi.fn<(blob: Blob) => string>().mockReturnValue(url);
  const revoke = vi.fn();
  vi.stubGlobal('URL', class extends URL {
    static override createObjectURL = create;
    static override revokeObjectURL = revoke;
  });
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    expect(this.download).toBe(filename);
    expect(this.href).toBe(url);
  });
  try {
    await wrapper.get('.agent-setup button').trigger('click');
    expect(click).toHaveBeenCalledOnce();
    const blob = create.mock.calls[0]![0];
    const text = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = () => reject(reader.error);
      reader.readAsText(blob);
    });
    expect(wrapper.get('pre').text()).toBe(text.trim());
    await vi.waitFor(() => expect(revoke).toHaveBeenCalledExactlyOnceWith(url));
    return text;
  } finally {
    click.mockRestore();
    vi.unstubAllGlobals();
  }
}

describe('Agent 部署入口', () => {
  it('首次接入只展示和下载本地模板，不读库存、不调用下发接口', async () => {
    const wrapper = render();
    const vm = await download(wrapper, 'start-with-skywalking.sh');
    expect(vm).toContain('exec java "-javaagent:$agent_jar" "$@"');
    expect(vm).toContain('SW_AGENT_COLLECTOR_BACKEND_SERVICES');
    expect(vm).toContain('${JAVA_TOOL_OPTIONS-} ${JDK_JAVA_OPTIONS-} ${_JAVA_OPTIONS-}');
    expect(vm).toContain('for arg do');
    await wrapper.get('input[value="docker"]').setValue();
    const docker = await download(wrapper, 'skywalking-agent.compose.yaml');
    expect(docker).toContain('JAVA_TOOL_OPTIONS: "-javaagent:/skywalking/agent/current/skywalking-agent.jar"');
    expect(docker).toContain('read_only: true');
    expect(docker).toContain('create_host_path: false');
    expect([vm, docker].join('\n')).not.toMatch(/https?:\/\/|\bcurl\b|\bwget\b|password|token/i);
    expect(api.readAgentDelivery).not.toHaveBeenCalled();
    expect(api.submitAgentDelivery).not.toHaveBeenCalled();
  });

  it('手动选择真实宿主机、容器与新版本，确认后才提交原有签名请求字段', async () => {
    grants.add('agent-delivery:write');
    const wrapper = render();
    await chooseUpgrade(wrapper);
    expect(wrapper.get(HOST).text()).toContain(HOST_NAME);
    expect(wrapper.find(CONTAINER).exists()).toBe(false);
    await chooseTarget(wrapper);
    expect(wrapper.get(VERSION).text()).not.toContain('v1');
    await wrapper.get(VERSION).setValue('v2');
    await wrapper.get('form').trigger('submit');
    const dialog = wrapper.get('[role="dialog"]');
    for (const value of [HOST_NAME, 'application', CONTAINER_ID, 'v1', 'v2']) expect(dialog.text()).toContain(value);
    expect(wrapper.get('.agent-deployment__modes').attributes()).toHaveProperty('disabled');
    const cancel = dialog.findAll('button').find((button) => button.text() === 'Cancel');
    expect(document.activeElement).toBe(cancel!.element);
    await cancel!.trigger('click');
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
    await wrapper.get('form').trigger('submit');
    expect(api.submitAgentDelivery).not.toHaveBeenCalled();
    const confirm = wrapper.get('[role="dialog"]').findAll('button').find((button) => button.text() === 'Confirm and restart container');
    await confirm!.trigger('click');
    await flushPromises();
    expect(api.submitAgentDelivery).toHaveBeenCalledExactlyOnceWith({
      id: expect.any(String), executorId: EXECUTOR_ID, containerId: CONTAINER_ID, expectedVersion: 'v1',
      expectedStartedAt: STARTED_AT, version: 'v2',
    });
  });

  it('库存刷新后执行器已更换时清除宿主机及下游选择', async () => {
    grants.add('agent-delivery:write');
    const wrapper = render();
    await chooseUpgrade(wrapper);
    await chooseTarget(wrapper);
    await wrapper.get(VERSION).setValue('v2');
    api.readAgentDelivery.mockResolvedValue({ ...INVENTORY, executorId: 'bb9cbd98-1407-437b-9d41-8c462ebe2e9d' });
    await wrapper.get('.delivery__head button').trigger('click');
    await flushPromises();
    expect((wrapper.get(HOST).element as HTMLSelectElement).value).toBe('');
    expect(wrapper.find(CONTAINER).exists()).toBe(false);
    expect(wrapper.find(VERSION).exists()).toBe(false);
    expect(api.submitAgentDelivery).not.toHaveBeenCalled();
  });

  it('确认前刷新库存；相同容器和版本但启动时间不同也不能提交', async () => {
    grants.add('agent-delivery:write');
    const wrapper = render();
    await chooseUpgrade(wrapper);
    await chooseTarget(wrapper);
    await wrapper.get(VERSION).setValue('v2');
    await wrapper.get('form').trigger('submit');
    api.readAgentDelivery.mockResolvedValue({ ...INVENTORY,
      targets: INVENTORY.targets.map((target) => ({ ...target, startedAt: '2026-01-01T00:00:30Z' })),
    });
    const confirm = wrapper.get('[role="dialog"]').findAll('button').find((button) => button.text() === 'Confirm and restart container');
    await confirm!.trigger('click');
    await flushPromises();
    expect(api.readAgentDelivery).toHaveBeenCalledTimes(2);
    expect(api.submitAgentDelivery).not.toHaveBeenCalled();
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
    expect(wrapper.text()).toContain('Container or current version changed');
    expect((wrapper.get(VERSION).element as HTMLSelectElement).value).toBe('');
  });

  it('超过本地确认时限后关闭确认框并重新选择版本', async () => {
    grants.add('agent-delivery:write');
    const wrapper = render();
    await chooseUpgrade(wrapper);
    await chooseTarget(wrapper);
    await wrapper.get(VERSION).setValue('v2');
    vi.useFakeTimers();
    try {
      await wrapper.get('form').trigger('submit');
      expect(wrapper.find('[role="dialog"]').exists()).toBe(true);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
      expect(wrapper.text()).toContain('This confirmation expired.');
      expect((wrapper.get(VERSION).element as HTMLSelectElement).value).toBe('');
      expect(api.submitAgentDelivery).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it('没有写权限时可读宿主机及容器但不能选择批准版本', async () => {
    const wrapper = render();
    await chooseUpgrade(wrapper);
    await chooseTarget(wrapper);
    expect(wrapper.get('form').text()).toContain(CONTAINER_ID);
    expect(wrapper.find(VERSION).exists()).toBe(false);
    await wrapper.get('form').trigger('submit');
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
    expect(api.submitAgentDelivery).not.toHaveBeenCalled();
  });

  it('旧库存缺少宿主机名称时不提供虚构选项', async () => {
    grants.add('agent-delivery:write');
    api.readAgentDelivery.mockResolvedValue({ ...INVENTORY, hostName: undefined });
    const wrapper = render();
    await chooseUpgrade(wrapper);
    expect(wrapper.text()).toContain('The host executor did not report a host name.');
    expect(wrapper.find(HOST).exists()).toBe(false);
    expect(wrapper.find('form').exists()).toBe(false);
    expect(api.submitAgentDelivery).not.toHaveBeenCalled();
  });
});
