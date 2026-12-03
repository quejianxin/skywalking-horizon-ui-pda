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
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import type { LogIncident } from '@skywalking-horizon-ui/api-client';
import type { AlarmMessage } from '@/api/client';
import { i18n } from '@/i18n';
import AlarmsView from './AlarmsView.vue';

const permissions = vi.hoisted(() => ({ oap: true, external: true }));
vi.mock('@/state/auth', () => ({
  useAuthStore: () => ({
    hasVerb: (verb: string) => verb === 'incident:read' && permissions.external,
    hasVerbOnSomeLayer: (verb: string) => verb === 'alarms:read' && permissions.oap,
    layerLimited: () => false,
    layersFor: () => null,
  }),
}));

const NOW = Date.UTC(2026, 0, 12, 3);
const CURSOR = 'a-real-cursor-shape_1';
const OAP_PATH = '/api/alarms';
const EXTERNAL_PATH = '/api/log-incidents';
const DEFAULT_PAGE = { id: 'default', title: null, pinnedLayers: ['GENERAL'], defaultWindowMs: 1_200_000, hiddenPins: 0 };
const NAMED_PAGE = { ...DEFAULT_PAGE, id: 'ops', title: 'On call' };
const SCREEN = { template: '<div />' };

function nativeAlarm(id: string): AlarmMessage {
  return {
    id, startTime: NOW - 60_000, recoveryTime: null,
    name: id, scope: 'Service', message: `OAP: ${id}`, tags: [],
    snapshot: { expression: 'service_cpm', metrics: [] },
    layerKeys: ['GENERAL'], layerKey: 'GENERAL', owners: [{ layer: 'GENERAL', group: '' }],
  };
}

function externalIncident(id: string): LogIncident {
  return {
    id, ruleId: 'rule', ruleName: `ES: ${id}`, ruleVersion: 3,
    fingerprint: id, environment: 'prod', groupKey: 'orders', groupLabels: { service: 'orders' },
    severity: 'P2', status: 'FIRING', dataQuality: 'partial', openedAt: NOW - 60_000,
    lastSeenAt: NOW - 30_000, lastEvalEndMs: NOW - 30_000, closedAt: null,
    ack: null, silenceUntilMs: null, value: 3, sampleCount: 3,
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function nativePage(query: URLSearchParams): Response {
  const pageNum = Number(query.get('pageNum'));
  const pageSize = Number(query.get('pageSize'));
  const msgs = pageNum === 1
    ? Array.from({ length: pageSize }, (_, i) => nativeAlarm(`first-${i}`))
    : [nativeAlarm('second')];
  return json({ pageNum, pageSize, msgs, returned: msgs.length, truncated: pageNum === 1, generatedAt: NOW });
}

function externalPage(query: URLSearchParams): Response {
  const isFirst = !query.has('after');
  return json({
    incidents: [externalIncident(isFirst ? 'first-incident' : 'second-incident')],
    nextBeforeOpenedAt: null,
    nextCursor: isFirst ? CURSOR : null,
  });
}

let requests: URL[];
let wrapper: VueWrapper | undefined;
let queryClient: QueryClient | undefined;

async function mountPage(options: { url?: string; pageId?: string; failExternal?: boolean } = {}) {
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/alarms/:pageId?', component: SCREEN },
    { path: '/operate/log-incidents/:id?', name: 'log-incidents', component: SCREEN },
  ] });
  await router.push(options.url ?? '/alarms');
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    const url = new URL(input, 'http://ui');
    requests.push(url);
    switch (url.pathname) {
      case OAP_PATH: return nativePage(url.searchParams);
      case EXTERNAL_PATH: return options.failExternal
        ? json({ error: 'incident_store_unavailable', message: 'Incident store unavailable' }, 503)
        : externalPage(url.searchParams);
      case '/api/alarms/pages': return json({ unreachable: false, default: DEFAULT_PAGE, pages: [NAMED_PAGE] });
      case '/api/oap/info': return json({ reachable: true, capabilities: { queryAlarms: true } });
      case '/api/menu': return json({ layers: [], oap: { reachable: true } });
      default: return json({});
    }
  }));
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const page = mount(AlarmsView, {
    props: { pageId: options.pageId },
    global: {
      plugins: [router, i18n, [VueQueryPlugin, { queryClient }]],
      stubs: { AlarmsTimeline: true, AlarmDetailPanel: true },
    },
  });
  wrapper = page;
  await flushPromises();
  return { page, router };
}

const reads = (path: string) => requests.filter((url) => url.pathname === path).map((url) => url.searchParams);

async function nextPage(page: VueWrapper, section: string): Promise<void> {
  await page.get(`${section} button:last-child`).trigger('click');
  await flushPromises();
}

beforeEach(() => {
  permissions.oap = true;
  permissions.external = true;
  requests = [];
  vi.spyOn(Date, 'now').mockReturnValue(NOW);
});

