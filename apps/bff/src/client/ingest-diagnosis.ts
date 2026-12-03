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

const REQUEST_TIMEOUT_MS = 5_000;
const MAX_JSON_BYTES = 4 * 1024 * 1024;
const MAX_BATCHES = 500;
const counter = z.number().int().nonnegative().safe();
const timestamp = counter.max(8_640_000_000_000_000);
const statsDto = z.object({
  receivedBatchCount: counter,
  receivedEventCount: counter,
  failedEventCount: counter,
  rejectedBatchCount: counter,
  cleanedObjectCount: counter,
});

// 旧接入 API 没有专用控制视图；仅选取校验过的事件元数据，绝不返回证据字段。
const eventDto = z.object({
  eventId: z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i),
  eventType: z.enum(['入口', '方法', 'SQL', '触发', '导出', '状态收敛']),
  status: z.enum(['RUNNING', 'COMPLETED', 'UNKNOWN_END']),
  occurredAt: timestamp,
  traceId: z.string().refine((value) => !value.trim() || value.length <= 64).nullish()
    .transform((value) => value?.trim() ? value : null),
});
const pageDto = z.object({
  items: z.array(z.object({ receivedAt: timestamp, events: z.array(eventDto) })).max(MAX_BATCHES),
  nextCursor: z.string().min(1).max(512).nullish().transform((value) => value ?? null),
});
const queryDto = z.object({
  limit: z.number().int().min(1).max(MAX_BATCHES),
  cursor: z.string().min(1).max(512).optional(),
  traceId: z.string().min(1).max(64).optional(),
  from: timestamp.optional(),
  to: timestamp.optional(),
}).strict();
const policyVersionDto = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/);

export type IngestStats = z.infer<typeof statsDto>;
export type IngestEvidencePage = z.infer<typeof pageDto>;
export type IngestEvidenceQuery = z.input<typeof queryDto>;
export type CollectionEvent = Omit<z.infer<typeof eventDto>, 'traceId'>;

export interface IngestDiagnosisOptions {
  baseUrl?: string;
  opsToken?: string;
  policyVersion?: string;
}

export class IngestDiagnosisUnavailable extends Error {
  constructor(readonly reason: 'unconfigured' | 'unavailable') {
    super('接入服务读取不可用');
  }
}

export class IngestDiagnosisClient {
  readonly policyVersion: string | null;
  readonly #origin: string | null;
  readonly #opsToken: string;

  constructor(options: IngestDiagnosisOptions) {
    this.#origin = ingestOrigin(options.baseUrl);
    this.#opsToken = options.opsToken?.trim() ?? '';
    if (!/^[\x21-\x7e]*$/.test(this.#opsToken)) throw new Error('接入服务的 OPS 令牌格式非法');
    const version = options.policyVersion?.trim();
    const policy = policyVersionDto.safeParse(version);
    if (version && !policy.success) throw new Error('部署侧采集策略版本格式非法');
    this.policyVersion = policy.success ? policy.data : null;
  }

  readStats(signal?: AbortSignal): Promise<IngestStats> {
    return this.#get('/evidence/stats', undefined, statsDto, signal);
  }

  /** 仅供 BFF 内部对账；控制台的事件列表还需剔除 traceId。 */
  readEvidencePage(query: IngestEvidenceQuery, signal?: AbortSignal): Promise<IngestEvidencePage> {
    const parsed = queryDto.safeParse(query);
    if (!parsed.success) throw new Error('接入服务的证据查询参数非法');
    const params = new URLSearchParams({ view: 'EVENT' });
    for (const [key, value] of Object.entries(parsed.data)) {
      if (value !== undefined) params.set(key, String(value));
    }
    return this.#get('/evidence', params, pageDto, signal);
  }

  async #get<T>(path: string, params: URLSearchParams | undefined, schema: z.ZodType<T, z.ZodTypeDef, unknown>, signal?: AbortSignal): Promise<T> {
    if (!this.#origin || !this.#opsToken) throw new IngestDiagnosisUnavailable('unconfigured');
    const url = new URL(path, this.#origin);
    if (params) url.search = params.toString();
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: { accept: 'application/json', authorization: `Bearer ${this.#opsToken}` },
        redirect: 'error',
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new IngestDiagnosisUnavailable('unavailable');
      }
      return schema.parse(await boundedJson(response));
    } catch {
      // 不把错误体、URL、原始事件或认证信息交给日志和浏览器。
      if (signal?.aborted) signal.throwIfAborted();
      throw new IngestDiagnosisUnavailable('unavailable');
    }
  }
}

function ingestOrigin(value?: string): string | null {
  if (!value?.trim()) return null;
  const url = parseOrigin(value);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password
      || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('接入服务 URL 必须为不含凭据的 HTTP(S) 源地址');
  }
  return url.origin;
}

function parseOrigin(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

async function boundedJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new IngestDiagnosisUnavailable('unavailable');
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > MAX_JSON_BYTES) {
      await reader.cancel();
      throw new IngestDiagnosisUnavailable('unavailable');
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')) as unknown;
}
