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
import { AiConfigError, resolveModelTarget } from '../ai/model-outbound.js';
import type { AiSettingsStore } from '../ai/settings.js';
import { modelTargetRef, type ModelCallInput, type VerifiedModelAdapter } from '../logic/diagnosis-policy/model.js';

const MAX_RESPONSE_BYTES = 32 * 1024;
const MAX_OUTPUT_TOKENS = 128;
const UNAVAILABLE = '诊断模型响应不可用';
const responseSchema = z.object({ choices: z.tuple([z.object({ message: z.object({
  content: z.string().trim().max(32), tool_calls: z.array(z.unknown()).max(0).optional(),
}) })]) });

type Settings = Pick<AiSettingsStore, 'effective' | 'savedRevision'>;

async function readResponse(response: Response): Promise<unknown> {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(UNAVAILABLE);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let text = '';
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return JSON.parse(text + decoder.decode()) as unknown;
      size += chunk.value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw new Error(UNAVAILABLE);
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}

/** 仅支持批准的 HTTPS OpenAI 兼容端点。只发送候选编号，不发送证据正文，也不接受模型自由文本。 */
export class DiagnosisModelClient implements VerifiedModelAdapter {
  constructor(private readonly settings: Settings, private readonly request: typeof fetch = fetch) {}

  private credentials() {
    const revision = this.settings.savedRevision();
    const config = this.settings.effective();
    if (!revision || config.provider !== 'openai-compatible' || !config.enabled || !config.model
        || !config.apiKey || !config.outboundPolicy) return null;
    try {
      const { baseUrl } = resolveModelTarget(config, true);
      if (!baseUrl.startsWith('https://')) return null;
      return { revision, baseUrl, model: config.model, apiKey: config.apiKey,
        targetRef: modelTargetRef(config.provider, baseUrl, config.model) };
    } catch (error) {
      if (error instanceof AiConfigError) return null;
      throw error;
    }
  }

  revision(): string | null {
    return this.credentials()?.revision ?? null;
  }

  prepare(input: ModelCallInput): (() => Promise<string>) | null {
    if (input.signal.aborted || !input.findingIds.length || !this.matches(input)) return null;
    let isUsed = false;
    return async () => {
      if (isUsed) throw new Error(UNAVAILABLE);
      isUsed = true;
      input.signal.throwIfAborted();
      const config = this.matches(input);
      if (!config) throw new Error(UNAVAILABLE);
      return this.send(config, input);
    };
  }

  private matches({ binding }: ModelCallInput) {
    const config = this.credentials();
    return config?.revision === binding.revision && config.targetRef === binding.targetRef ? config : null;
  }

  private async send(config: NonNullable<ReturnType<DiagnosisModelClient['credentials']>>, input: ModelCallInput): Promise<string> {
    const result = await this.request(`${config.baseUrl}/chat/completions`, {
      method: 'POST', redirect: 'error', signal: input.signal,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify({ model: config.model, stream: false, max_tokens: MAX_OUTPUT_TOKENS, messages: [
        { role: 'system', content: input.instructions.join('\n') },
        { role: 'user', content: JSON.stringify(input.findingIds) },
      ] }),
    });
    const parsed = responseSchema.safeParse(await readResponse(result));
    const id = parsed.success ? parsed.data.choices[0].message.content : undefined;
    const choice = input.findingIds.find((candidate) => candidate === id);
    if (!choice) throw new Error(UNAVAILABLE);
    return choice;
  }
}
