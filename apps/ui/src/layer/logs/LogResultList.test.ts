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

import { enableAutoUnmount, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import type { EsLogRow } from '@/api/client';
import { i18n } from '@/i18n';
import { useLogOpenMode } from '@/render/widgets/useLogOpenMode';
import LogResultList from './LogResultList.vue';

const TRACE_ID = 'workflow-trace';
const LOG_REFERENCE = 'example-reference';

function log(index: string, over: Partial<EsLogRow> = {}): EsLogRow {
  return {
    id: 'same-id', index, timestamp: null, service: 'app::orders', traceId: TRACE_ID,
    diagnosisRef: LOG_REFERENCE, level: 'ERROR', message: 'Request timed out',
    fields: { attributes: { retry: false }, response: null },
    ...over,
  };
}

function mountList(logs: EsLogRow[], canReadTraces = true) {
  return mount(LogResultList, {
    props: { logs, canReadTraces },
    attachTo: document.body,
    global: { plugins: [i18n], stubs: { LogDiagnosisActions: true } },
  });
}

enableAutoUnmount(afterEach);
afterEach(() => { useLogOpenMode().value = 'inline'; });

describe('Elasticsearch 日志结果', () => {
  it('使用原生日志流独立展开不同索引的同 ID 日志并保留原始字段', async () => {
    const wrapper = mountList([log('logs-a'), log('logs-b', { message: '', diagnosisRef: undefined })]);
    const rows = wrapper.findAll('.lg-row');
    expect(rows[0].get('.lg-time').text()).toBe('—');
    expect(rows[0].get('.lg-svc').text()).toBe('app::orders');
    expect(rows[0].find('.lg-svc-group').exists()).toBe(false);
    expect(rows[1].text()).toContain('(no message field)');

    await rows[0].trigger('keydown', { key: 'Enter' });
    await rows[1].trigger('click');
    expect(wrapper.findAll('.lg-expand')).toHaveLength(2);
    const expanded = wrapper.findAll('.lg-expand')[0];
    expect(expanded.get('.lg-expand-tags').text()).toContain('attributes={"retry":false}');
    expect(expanded.get('.lg-expand-tags').text()).toContain('response=null');
    const actions = expanded.get('log-diagnosis-actions-stub');
    expect(actions.attributes('reference')).toBe(LOG_REFERENCE);
    await actions.trigger('click');
    expect(wrapper.findAll('.lg-expand')).toHaveLength(2);
  });

  it('复用弹窗和 Trace 入口，遵守权限并在换页时关闭', async () => {
    const wrapper = mountList([log('logs-a')]);
    await wrapper.get('.lg-trace').trigger('click');
    expect(wrapper.emitted('open-trace')).toEqual([[TRACE_ID, null]]);
    expect(wrapper.find('.lg-expand').exists()).toBe(false);

    await wrapper.get('button[title="Open a clicked log in a popout"]').trigger('click');
    await wrapper.get('.lg-row').trigger('click');
    expect(document.querySelector('.ld-time')?.textContent).toBe('—');
    expect(document.querySelector('.ld-tag-tbl')?.textContent).toContain('{"retry":false}');
    expect(document.querySelector('log-diagnosis-actions-stub')?.getAttribute('reference')).toBe(LOG_REFERENCE);
    document.querySelector<HTMLButtonElement>('.ld-ctrls button:last-child')?.click();
    expect(wrapper.emitted('open-trace')).toEqual([[TRACE_ID, null], [TRACE_ID, null]]);

    await wrapper.setProps({ canReadTraces: false });
    expect(wrapper.find('.lg-trace').exists()).toBe(false);
    expect(document.querySelectorAll('.ld-ctrls button')).toHaveLength(1);
    await wrapper.setProps({ logs: [log('logs-b')] });
    expect(document.querySelector('.ld')).toBeNull();
  });
});
