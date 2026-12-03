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

/**
 * Elasticsearch 只读客户端。
 *
 * 仅封装检索、PIT 生命周期、字段能力与集群健康，不暴露索引写入或脚本接口。
 *
 * 凭据只在服务端拼进请求头；本模块返回的任何对象都不含凭据。
 */

import { Buffer } from 'node:buffer';
import { request as httpsRequest } from 'node:https';
import type { FetchLike } from '@skywalking-horizon-ui/api-client';
import { hasSafeTransport } from '../logs/sources.js';
import type { LogSourceAuth } from '../logs/types.js';

export interface EsSourceRuntime {
  url: string;
  index: string;
  auth: LogSourceAuth;
  username: string;
  credential: string;
  tlsVerify: boolean;
}

export interface EsRequestOptions {
  fetch?: FetchLike;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export class EsHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'EsHttpError';
    this.status = status;
  }
}

export class EsPitUnsupportedError extends EsHttpError {}
export class EsPitExpiredError extends EsHttpError {}
class EsPitVersionCheckRequiredError extends EsHttpError {}

type EsMethod = 'GET' | 'POST' | 'DELETE';
type PitOperation = 'open' | 'search';
interface EsRequest {
  method: EsMethod;
  body?: unknown;
  pitOperation?: PitOperation;
}

const DEFAULT_TIMEOUT_MS = 8000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

/** 索引模式只经过一次编码；`*`、`,`、`-`、`.` 必须原样到达 ES。 */
function encodeIndex(index: string): string {
  return encodeURIComponent(index).replace(/%2C/gi, ',');
}

function authHeader(source: EsSourceRuntime): Record<string, string> {
  if (source.auth === 'basic') {
    const token = Buffer.from(`${source.username}:${source.credential}`, 'utf8').toString('base64');
    return { authorization: `Basic ${token}` };
  }
  if (source.auth === 'apiKey') return { authorization: `ApiKey ${source.credential}` };
  return {};
}

interface RawResponse {
  status: number;
  body: string;
}

/**
 * TLS 校验关闭时 Node 的 fetch 无法表达 `rejectUnauthorized: false`，因此
 * 只有这一条分支走 `node:https`。校验开启（默认）时一律走 fetch，方便测试
 * 注入。Elasticsearch 凭据和日志内容不进入 OAP 的 wire 日志。
 */
function insecureRequest(
  target: URL,
  path: string,
  method: string,
  headers: Record<string, string>,
  body: string | undefined,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        protocol: target.protocol,
        hostname: target.hostname.replace(/^\[|\]$/g, ''),
        port: target.port || 443,
        path,
        method,
        headers: { ...headers, ...(body !== undefined ? { 'content-length': Buffer.byteLength(body) } : {}) },
        rejectUnauthorized: false,
        timeout: timeoutMs,
        signal,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) {
            req.destroy(new EsHttpError(0, 'Elasticsearch 响应超过 8 MB 上限'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('Elasticsearch 请求超时')));
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function readBody(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size).toString('utf8');
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new EsHttpError(response.status, 'Elasticsearch 响应超过 8 MB 上限');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

async function rawRequest(
  source: EsSourceRuntime,
  path: string,
  init: EsRequest,
  opts: EsRequestOptions,
): Promise<RawResponse> {
  if (!hasSafeTransport(source)) throw new EsHttpError(0, '发送认证凭据需要启用证书校验的 HTTPS 地址');
  const base = new URL(source.url);
  const headers = {
    accept: 'application/json',
    ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
    ...authHeader(source),
  };
  const payload = init.body !== undefined ? JSON.stringify(init.body) : undefined;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fullPath = `${base.pathname.replace(/\/+$/, '')}${path}`;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout;
  signal.throwIfAborted();
  if (!source.tlsVerify && base.protocol === 'https:') {
    return insecureRequest(base, fullPath, init.method, headers, payload, signal, timeoutMs);
  }
  const fetch = opts.fetch ?? globalThis.fetch;
  const response = await fetch(`${base.origin}${fullPath}`, {
    method: init.method, headers, body: payload, signal, redirect: 'manual',
  });
  if (!response.ok && !shouldInspectPitError(init.pitOperation, response.status)) {
    await response.body?.cancel().catch(() => undefined);
    return { status: response.status, body: '' };
  }
  return { status: response.status, body: await readBody(response) };
}

function shouldInspectPitError(operation: PitOperation | undefined, status: number): boolean {
  if (operation === 'open') return status === 400 || status === 404 || status === 405 || status === 501;
  return operation === 'search' && (status === 400 || status === 404 || status === 410);
}

function isDictionary(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorNodes(error: unknown): unknown[] {
  if (!isDictionary(error)) return [error];
  const causes: unknown[] = Array.isArray(error.root_cause) ? error.root_cause : [];
  const shards: unknown[] = Array.isArray(error.failed_shards) ? error.failed_shards : [];
  return [error, error.caused_by, ...causes, ...shards.map((shard) => isDictionary(shard) ? shard.reason : null)];
}

function isUnsupportedPit(node: unknown): boolean {
  const reason = isDictionary(node) ? node.reason : node;
  if (typeof reason !== 'string') return false;
  return /no handler found for uri\s+\[[^\]]*\/_pit(?:\?[^\]]*)?\]\s+and method\s+\[POST\]/i.test(reason)
    || (isDictionary(node) && node.type === 'unsupported_operation_exception' && /point[ -]in[ -]time|\bPIT\b/i.test(reason));
}

