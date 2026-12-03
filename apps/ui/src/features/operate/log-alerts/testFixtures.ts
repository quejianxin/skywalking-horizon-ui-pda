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

import type { LogIncidentDetail, LogRuleDetail, LogRuleEngineStatus, LogRuleVersion } from '@skywalking-horizon-ui/api-client';
import { createPinia } from 'pinia';
import { flushPromises, mount, type DOMWrapper } from '@vue/test-utils';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import { vi } from 'vitest';
import { i18n } from '@/i18n';
import { useAuthStore } from '@/state/auth';
import LogIncidentsView from './LogIncidentsView.vue';
import LogRulesView from './LogRulesView.vue';
import { newDraft } from './ruleDraft';

export const RULE_ID = 'dbc3b398-cbba-4c36-8552-0691e88da8d9';
export const INCIDENT_ID = 'a76af255-2c13-4f54-aa55-4ee2366f9cc8';
export const SOURCE_ID = 'cfda7c13-d209-429b-a31f-eedfcca5a068';
export const EVENT_TIME = 1_700_000_000_000;
export const RULE_PATH = `/api/log-rules/${RULE_ID}`;
export const INCIDENT_PATH = `/api/log-incidents/${INCIDENT_ID}`;
export const INC_DETAIL = `/operate/log-incidents/${INCIDENT_ID}`;
export const RULE_DETAIL = `/operate/log-rules/${RULE_ID}`;
export const RULES_VIEW = '/operate/log-rules';
export const INCIDENTS_VIEW = '/operate/log-incidents';

export const ENGINE: LogRuleEngineStatus = {
  enabled: true, sources: [{ id: SOURCE_ID, name: 'Application logs' }], channels: [{ id: 'on-call' }],
  engine: { running: true, lastTickAt: EVENT_TIME, lastError: null, pendingNotifications: 3, failedNotifications: 2 },
};
export const SPEC = { ...newDraft(SOURCE_ID), name: 'Gateway latency', environment: 'prod', query: 'level:ERROR' };
export const RULE: LogRuleDetail = {
  summary: {
    id: RULE_ID, name: SPEC.name, description: '', enabled: true, activeVersion: 1, draftVersion: 2,
    sourceId: SOURCE_ID, environment: SPEC.environment, severity: SPEC.severity, updatedAt: EVENT_TIME, updatedBy: 'operator',
    lastEvalEnd: EVENT_TIME, lastStatus: 'FIRING', lastDataQuality: 'partial', openIncidents: 1,
  },
  active: SPEC, draft: { ...SPEC, query: 'service:gateway' }, draftHash: 'draft-sha256', disabledReason: null,
};
export const RULE_VERSION: LogRuleVersion = {
  version: 1, spec: SPEC, hash: 'version-sha256', publishedAt: EVENT_TIME, publishedBy: 'operator', note: 'First release',
};
export const INCIDENT: LogIncidentDetail = {
  hasFired: true,
  incident: {
    id: INCIDENT_ID, ruleId: RULE_ID, ruleName: SPEC.name, ruleVersion: 1, fingerprint: 'fingerprint', environment: SPEC.environment,
    groupKey: 'service:gateway', groupLabels: { service: 'gateway' }, status: 'FIRING', severity: 'P3', openedAt: EVENT_TIME,
    lastSeenAt: EVENT_TIME, closedAt: null, ack: null, silenceUntilMs: null, value: 7, sampleCount: 7, dataQuality: 'partial', lastEvalEndMs: EVENT_TIME,
  },
  transitions: [{ type: 'FIRING', atMs: EVENT_TIME, evalEndMs: EVENT_TIME, value: 7, note: 'Exceeded threshold' }], ruleUrl: RULE_DETAIL,
};

type WireRequest = { url: URL; method: string; init: RequestInit | undefined };
export function mockRequests(handle: (request: WireRequest) => Response | Promise<Response>) {
  const request = vi.fn((input: string | URL, init?: RequestInit) => handle({
    url: new URL(input, 'http://example.test'), method: init?.method ?? 'GET', init,
  }));
  vi.stubGlobal('fetch', request);
  return request;
}

export function rulesRead(request: WireRequest): Response {
  const { method, url } = request;
  if (method === 'GET' && url.pathname === '/api/log-rules') return Response.json({ writable: true, rules: [RULE.summary] });
  if (method === 'GET' && url.pathname === '/api/log-rules/channels') return Response.json(ENGINE);
  if (method === 'GET' && url.pathname === RULE_PATH) return Response.json(RULE);
  if (method === 'GET' && url.pathname === `${RULE_PATH}/versions`) return Response.json({ versions: [RULE_VERSION] });
  if (method === 'GET' && url.pathname === `${RULE_PATH}/evaluations`) {
    return Response.json({ evaluations: [
      { ruleId: RULE_ID, version: 1, groupKey: 'service:gateway', groupLabels: { service: 'gateway' }, evalEndMs: EVENT_TIME,
        status: 'FIRING', value: null, denominator: null, sampleCount: 0, dataQuality: 'partial', note: 'Shard failed' },
    ], nextCursor: null });
  }
  throw new Error(`Unexpected request ${method} ${url.pathname}`);
}

export async function mountAlertPage(path: string, verbs: string[]) {
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { name: 'log-rules', path: '/operate/log-rules/:id?', component: LogRulesView },
    { name: 'log-incidents', path: '/operate/log-incidents/:id?', component: LogIncidentsView },
    { name: 'diagnosis-tasks', path: '/operate/diagnosis-tasks', component: { template: '<main />' } },
  ] });
  const pinia = createPinia();
  const auth = useAuthStore(pinia);
  auth.user = { username: 'operator', roles: [], verbs };
  await router.push(path);
  const wrapper = mount(RouterView, { global: { plugins: [router, pinia, i18n], stubs: { Teleport: true } } });
  await flushPromises();
  return { wrapper, router, auth };
}

export function action(wrapper: { findAll: (selector: string) => DOMWrapper<Element>[] }, text: string) {
  const button = wrapper.findAll('button').find((candidate) => candidate.text() === text);
  if (!button) throw new Error(`Button not found: ${text}`);
  return button;
}
