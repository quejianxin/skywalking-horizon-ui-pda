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
import { describe, expect, it, vi } from 'vitest';
import type { AiRuntimeConfig } from '../ai/model-outbound.js';
import { LOG_MODEL_PROMPT } from '../logic/diagnosis-policy/catalog.js';
import { modelTargetRef, type ModelCallInput } from '../logic/diagnosis-policy/model.js';
import { DiagnosisModelClient } from './diagnosis-model.js';

const BASE = 'https://model.invalid/v1';
const MODEL = 'fixture-model';
const CANDIDATE = 'R-DB-SLOW';
const OTHER = 'R-POOL-WAIT';
const ASSESSMENT = '选择候选规则编号';

function response(content = CANDIDATE, fields = {}) {
  return Response.json({ choices: [{ message: { content, ...fields } }] });
}

function setup(request = vi.fn<typeof fetch>().mockImplementation(async () => response())) {
  let revision = randomUUID();
  const config: AiRuntimeConfig = {
    enabled: true, provider: 'openai-compatible', model: MODEL, baseUrl: BASE, region: '',
    apiKey: 'fixture-key-not-real', systemPrompt: '', starters: [], history: { maxMb: 1 },
    outboundPolicy: { baseUrls: new Set([BASE]), regions: new Set() },
  };
  const effective = vi.fn(() => config);
  const controller = new AbortController();
  const client = new DiagnosisModelClient({ effective, savedRevision: () => revision }, request);
  const input: ModelCallInput = {
    binding: { revision, targetRef: modelTargetRef(config.provider, BASE, MODEL) },
    signal: controller.signal, instructions: [ASSESSMENT], findingIds: [CANDIDATE, OTHER],
  };
  return { client, request, input, effective, config, controller, rotate: () => { revision = randomUUID(); } };
}

describe('诊断模型出站边界', () => {
  it('准备阶段不出站，执行阶段只发送选项且不跟随重定向', async () => {
    const { client, request, input } = setup();
    const call = client.prepare(input)!;
    expect(request).not.toHaveBeenCalled();
    await expect(call()).resolves.toBe(CANDIDATE);
    await expect(call()).rejects.toThrow();
    expect(request).toHaveBeenCalledExactlyOnceWith(`${BASE}/chat/completions`, expect.objectContaining({
      method: 'POST', redirect: 'error', signal: input.signal,
    }));
    expect(JSON.parse(String(request.mock.lastCall?.[1]?.body))).toEqual({ model: MODEL, stream: false, max_tokens: 128,
      messages: [{ role: 'system', content: ASSESSMENT }, { role: 'user', content: JSON.stringify(input.findingIds) }],
    });
  });

  it('日志 AI 只发送固定指令与有限核查编号，不接受列表外回执', async () => {
    const checks = ['L-VERIFY-CONNECTION', 'L-REVIEW-WINDOW'] as const;
    const request = vi.fn<typeof fetch>().mockImplementation(async () => response('L-VERIFY-TIMEOUT'));
    const { client, input } = setup(request);
    await expect(client.prepare({ ...input, instructions: LOG_MODEL_PROMPT, findingIds: checks })!()).rejects.toThrow();
    const { messages, tools } = JSON.parse(String(request.mock.lastCall?.[1]?.body));
    expect(messages).toEqual([{ role: 'system', content: LOG_MODEL_PROMPT.join('\n') },
      { role: 'user', content: JSON.stringify(checks) }]);
    expect(tools).toBeUndefined();
  });

  it('名单不匹配和收到非 HTTPS 配置时不执行', () => {
    const { client, request, input, effective, config } = setup();
    effective.mockReturnValue({ ...config, baseUrl: 'https://other.invalid/v1' });
    expect(client.revision()).toBeNull();
    expect(client.prepare(input)).toBeNull();
    const httpBase = BASE.replace('https:', 'http:');
    effective.mockReturnValue({ ...config, baseUrl: httpBase, outboundPolicy: { baseUrls: new Set([httpBase]), regions: new Set() } });
    expect(client.revision()).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it('已准备请求遇到配置代际变化或会话取消时不发送', async () => {
    const rotated = setup();
    const oldCall = rotated.client.prepare(rotated.input)!;
    rotated.rotate();
    await expect(oldCall()).rejects.toThrow();
    expect(rotated.request).not.toHaveBeenCalled();
    const cancelled = setup();
    const call = cancelled.client.prepare(cancelled.input)!;
    cancelled.controller.abort();
    await expect(call()).rejects.toMatchObject({ name: 'AbortError' });
    expect(cancelled.request).not.toHaveBeenCalled();
  });

  it.each([
    ['非候选编号', () => response('R-OTHER')],
    ['工具调用', () => response(CANDIDATE, { tool_calls: [{}] })],
    ['超长响应体', () => new Response(' '.repeat(32 * 1024 + 1))],
    ['重定向响应', () => new Response(null, { status: 302, headers: { location: 'https://other.invalid' } })],
  ])('拒绝%s且不重试', async (_scenario, makeResponse) => {
    const request = vi.fn<typeof fetch>().mockImplementation(async () => makeResponse());
    const { client, input } = setup(request);
    await expect(client.prepare(input)!()).rejects.toThrow();
    expect(request).toHaveBeenCalledOnce();
  });
});
