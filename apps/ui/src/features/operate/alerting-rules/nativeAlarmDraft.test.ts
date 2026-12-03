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
import { parse } from 'yaml';
import { buildNativeAlarmYaml } from './nativeAlarmDraft';

const draft = {
  ruleId: 'latency_rule', expression: 'avg(service_resp_time) > 1000',
  period: '5', silence: '10', message: '服务 {name}: 超时\nother_rule: "不可成为键"',
};

describe('原生告警规则草稿', () => {
  it('生成可解析的单条 YAML，多行消息不注入其他规则', () => {
    const yaml = buildNativeAlarmYaml(draft, []);
    expect(yaml).not.toBeNull();
    const existing = 'rules:\n  existing_rule:\n    expression: "service_resp_time > 100"\n';
    const hooks = 'hooks:\n  webhook:\n    default:\n      is-default: true\n';
    expect(parse(`${existing}${yaml}${hooks}`)).toEqual({
      rules: { existing_rule: { expression: 'service_resp_time > 100' }, latency_rule: {
        expression: draft.expression, period: 5, 'silence-period': 10, message: draft.message,
      } },
      hooks: { webhook: { default: { 'is-default': true } } },
    });
  });

  it.each([{ ruleId: 'latency' }, { period: '0' }, { silence: '1.5' }, { expression: ' ' }])('拒绝非法表单 %j', (patch) => {
    expect(buildNativeAlarmYaml({ ...draft, ...patch }, [])).toBeNull();
  });

  it('拒绝 OAP 不认识的消息变量，保留合法变量', () => {
    expect(buildNativeAlarmYaml({ ...draft, message: '服务 {service} 超时' }, [])).toBeNull();
    expect(buildNativeAlarmYaml({ ...draft, message: '服务 {name}（{id}）超时' }, [])).not.toBeNull();
  });

  it('不生成与现有规则同名的草稿', () => {
    expect(buildNativeAlarmYaml(draft, [draft.ruleId])).toBeNull();
  });
});
