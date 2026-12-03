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

import { mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import { describe, expect, it } from 'vitest';
import type { NativeSpan } from '@skywalking-horizon-ui/api-client';
import NativeTraceStatsView from './NativeTraceStatsView.vue';
import { groupNativeTraceStats } from './nativeTraceStats';
import { analyzeNativeTraceTiming } from './nativeTraceTiming';

const TRACE_ID = 'trace-test';
const SEGMENT_ID = 'segment-local';
const PARENT_NAME = 'GET /checkout';
const CHILD_NAME = 'load basket';
const CROSS_THREAD = 'CROSS_THREAD';
const CROSS_PROCESS = 'CROSS_PROCESS';

function span(spanId: number, parentSpanId: number, startTime: number, endTime: number, fields: Partial<NativeSpan> = {}): NativeSpan {
  return Object.freeze({
    traceId: TRACE_ID, segmentId: SEGMENT_ID, spanId, parentSpanId, startTime, endTime,
    refs: [], serviceCode: 'checkout', serviceInstanceName: 'instance-a', endpointName: `op ${spanId}`,
    type: 'Local', peer: '', component: '', isError: false, layer: '', tags: [], logs: [], attachedEvents: [],
    ...fields,
  });
}

function refToParent(type: string): NativeSpan['refs'][number] {
  return { traceId: TRACE_ID, parentSegmentId: SEGMENT_ID, parentSpanId: 0, type };
}

function forkedTrace(): NativeSpan[] {
  return [
    span(0, -1, 100, 200, { endpointName: PARENT_NAME }),
    span(2, 0, 130, 165, { endpointName: CHILD_NAME }),
    span(3, 0, 140, 155, { endpointName: CHILD_NAME }),
    span(1, 0, 110, 150, { endpointName: CHILD_NAME }),
    span(4, 0, 170, 190, { endpointName: 'render result' }),
    span(5, 1, 120, 135),
  ];
}

function boundaryTrace(): NativeSpan[] {
  const threadRef = refToParent(CROSS_THREAD);
  return [
    span(0, -1, 100, 200, { endpointName: PARENT_NAME }),
    span(1, 0, 120, 155, { endpointName: CHILD_NAME }),
    span(0, -1, 120, 180, { segmentId: 'segment-thread', refs: [threadRef, threadRef] }),
    span(0, -1, 90, 130, { segmentId: 'segment-rpc', serviceCode: 'remote', refs: [refToParent(CROSS_PROCESS)] }),
  ];
}

function mountStats(spans: NativeSpan[], focusService?: string) {
  const i18n = createI18n({ legacy: false, locale: 'en', missingWarn: false, fallbackWarn: false, fallbackFormat: true });
  return mount(NativeTraceStatsView, { props: { spans, focusService }, global: { plugins: [i18n] } });
}

describe('原生 Span 耗时', () => {
  it('交叉与三重重叠只扣除子区间并集，关键路径只归因给可证的部分', () => {
    const { rows, criticalPath } = analyzeNativeTraceTiming(forkedTrace());

    expect(rows[0]).toMatchObject({ inclusiveMs: 100, exclusiveMs: 25, overlapMs: 25 });
    expect(rows[3]).toMatchObject({ inclusiveMs: 40, exclusiveMs: 25, overlapMs: 0 });
    expect(criticalPath).toEqual({ knownMs: 45, unresolvedMs: 55, byIndex: new Map([[0, 25], [4, 20]]) });
  });

  it('串行、首尾相接和零时长区间不重叠，关键路径总时长等于根 Span 时长', () => {
    const { rows, criticalPath } = analyzeNativeTraceTiming([
      span(0, -1, 100, 200),
      span(1, 0, 110, 150),
      span(2, 0, 150, 180),
      span(3, 2, 155, 165),
      span(4, 0, 140, 140),
    ]);

    expect(rows.map((row) => row.exclusiveMs)).toEqual([30, 40, 20, 10, 0]);
    expect(rows.every((row) => row.overlapMs === 0)).toBe(true);
    expect(criticalPath).toEqual({ knownMs: 100, unresolvedMs: 0, byIndex: new Map([[0, 30], [1, 40], [2, 20], [3, 10]]) });
  });

  it.each([
    { start: 170, end: 160, inclusiveMs: null },
    { start: NaN, end: 160, inclusiveMs: null },
    { start: 170, end: Infinity, inclusiveMs: null },
    { start: 90, end: 130, inclusiveMs: 40 },
    { start: 185, end: 205, inclusiveMs: 20 },
  ])('本地异常时间 $start 至 $end 时不声称自身耗时已知', ({ start, end, inclusiveMs }) => {
    const { rows, criticalPath } = analyzeNativeTraceTiming([span(0, -1, 100, 200), span(1, 0, start, end)]);

    expect(rows[0]).toMatchObject({ inclusiveMs: 100, exclusiveMs: null, overlapMs: null });
    expect(rows[1]).toMatchObject({ inclusiveMs, exclusiveMs: null, overlapMs: null });
    expect(rows.map((row) => [...row.issues])).toEqual([['invalidTime'], ['invalidTime']]);
    expect(criticalPath).toBeNull();
  });

  it('跨线程耗时独立，跨进程原始时钟逆序仅告警；两类引用均不扣减父时间', () => {
    const { rows, criticalPath } = analyzeNativeTraceTiming(boundaryTrace());

    expect(rows[0]).toMatchObject({ exclusiveMs: 65, overlapMs: 0, issues: new Set(['async', 'crossClock']) });
    expect(rows[0].asyncMs).toBeUndefined();
    expect(rows[2]).toMatchObject({ inclusiveMs: 60, exclusiveMs: 60, asyncMs: 60, issues: new Set(['async']) });
    expect(rows[3]).toMatchObject({ inclusiveMs: 40, exclusiveMs: 40, issues: new Set(['crossClock', 'clockOrder']) });
    expect(criticalPath).toBeNull();
  });

  it('同一父子对同时有本地父 ID 和跨线程引用时，不把该边当作同步边', () => {
    const { rows } = analyzeNativeTraceTiming([
      span(0, -1, 100, 200),
      span(1, 0, 115, 150, { refs: [refToParent(CROSS_THREAD)] }),
    ]);

    expect(rows[0].exclusiveMs).toBe(100);
    expect(rows[1].asyncMs).toBe(35);
  });

  it('缺失父节点时不按时间包含猜父子，也不能证明 Trace 关键路径', () => {
    const { rows, criticalPath } = analyzeNativeTraceTiming([span(0, -1, 100, 200), span(1, 9, 130, 160)]);

    expect(rows[0].exclusiveMs).toBe(100);
    expect(rows[1]).toMatchObject({ inclusiveMs: 30, exclusiveMs: null, issues: new Set(['unresolvedParent']) });
    expect(criticalPath).toBeNull();
  });

  it('重复 Span ID 和父子环不会被误认为有效子区间或关键路径', () => {
    const { rows, criticalPath } = analyzeNativeTraceTiming([
      span(0, -1, 100, 200), span(1, 0, 130, 160), span(1, 0, 140, 170),
      span(2, 3, 140, 170), span(3, 2, 140, 170),
    ]);

    expect(rows.every(({ issues, exclusiveMs }) => issues.has('unresolvedParent') && exclusiveMs === null)).toBe(true);
    expect(criticalPath).toBeNull();
  });

  it('分组合计不将未知耗时当成零或仅汇报已知样本的平均值', () => {
    const { rows } = analyzeNativeTraceTiming([
      span(0, -1, 100, 200),
      span(1, 0, 130, 160, { endpointName: CHILD_NAME }),
      span(2, 0, 175, 160, { endpointName: CHILD_NAME }),
    ]);
    const group = groupNativeTraceStats(rows).find(({ name }) => name === CHILD_NAME);

    expect(group).toMatchObject({ inclusive: null, avg: null, max: null, exclusive: null, overlap: null });
    expect(group?.spans).toHaveLength(2);
  });
});

describe('原生 Trace Statistics', () => {
  it('保留服务高亮和双向排序，可按 Span 展开并区分关键路径未归因时段', async () => {
    const wrapper = mountStats(forkedTrace(), 'checkout');
    try {
      expect(wrapper.get('.timing-summary').text()).toContain('45.0 ms attributed, 55.0 ms unresolved');
      expect(wrapper.get('.stat-group.svc-hl').text()).toContain(PARENT_NAME);
      expect(wrapper.get('th[aria-sort]').attributes('aria-sort')).toBe('descending');
      await wrapper.get('th[aria-sort] button').trigger('click');
      expect(wrapper.get('th[aria-sort]').attributes('aria-sort')).toBe('ascending');
      expect(wrapper.get('.stat-group').text()).toContain('op 5');
      const childButton = wrapper.findAll('.endpoint-col button').find((button) => button.text().includes(CHILD_NAME));
      await childButton?.trigger('click');
      expect(childButton?.attributes('aria-expanded')).toBe('true');
      expect(wrapper.findAll('.span-timings tbody tr')).toHaveLength(3);
      expect(wrapper.get('.span-timings tbody tr').text()).toContain(SEGMENT_ID);
    } finally {
      wrapper.unmount();
    }
  });

  it('异步、跨进程不确定时钟和不可证明的关键路径均显示在统计页', () => {
    const wrapper = mountStats(boundaryTrace());
    try {
      expect(wrapper.get('.timing-summary').text()).toContain('Critical path not proven');
      expect(wrapper.get('.timing-summary').text()).toContain('not queue or wait time');
      expect(wrapper.text()).toContain('Cross-thread reference');
      expect(wrapper.text()).toContain('Cross-process clock alignment unknown');
      expect(wrapper.text()).toContain('Raw cross-process clock order reversed');
    } finally {
      wrapper.unmount();
    }
  });
});
