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
import { RULE_LIMITS } from './model.js';

// JSON 的控制字符和孤立代理项最多展开成六个字符；每对另占引号和分隔符。
const JSON_WORST_ESCAPE = 6;
const GROUP_PAIR_OVERHEAD = 8;
const groupKeyMax = 2 + RULE_LIMITS.groupFields * (
  RULE_LIMITS.fieldChars + RULE_LIMITS.groupLabelChars * JSON_WORST_ESCAPE + GROUP_PAIR_OVERHEAD
);
export const evaluationGroupKey = z.string().max(groupKeyMax);
const incidentKey = z.tuple([z.number().int().nonnegative(), z.string().uuid()]);
const evaluationKey = z.tuple([z.number().int().nonnegative(), evaluationGroupKey, z.number().int().positive()]);

export const incidentCursor = cursorSchema(incidentKey);
export const evaluationCursor = cursorSchema(evaluationKey);

function cursorSchema<Output, Input>(shape: z.ZodType<Output, z.ZodTypeDef, Input>) {
  return z.string().min(1).max(16384).regex(/^[A-Za-z0-9_-]+$/).transform((text, ctx): Output => {
    const parsed = decode(text, shape);
    if (parsed !== null) return parsed;
    ctx.addIssue({ code: 'custom', message: '游标无效' });
    return z.NEVER;
  });
}

function decode<Output>(text: string, schema: z.ZodType<Output, z.ZodTypeDef, unknown>): Output | null {
  try {
    const result = schema.safeParse(JSON.parse(Buffer.from(text, 'base64url').toString('utf8')));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

export function encodeCursor(parts: readonly (string | number)[]): string {
  return Buffer.from(JSON.stringify(parts)).toString('base64url');
}
