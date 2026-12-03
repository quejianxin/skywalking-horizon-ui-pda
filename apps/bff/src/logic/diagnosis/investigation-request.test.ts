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

import { describe, expect, it } from 'vitest';
import { investigationQuestionSchema, investigationSearchSchema } from './investigation-request.js';

const START = Date.UTC(2026, 11, 1, 10);
const END = START + 30 * 60 * 1_000;
const DAY = 24 * 60 * 60 * 1_000;
const UUID = '3f7c1b2e-9d4a-4c8b-8f21-2a6d5e7c9b10';

describe('调查请求校验', () => {
  it('接受 OAP 来源并补默认空数组', () => {
    expect(investigationSearchSchema.parse({ source: 'oap', startMs: START, endMs: END }))
      .toEqual({ source: 'oap', startMs: START, endMs: END, keywords: [], tags: [] });
  });

  it('接受正则与字段查询的 Elasticsearch 来源', () => {
    const parsed = investigationSearchSchema.parse({
      source: 'elasticsearch', sourceId: UUID, startMs: START, endMs: END,
      query: 'level:ERROR AND message:/timeout|reset/',
    });
    expect(parsed).toMatchObject({ source: 'elasticsearch', sourceId: UUID });
  });

  it('拒绝超过 7 天或颠倒的时间窗', () => {
    expect(investigationSearchSchema.safeParse({ source: 'oap', startMs: START, endMs: START + 7 * DAY + 1 }).success).toBe(false);
    expect(investigationSearchSchema.safeParse({ source: 'oap', startMs: END, endMs: START }).success).toBe(false);
    expect(investigationSearchSchema.safeParse({ source: 'oap', startMs: START, endMs: START }).success).toBe(false);
  });

  it('限制关键字数量与长度', () => {
    const keyword = 'k'.repeat(64);
    expect(investigationSearchSchema.safeParse({
      source: 'oap', startMs: START, endMs: END, keywords: Array.from({ length: 10 }, () => keyword),
    }).success).toBe(true);
    expect(investigationSearchSchema.safeParse({
      source: 'oap', startMs: START, endMs: END, keywords: Array.from({ length: 11 }, () => keyword),
    }).success).toBe(false);
    expect(investigationSearchSchema.safeParse({
      source: 'oap', startMs: START, endMs: END, keywords: ['k'.repeat(65)],
    }).success).toBe(false);
  });

  it('校验标签键字符集与值长度', () => {
    const tags = (key: string, value: string) => investigationSearchSchema.safeParse({
      source: 'oap', startMs: START, endMs: END, tags: [{ key, value }],
    }).success;
    expect(tags('service.instance_id@cn', 'orders-1')).toBe(true);
    expect(tags('bad key', 'v')).toBe(false);
    expect(tags('ok', 'v'.repeat(257))).toBe(false);
  });

  it('拒绝控制字符与未知字段', () => {
    expect(investigationSearchSchema.safeParse({
      source: 'oap', startMs: START, endMs: END, keywords: ['a\u0000b'],
    }).success).toBe(false);
    expect(investigationSearchSchema.safeParse({
      source: 'oap', startMs: START, endMs: END, extra: 1,
    }).success).toBe(false);
    expect(investigationSearchSchema.safeParse({
      source: 'elasticsearch', sourceId: 'not-a-uuid', startMs: START, endMs: END,
    }).success).toBe(false);
  });

  it('限制问题长度并拒绝空白问题', () => {
    expect(investigationQuestionSchema.parse('  为什么订单创建超时？ ')).toBe('为什么订单创建超时？');
    expect(investigationQuestionSchema.safeParse('   ').success).toBe(false);
    expect(investigationQuestionSchema.safeParse('问'.repeat(501)).success).toBe(false);
  });
});
