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

import { z } from 'zod';
import { LIMITS } from '../../logs/query.js';
import { epochMs } from './native-request.js';

const MAX_WINDOW_MS = 7 * 24 * 60 * 60 * 1_000;
const MAX_KEYWORDS = 10;
const MAX_TAGS = 10;
/** 拒绝 C0/C1 控制字符，但保留空格、制表和换行。 */
function hasControlCharacter(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x08 || (code >= 0x0b && code <= 0x0c) || (code >= 0x0e && code <= 0x1f) || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

const cleanText = (max: number) =>
  z.string().trim().min(1).max(max).refine((value) => !hasControlCharacter(value), '内容不能包含控制字符');
const keywordSchema = z.string().trim().min(1).max(64).refine((value) => !hasControlCharacter(value), '关键字不能包含控制字符');
const tagSchema = z.object({
  key: z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_.@-]+$/, '标签键只能包含字母、数字、下划线、点、连字符和 @'),
  value: z.string().trim().max(256).refine((value) => !CONTROL.test(value), '标签值不能包含控制字符'),
}).strict();

const range = { startMs: epochMs, endMs: epochMs };
const inRange = ({ startMs, endMs }: { startMs: number; endMs: number }): boolean =>
  endMs > startMs && endMs - startMs <= MAX_WINDOW_MS;

/** 一次调查的首轮检索；后续轮次由 BFF 依据已采证据生成，不来自请求。 */
export const investigationSearchSchema = z.discriminatedUnion('source', [
  z.object({
    source: z.literal('oap'),
    ...range,
    keywords: z.array(keywordSchema).max(MAX_KEYWORDS).default([]),
    tags: z.array(tagSchema).max(MAX_TAGS).default([]),
  }).strict(),
  z.object({
    source: z.literal('elasticsearch'),
    sourceId: z.string().uuid(),
    ...range,
    query: z.string().trim().max(LIMITS.queryChars).default(''),
  }).strict(),
]).refine(inRange);

export const investigationQuestionSchema = cleanText(500);
