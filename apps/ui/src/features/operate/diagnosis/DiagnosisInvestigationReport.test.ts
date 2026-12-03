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

import { afterEach, describe, expect, it } from 'vitest';
import { enableAutoUnmount, mount } from '@vue/test-utils';
import type { LogInvestigationReport } from '@skywalking-horizon-ui/api-client';
import { i18n } from '@/i18n';
import DiagnosisInvestigationReport from './DiagnosisInvestigationReport.vue';

enableAutoUnmount(afterEach);

const START = Date.UTC(2026, 11, 1, 10);
const MINUTE = 60_000;

const REPORT: LogInvestigationReport = {
  source: { kind: 'oap', stage: 'default' },
  scopeRef: 'oap:default',
  window: { startMs: START, endMs: START + 30 * MINUTE },
  intent: ['timeout'],
  stop: 'query-limit',
  steps: [
    {
      startMs: START, endMs: START + 30 * MINUTE, reason: 'initial',
      query: { keywords: ['timeout', 'orderId'], tags: [{ key: 'env', value: 'prod' }] },
      status: 'partial', total: null,
      evidence: [{
        key: 'oap:1', timestamp: START + MINUTE, relation: 'search-match',
        service: 'orders', instance: 'orders-1', logger: 'com.acme.Checkout',
        exception: 'PaymentTimeoutException', level: 'error', signals: ['timeout'],
        locator: { kind: 'oap', serviceId: 'svc-orders', instanceId: 'svc-orders-1', traceId: 'trace-1' },
      }],
    },
    {
      startMs: START, endMs: START + 30 * MINUTE, reason: 'exact-trace',
      query: { traceId: 'trace-1' }, status: 'unavailable', total: null, evidence: [],
    },
  ],
};

function render(report: LogInvestigationReport = REPORT) {
  return mount(DiagnosisInvestigationReport, { props: { report }, global: { plugins: [i18n] } });
}

describe('调查报告', () => {
  it('展示来源、时间窗、意图与停止原因', () => {
    const text = render().text();
    expect(text).toContain('OAP · default stage');
    expect(text).toContain('timeout');
    expect(text).toContain('The query budget for this investigation is exhausted.');
    expect(text).toContain('missing evidence is not proof of absence');
  });

  it('逐步列出查询摘要、状态与证据定位', () => {
    const w = render();
    const steps = w.findAll('.inv-step');
    expect(steps).toHaveLength(2);
    expect(steps[0].text()).toContain('Initial search');
    expect(steps[0].text()).toContain('Partial');
    expect(steps[0].text()).toContain('timeout, orderId');
    expect(steps[0].text()).toContain('env=prod');
    expect(steps[0].text()).toContain('Only the first page of results is shown.');
    expect(steps[0].text()).toContain('svc-orders · svc-orders-1 · trace-1');
    expect(steps[0].text()).toContain('Matched the query');
    expect(steps[1].text()).toContain('Trace ID follow-up');
    expect(steps[1].text()).toContain('Unavailable');
    expect(steps[1].text()).toContain('Nothing was read from the source.');
    expect(steps[1].find('table').exists()).toBe(false);
  });

  it('证据引文跳回实际查询中的证据，缺失时明确保持未知', () => {
    const w = render({ ...REPORT, assessment: {
      playbookId: 'cosmic-login', version: 1, status: 'inconclusive',
      supportEvidenceIds: ['oap:1'], contradictEvidenceIds: [], nextCheck: '核对会话参数',
    }, additionalAssessments: [{ playbookId: 'cosmic-schedule', version: 1, status: 'contradicted',
      supportEvidenceIds: [], contradictEvidenceIds: ['oap:1'], nextCheck: '核对调度记录',
    }] });
    const anchor = w.find('a');
    expect(w.text()).toContain('Insufficient or conflicting evidence');
    expect(w.text()).toContain('Cosmic scheduled jobs');
    expect(w.text()).toContain('Contrary evidence observed');
    expect(w.text()).toContain('Playbook findings do not establish a root cause.');
    expect(anchor.text()).toBe('oap:1');
    expect(w.element.querySelector(`[id="${anchor.attributes('href')?.slice(1)}"]`)?.textContent).toBe('oap:1');
  });

  it('不展示日志正文，只提示用定位信息回查原始记录', () => {
    const text = render().text();
    expect(text).not.toContain('message');
    expect(text).toContain('The report keeps the evidence fields but not the full log text.');
  });
});