function isAmbiguousLegacyPit(node: unknown): boolean {
  if (!isDictionary(node) || typeof node.reason !== 'string') return false;
  return (node.type === 'parse_exception' && node.reason === 'request body is required')
    || (node.type === 'illegal_argument_exception' && /\/_pit\] contains unrecognized parameter: \[keep_alive\]/i.test(node.reason));
}

function isExpiredPit(node: unknown): boolean {
  if (!isDictionary(node)) return false;
  return node.type === 'search_context_missing_exception' || node.type === 'point_in_time_not_found_exception'
    || (node.type === 'resource_not_found_exception' && typeof node.reason === 'string'
      && /point[ -]in[ -]time/i.test(node.reason));
}

function classifyPitError(raw: RawResponse, operation: PitOperation | undefined): EsHttpError | undefined {
  if (!shouldInspectPitError(operation, raw.status)) return undefined;
  let payload: unknown;
  try {
    payload = JSON.parse(raw.body);
  } catch {
    return undefined;
  }
  const nodes = errorNodes(isDictionary(payload) ? payload.error : null);
  if (operation === 'open' && nodes.some(isUnsupportedPit)) {
    return new EsPitUnsupportedError(raw.status, 'Elasticsearch 不支持 PIT');
  }
  if (operation === 'open' && raw.status === 400 && nodes.some(isAmbiguousLegacyPit)) {
    return new EsPitVersionCheckRequiredError(raw.status, 'Elasticsearch 未接受 PIT 请求，请检查版本和查询权限');
  }
  if (operation === 'search' && nodes.some(isExpiredPit)) {
    return new EsPitExpiredError(raw.status, 'Elasticsearch PIT 已失效');
  }
  return undefined;
}

async function esJson<T>(
  source: EsSourceRuntime,
  path: string,
  init: EsRequest,
  opts: EsRequestOptions,
): Promise<T> {
  let raw: RawResponse;
  try {
    raw = await rawRequest(source, path, init, opts);
  } catch (err) {
    opts.signal?.throwIfAborted();
    if (err instanceof EsHttpError) throw err;
    throw new EsHttpError(0, 'Elasticsearch 不可达，请检查网络、证书和连接超时');
  }
  if (raw.status >= 300 && raw.status < 400) {
    throw new EsHttpError(raw.status, 'Elasticsearch 返回重定向，请配置最终地址');
  }
  if (raw.status < 200 || raw.status >= 300) {
    throw classifyPitError(raw, init.pitOperation)
      ?? new EsHttpError(raw.status, `Elasticsearch 返回 HTTP ${raw.status}，请检查索引和查询权限`);
  }
  try {
    return JSON.parse(raw.body) as T;
  } catch {
    throw new EsHttpError(raw.status, 'Elasticsearch 返回的不是合法 JSON');
  }
}

export interface EsSearchResponse {
  took: number;
  timed_out: boolean;
  hits: {
    total: number | { value: number; relation: 'eq' | 'gte' };
    hits: Array<{ _id: string; _index?: string; _source?: Record<string, unknown>; sort?: unknown[] }>;
  };
  aggregations?: Record<string, unknown>;
  terminated_early?: boolean;
  _shards?: { failed?: number; total?: number };
  pit_id?: string;
}

export interface EsClusterHealth {
  cluster_name?: string;
  status?: string;
  number_of_nodes?: number;
  timed_out?: boolean;
}

