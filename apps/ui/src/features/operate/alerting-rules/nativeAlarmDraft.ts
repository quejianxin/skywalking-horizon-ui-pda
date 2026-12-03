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

const RULE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,89}_rule$/;
const MAX_TEXT = 2000;
const MAX_MINUTES = 1440;
const MESSAGE_VARIABLES = new Set(['name', 'id']);

export interface NativeAlarmDraft {
  ruleId: string;
  expression: string;
  period: string;
  silence: string;
  message: string;
}

function minutes(input: string, min: number): number | undefined {
  if (!/^\d{1,4}$/.test(input)) return undefined;
  const value = Number(input);
  return value >= min && value <= MAX_MINUTES ? value : undefined;
}

/** JSON 字符串的双引号与转义可用于 YAML 标量，不能把表单文本拼成新键。 */
function yamlText(value: string): string {
  return JSON.stringify(value).replace(/[\u007f-\u009f\u2028\u2029\ufeff]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

export function hasUnsupportedAlarmVariable(message: string): boolean {
  return [...message.matchAll(/\{([^}]*)\}/g)].some(([, name]) => !MESSAGE_VARIABLES.has(name));
}

export function buildNativeAlarmYaml(draft: NativeAlarmDraft, existingIds: readonly string[]): string | null {
  const ruleId = draft.ruleId.trim();
  const expression = draft.expression.trim();
  const message = draft.message.trim();
  const period = minutes(draft.period, 1);
  const silence = minutes(draft.silence, 0);
  if (!RULE_ID.test(ruleId) || existingIds.includes(ruleId) || period === undefined || silence === undefined) return null;
  if (!expression || !message || expression.length > MAX_TEXT || message.length > MAX_TEXT) return null;
  if (hasUnsupportedAlarmVariable(message)) return null;
  return [
    `  ${yamlText(ruleId)}:`, `    expression: ${yamlText(expression)}`,
    `    period: ${period}`, `    silence-period: ${silence}`, `    message: ${yamlText(message)}`, '',
  ].join('\n');
}
