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
import { LogRuleValidationError, RULE_LIMITS } from './model.js';

const groupParts = z.array(z.tuple([z.string(), z.string().max(RULE_LIMITS.groupLabelChars).nullable()]))
  .max(RULE_LIMITS.groupFields);

/** 组值来自已提交事件；不拼接进查询表达式，缺失值也必须严格匹配。 */
export function ruleGroupScope(fields: readonly string[], key: string) {
  const parsed = groupParts.safeParse(JSON.parse(key) as unknown);
  if (!parsed.success || parsed.data.length !== fields.length || parsed.data.some(([field], index) => field !== fields[index])) {
    throw new LogRuleValidationError('事件分组与发布版本不一致');
  }
  const groups = parsed.data.map(([field, value]) => ({ field, value }));
  const filters: Record<string, unknown>[] = groups.map(({ field, value }) => value === null
    ? { bool: { must_not: [{ exists: { field } }] } } : { term: { [field]: value } });
  return { groups, filters };
}