function searchPath(source: EsSourceRuntime): string {
  return `/${encodeIndex(source.index)}/_search`;
}

/** 只读检索；DSL 由 `logs/query.ts` 生成，调用方不得自行拼接。 */
export async function esSearch(
  source: EsSourceRuntime,
  body: Record<string, unknown>,
  opts: EsRequestOptions & { requireIndices?: boolean } = {},
): Promise<EsSearchResponse> {
  const suffix = opts.requireIndices ? '?allow_no_indices=false&ignore_unavailable=false' : '';
  const result = await esJson<EsSearchResponse>(source, `${searchPath(source)}${suffix}`, { method: 'POST', body }, opts);
  assertCompleteEsSearch(result);
  if (opts.requireIndices && result._shards?.total === 0) throw new EsHttpError(200, 'Elasticsearch 未查询到有效索引分片');
  return result;
}

export function assertCompleteEsSearch(result: EsSearchResponse): void {
  if (!Array.isArray(result?.hits?.hits)) throw new EsHttpError(200, 'Elasticsearch 返回的不是合法检索结果');
  if (result.timed_out || (result._shards?.failed ?? 0) > 0) {
    throw new EsHttpError(200, 'Elasticsearch 查询超时或分片失败，未返回完整结果');
  }
}

function versionLacksPit(info: unknown): boolean {
  if (!isDictionary(info) || !isDictionary(info.version) || typeof info.version.number !== 'string') return false;
  const match = /^(\d+)\.(\d+)\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.exec(info.version.number);
  if (!match || !match[1] || !match[2]) return false;
  const major = Number(match[1]);
  return major > 0 && (major < 7 || (major === 7 && Number(match[2]) < 10));
}

export async function esOpenPit(source: EsSourceRuntime, keepAlive: string, opts: EsRequestOptions): Promise<string> {
  const params = new URLSearchParams({ keep_alive: keepAlive });
  const path = `/${encodeIndex(source.index)}/_pit?${params}`;
  try {
    const result = await esJson<{ id: string }>(source, path, { method: 'POST', pitOperation: 'open' }, opts);
    if (typeof result?.id !== 'string' || result.id === '') throw new EsHttpError(200, 'Elasticsearch 未返回合法的 PIT ID');
    return result.id;
  } catch (error) {
    if (!(error instanceof EsPitVersionCheckRequiredError)) throw error;
    // 某些旧版本把无请求体的 PIT 请求匹配到 /{index}/{type}；只凭此报错不能判定不支持 PIT。
    const info = await esJson<unknown>(source, '/', { method: 'GET' }, opts);
    if (versionLacksPit(info)) throw new EsPitUnsupportedError(error.status, 'Elasticsearch 不支持 PIT');
    throw error;
  }
}

/** PIT 搜索不能再次指定索引；必须允许调用方先接收 ES 更新的 PIT ID 再验证完整性。 */
export function esSearchAtPit(
  source: EsSourceRuntime,
  pit: { id: string; keep_alive: string },
  body: Record<string, unknown>,
  opts: EsRequestOptions,
): Promise<EsSearchResponse> {
  return esJson(source, '/_search?allow_partial_search_results=false', { method: 'POST', body: { ...body, pit }, pitOperation: 'search' }, opts);
}

export async function esClosePit(source: EsSourceRuntime, id: string, opts: EsRequestOptions): Promise<void> {
  await esJson(source, '/_pit', { method: 'DELETE', body: { id } }, opts);
}

export function esFieldCaps(
  source: EsSourceRuntime,
  fields: readonly string[],
  opts: EsRequestOptions = {},
): Promise<unknown> {
  const params = new URLSearchParams({ fields: fields.join(',') });
  return esJson(source, `/${encodeIndex(source.index)}/_field_caps?${params}`, { method: 'GET' }, opts);
}

export function esClusterHealth(
  source: EsSourceRuntime,
  opts: EsRequestOptions = {},
): Promise<EsClusterHealth> {
  return esJson<EsClusterHealth>(source, '/_cluster/health', { method: 'GET' }, opts);
}

/** 连接测试的最小检索：只要一条文档，不取 `_source`。 */
export function esProbe(
  source: EsSourceRuntime,
  opts: EsRequestOptions = {},
): Promise<EsSearchResponse> {
  return esSearch(source, { size: 1, track_total_hits: false, _source: false, query: { match_all: {} } }, opts);
}
