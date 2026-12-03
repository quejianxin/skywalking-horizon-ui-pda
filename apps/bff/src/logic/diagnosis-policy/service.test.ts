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
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import type { AiSettingsView } from '../../ai/settings.js';
import { DiagnosisPolicyService } from './service.js';

const view: AiSettingsView = {
  enabled: true, provider: 'openai-compatible', model: 'test-model', baseUrl: 'https://model.invalid/v1',
  region: '', hasApiKey: true, ready: true, writable: true, source: 'settings-file',
  approvedBaseUrls: ['https://model.invalid/v1'], approvedRegions: [],
};
const services: DiagnosisPolicyService[] = [];
function createService(limits = {}) {
  const service = new DiagnosisPolicyService({ filePath: ':memory:', settings: { view: () => view }, limits, now: () => 1_700_000_000_000 });
  services.push(service);
  return service;
}
afterEach(() => { services.splice(0).forEach((service) => service.close()); });

describe('诊断策略治理', () => {
  it('没有已验证的模型设置代际时拒绝申请并保留规则执行', async () => {
    const service = createService();
    expect(service.overview().canRequestModel).toBe(false);
    expect(() => service.submit('requester', { mode: 'approved-model', baseVersion: 0 }))
      .toThrow(expect.objectContaining({ code: 'saved-model-unavailable' }));
    expect(service.audit({ action: 'policy.submit', result: 'denied' })).toHaveLength(1);
    const ref = { actor: 'requester', runId: randomUUID() };
    service.freezeRun(ref);
    expect(service.startRun(ref)).toBe('started');
    expect(await service.invokeModel(ref, ['R-DB-SLOW'])).toEqual({ status: 'rules-only' });
  });

  it('拒绝自批和过期申请，设置轮换后冻结任务也不得继续出站', async () => {
    let revision = randomUUID();
    const service = new DiagnosisPolicyService({
      filePath: ':memory:', settings: { view: () => view },
      modelAdapter: { revision: () => revision, prepare: () => () => Promise.resolve('R-DB-SLOW') },
    });
    services.push(service);
    const first = service.submit('alice', { mode: 'approved-model', baseVersion: 0 });
    const approval = { decision: 'approve', reason: 'configuration-verified' } as const;
    expect(() => service.decide({ actor: 'alice', runId: first.id }, approval))
      .toThrow(expect.objectContaining({ code: 'policy-conflict' }));
    revision = randomUUID();
    expect(() => service.decide({ actor: 'bob', runId: first.id }, approval))
      .toThrow(expect.objectContaining({ code: 'model-config-changed' }));
    const second = service.submit('alice', { mode: 'approved-model', baseVersion: 0 });
    service.decide({ actor: 'bob', runId: second.id }, approval);
    const ref = { actor: 'alice', runId: randomUUID() };
    service.freezeRun(ref);
    service.startRun(ref);
    revision = randomUUID();
    expect(await service.invokeModel(ref, ['R-DB-SLOW'])).toEqual({ status: 'model-config-changed' });
    expect(service.quota('alice').modelCallsUsed).toBe(0);
    service.revoke({ actor: 'bob', runId: second.id }, { reason: 'configuration-withdrawn' });
    expect(await service.invokeModel(ref, ['R-DB-SLOW'])).toEqual({ status: 'model-revoked' });
  });

  it('策略版本、冻结运行、配额与审计均按实际执行记录', () => {
    const service = createService({ runsPerDay: 1 });
    const first = service.submit('alice', { mode: 'rules-only', baseVersion: 0 });
    const stale = service.submit('alice', { mode: 'rules-only', baseVersion: 0 });
    service.decide({ actor: 'bob', runId: first.id }, { decision: 'approve', reason: 'rules-only-required' });
    expect(() => service.decide({ actor: 'bob', runId: stale.id }, { decision: 'approve', reason: 'rules-only-required' })).toThrow();
    const one = { actor: 'alice', runId: randomUUID() };
    const two = { actor: 'alice', runId: randomUUID() };
    expect(service.freezeRun(one).policyVersion).toBe(1);
    service.freezeRun(two);
    expect(service.startRun(one)).toBe('started');
    expect(service.startRun(one)).toBe('already-started');
    expect(service.startRun(two)).toBe('quota-exhausted');
    expect(service.quota('alice')).toMatchObject({ runsUsed: 1, modelCallsUsed: 0 });
    expect(service.quotaAll()).toMatchObject({ totalScopes: 1, totalRuns: 1, totalModelCalls: 0 });
    expect(service.runs('bob')).toEqual([]);
    expect(service.audit({ action: 'run.start', result: 'denied' })).toHaveLength(1);
  });

  it('模型调用只走注入的本地假适配器并受共享单飞限制', async () => {
    let finish!: (value: string) => void;
    const deferred = new Promise<string>((resolve) => { finish = resolve; });
    const service = new DiagnosisPolicyService({
      filePath: ':memory:', settings: { view: () => view }, now: () => 1_700_000_000_000,
      modelAdapter: { revision: () => 'a64b2462-d5a9-4267-9b44-d222348511ab', prepare: () => () => deferred },
    });
    services.push(service);
    const request = service.submit('alice', { mode: 'approved-model', baseVersion: 0 });
    service.decide({ actor: 'bob', runId: request.id }, { decision: 'approve', reason: 'configuration-verified' });
    const first = { actor: 'alice', runId: randomUUID() };
    const second = { actor: 'bob', runId: randomUUID() };
    service.freezeRun(first); service.freezeRun(second);
    service.startRun(first); service.startRun(second);
    const pending = service.invokeModel(first, ['R-DB-SLOW']);
    expect(await service.invokeModel(second, ['R-DB-SLOW'])).toEqual({ status: 'call-in-progress' });
    finish('local result');
    expect(await pending).toEqual({ status: 'completed', summary: 'local result' });
  });

  it('工具仅接受允许的规则，黄金样本仅在本地运行', () => {
    const service = createService();
    expect(service.runTool('alice', { toolId: 'rules.summary', params: { ruleId: 'R-DB-SLOW' } })).toMatchObject({ ruleId: 'R-DB-SLOW' });
    expect(() => service.runTool('alice', { toolId: 'other', params: {} })).toThrow();
    const result = service.evaluate('alice');
    expect(result.total).toBe(5);
    expect(result.passed).toBe(result.total);
    expect(service.audit({ action: 'tool.run', result: 'denied' })).toHaveLength(1);
  });
});
