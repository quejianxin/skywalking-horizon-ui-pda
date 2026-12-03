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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import type { DiagnosisTask } from '@skywalking-horizon-ui/api-client';
import { BffApiError, bff } from '@/api/client';
import { i18n } from '@/i18n';
import DiagnosisInvestigationForm from './DiagnosisInvestigationForm.vue';

enableAutoUnmount(afterEach);
afterEach(() => vi.restoreAllMocks());

const TASK = { id: '3f7c1b2e-9d4a-4c8b-8f21-2a6d5e7c9b10' } as unknown as DiagnosisTask;

function render(canReadExternal = true) {
  return mount(DiagnosisInvestigationForm, { props: { canReadExternal, canReadOap: true }, global: { plugins: [i18n] } });
}

function field(w: ReturnType<typeof render>, label: string) {
  const match = w.findAll('label').find((item) => item.text().startsWith(label));
  if (!match) throw new Error(`label not found: ${label}`);
  return match.find('input, textarea');
}

async function fill(w: ReturnType<typeof render>, keywords: string, tags: string, question: string): Promise<void> {
  await field(w, 'Keywords (comma separated)').setValue(keywords);
  await field(w, 'Tags (one key=value per line)').setValue(tags);
  await field(w, 'What do you want to find out?').setValue(question);
}

beforeEach(() => {
  vi.spyOn(bff.diagnosisTasks, 'create').mockResolvedValue(TASK);
  vi.spyOn(bff.logSearch, 'sources').mockResolvedValue({ sources: [] });
});

describe('日志调查表单', () => {
  it('把关键词和标签解析成调查请求并沿用同一幂等键', async () => {
    const w = render();
    await fill(w, 'timeout, orderId，payment', 'env=prod\nregion=cn', '  为什么订单创建超时？ ');
    await w.get('input[value=cosmic-login]').setValue(true);
    await w.get('input[value=cosmic-schedule]').setValue(true);
    await w.find('form').trigger('submit');
    await flushPromises();
    const input = vi.mocked(bff.diagnosisTasks.create).mock.calls[0][0];
    expect(input).toMatchObject({
      mode: 'investigation',
      question: '为什么订单创建超时？', playbook: ['cosmic-login', 'cosmic-schedule'],
      search: {
        source: 'oap', keywords: ['timeout', 'orderId', 'payment'],
        tags: [{ key: 'env', value: 'prod' }, { key: 'region', value: 'cn' }],
      },
    });
    expect(input.requestId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(w.emitted('created')).toEqual([[TASK.id]]);
  });

  it('标签行格式错误时不发请求', async () => {
    const w = render();
    await fill(w, '', 'prod', 'why?');
    await w.find('form').trigger('submit');
    await flushPromises();
    expect(bff.diagnosisTasks.create).not.toHaveBeenCalled();
    expect(w.find('[role="alert"]').exists()).toBe(true);
  });

  it('缺少问题时提示而不是提交', async () => {
    const w = render();
    await fill(w, 'timeout', '', '   ');
    await w.find('form').trigger('submit');
    await flushPromises();
    expect(bff.diagnosisTasks.create).not.toHaveBeenCalled();
    expect(w.find('[role="alert"]').text()).toContain('Describe what you want to find out.');
  });

  it('没有跨层日志读取权限时展示服务端 403 文案', async () => {
    vi.mocked(bff.diagnosisTasks.create).mockRejectedValue(new BffApiError(403, 'forbidden', null));
    const w = render();
    await fill(w, 'timeout', '', 'why?');
    await w.find('form').trigger('submit');
    await flushPromises();
    expect(w.find('[role="alert"]').text()).toContain('requires read access');
  });

  it('未获外部授权时不提供 ES 选择或加载来源', () => {
    const w = render(false);
    expect(w.find('option[value=elasticsearch]').exists()).toBe(false);
    expect(bff.logSearch.sources).not.toHaveBeenCalled();
  });

  it('切换到 Elasticsearch 时加载数据源', async () => {
    vi.mocked(bff.logSearch.sources).mockResolvedValue({
      sources: [{ id: '3f7c1b2e-9d4a-4c8b-8f21-2a6d5e7c9b10', name: 'prod-logs', index: 'logs-*' }],
    });
    const w = render();
    await w.find('select').setValue('elasticsearch');
    await flushPromises();
    expect(bff.logSearch.sources).toHaveBeenCalledTimes(1);
    expect(w.findAll('select')[1].text()).toContain('prod-logs');
  });
});