afterEach(() => {
  wrapper?.unmount();
  queryClient?.clear();
  wrapper = undefined;
  queryClient = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('统一告警来源', () => {
  it('同页展示，分别请求外部游标和 OAP 实际下一页，不推断总页数', async () => {
    const { page } = await mountPage();
    expect(page.get('.ax__native').text()).toContain('OAP: first-0');
    expect(page.get('.external-incidents a').attributes('href')).toBe('/operate/log-incidents/first-incident');
    expect(page.get('.external-incidents').text()).toContain('Partial');
    expect(page.get('.external-incidents').text()).toContain('Firing');
    expect(reads(OAP_PATH)).toHaveLength(1);
    expect(reads(EXTERNAL_PATH)).toHaveLength(1);
    expect(reads(EXTERNAL_PATH)[0]?.get('fromMs')).toBe(reads(OAP_PATH)[0]?.get('startTime'));
    expect(reads(EXTERNAL_PATH)[0]?.get('toMs')).toBe(reads(OAP_PATH)[0]?.get('endTime'));

    await nextPage(page, '.external-incidents__pager');
    expect(reads(EXTERNAL_PATH).at(-1)?.get('after')).toBe(CURSOR);
    expect(page.get('.external-incidents a').attributes('href')).toBe('/operate/log-incidents/second-incident');
    expect(reads(OAP_PATH)).toHaveLength(1);

    await nextPage(page, '.ax__pager');
    expect(reads(OAP_PATH).map((q) => q.get('pageNum'))).toEqual(['1', '2']);
    expect(reads(OAP_PATH)[1]?.get('pageSize')).toBe(reads(OAP_PATH)[0]?.get('pageSize'));
    expect(page.get('.ax__row-msg').text()).toBe('OAP: second');
    expect(page.get('.ax__pager').text()).toContain('Page 2');
    expect(page.get('.ax__pager button:last-child').attributes('disabled')).toBeDefined();
    expect(reads(EXTERNAL_PATH)).toHaveLength(2);

    await page.get('.external-incidents__pager button:first-child').trigger('click');
    await flushPromises();
    expect(page.get('.external-incidents a').attributes('href')).toBe('/operate/log-incidents/first-incident');
    expect(page.get('.ax__row-msg').text()).toBe('OAP: second');
  });

  it('共享时间窗变化会重置各来源分页；外部状态筛选只重置外部游标', async () => {
    const { page } = await mountPage();
    await nextPage(page, '.external-incidents__pager');
    await nextPage(page, '.ax__pager');
    await page.get('.external-incidents__filter select').setValue('closed');
    await flushPromises();
    expect(reads(EXTERNAL_PATH).at(-1)?.get('status')).toBe('closed');
    expect(reads(EXTERNAL_PATH).at(-1)?.has('after')).toBe(false);
    expect(reads(OAP_PATH)).toHaveLength(2);

    await nextPage(page, '.external-incidents__pager');
    await page.findAll('.ax__window-btn').find((button) => button.text() === '2h')!.trigger('click');
    await flushPromises();
    expect(reads(OAP_PATH).at(-1)?.get('pageNum')).toBe('1');
    expect(reads(EXTERNAL_PATH).at(-1)?.has('after')).toBe(false);
    expect(reads(EXTERNAL_PATH).at(-1)?.get('fromMs')).toBe(reads(OAP_PATH).at(-1)?.get('startTime'));
    expect(Number(reads(EXTERNAL_PATH).at(-1)?.get('fromMs'))).toBe(NOW - 2 * 60 * 60_000);
  });

  it('保留链接中的来源选择，未选中的来源不读取列表', async () => {
    const { page, router } = await mountPage({ url: '/alarms?source=external-es&layer=GENERAL' });
    expect(page.find('.ax__native').exists()).toBe(false);
    expect(reads(OAP_PATH)).toHaveLength(0);
    expect(reads(EXTERNAL_PATH)).toHaveLength(1);
    await page.get('.ax__source select').setValue('oap');
    await flushPromises();
    expect(page.find('.external-incidents').exists()).toBe(false);
    expect(reads(OAP_PATH)).toHaveLength(1);
    expect(reads(EXTERNAL_PATH)).toHaveLength(1);
    expect(router.currentRoute.value.query).toEqual({ source: 'oap', layer: 'GENERAL' });
  });

  it('只有 incident:read 时不请求原生告警列表或配置', async () => {
    permissions.oap = false;
    const { page } = await mountPage({ url: '/alarms?source=oap' });
    expect(page.find('.ax__source').exists()).toBe(false);
    expect(page.find('.ax__native').exists()).toBe(false);
    expect(page.find('.external-incidents').exists()).toBe(true);
    expect(reads(OAP_PATH)).toHaveLength(0);
    expect(reads('/api/alarms/pages')).toHaveLength(0);
    expect(reads('/api/configs/settings')).toHaveLength(0);
  });

  it.each([{ case: '无事件读取权限', external: false }, { case: '命名告警页', pageId: 'ops', external: true }])(
    '$case 只读取 OAP', async ({ external, pageId }) => {
      permissions.external = external;
      const { page } = await mountPage({ url: pageId ? '/alarms/ops?source=external-es' : '/alarms?source=external-es', pageId });
      expect(page.find('.ax__source').exists()).toBe(false);
      expect(page.find('.external-incidents').exists()).toBe(false);
      expect(reads(EXTERNAL_PATH)).toHaveLength(0);
      expect(reads(OAP_PATH)[0]?.get('page')).toBe(pageId ?? null);
    },
  );

  it('外部读取失败时提示故障，OAP 告警仍保留', async () => {
    const { page } = await mountPage({ failExternal: true });
    expect(page.get('.external-incidents [role="alert"]').text()).toContain('Incident store unavailable');
    expect(page.get('.external-incidents').text()).not.toContain('No external log incidents');
    expect(page.get('.ax__native').text()).toContain('OAP: first-0');
  });
});
