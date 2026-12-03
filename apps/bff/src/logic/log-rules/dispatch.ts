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
 * 外部日志告警的 Webhook 渠道与时序。
 *
 * 渠道只在部署配置里定义：规则只能引用渠道 ID，不能写入任意地址，因此
 * 规则编辑者无法把 Horizon 变成任意 URL 的请求器。发送目标还必须落在
 * 部署方给出的主机名单内；重定向一律拒绝。通知正文只含计数与定位信息，
 * 不含原始日志。
 */

import { createHmac } from 'node:crypto';
import type { LogRuleSeverity } from '@skywalking-horizon-ui/api-client';

export interface WebhookChannel {
  id: string;
  url: string;
  secret: string | null;
}

export interface ChannelParseResult {
  channels: WebhookChannel[];
  problems: string[];
}

const MAX_TIMEOUT_MS = 10_000;

/**
 * 解析渠道配置。`secretEnv` 只命名一个环境变量，密钥本身不写进渠道 JSON，
 * 也不会出现在任何接口响应里。
 */
export function parseWebhookChannels(
  raw: string,
  allowedHosts: ReadonlySet<string>,
  env: NodeJS.ProcessEnv = process.env,
): ChannelParseResult {
  if (raw.trim() === '') return { channels: [], problems: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { channels: [], problems: ['HORIZON_LOG_RULE_CHANNELS 不是合法 JSON'] };
  }
  if (!Array.isArray(parsed)) return { channels: [], problems: ['HORIZON_LOG_RULE_CHANNELS 必须是数组'] };
  const problems: string[] = [];
  const channels: WebhookChannel[] = [];
  const seen = new Set<string>();
  for (const [index, item] of parsed.entries()) {
    const channel = parseChannel(item, index, allowedHosts, env, problems);
    if (!channel) continue;
    if (seen.has(channel.id)) {
      problems.push(`渠道 ID 重复：${channel.id}`);
      continue;
    }
    seen.add(channel.id);
    channels.push(channel);
  }
  return { channels, problems };
}

function parseChannel(
  item: unknown,
  index: number,
  allowedHosts: ReadonlySet<string>,
  env: NodeJS.ProcessEnv,
  problems: string[],
): WebhookChannel | null {
  if (item === null || typeof item !== 'object') {
    problems.push(`渠道 #${index + 1} 不是对象`);
    return null;
  }
  const record = item as Record<string, unknown>;
  const id = typeof record['id'] === 'string' ? record['id'].trim() : '';
  const rawUrl = typeof record['url'] === 'string' ? record['url'] : '';
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
    problems.push(`渠道 #${index + 1} 的 ID 不合法`);
    return null;
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    problems.push(`渠道 ${id} 的地址不是合法 URL`);
    return null;
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    problems.push(`渠道 ${id} 的地址不能包含凭据、查询参数或片段`);
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    problems.push(`渠道 ${id} 只支持 HTTP(S)`);
    return null;
  }
  if (!allowedHosts.has(url.host) && !allowedHosts.has(url.hostname)) {
    problems.push(`渠道 ${id} 的主机 ${url.host} 不在 HORIZON_LOG_RULE_WEBHOOK_ALLOWED_HOSTS 中`);
    return null;
  }
  const secretEnv = typeof record['secretEnv'] === 'string' ? record['secretEnv'] : '';
  const secret = secretEnv ? (env[secretEnv] ?? null) : null;
  if (Object.hasOwn(record, 'secretEnv') && (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(secretEnv) || !secret)) {
    problems.push(`渠道 ${id} 的签名密钥未配置`);
    return null;
  }
  return { id, url: url.toString(), secret };
}

export function parseAllowedHosts(raw: string): ReadonlySet<string> {
  return new Set(
    raw
      .split(',')
      .map((item) => item.trim().toLowerCase())
      .filter((item) => item !== ''),
  );
}

export type NotificationEvent = 'firing' | 'recovery' | 'repeat';

export interface NotificationFacts {
  event: NotificationEvent;
  incidentId: string;
  ruleId: string;
  ruleName: string;
  fingerprint: string;
  environment: string;
  severity: LogRuleSeverity;
  window: { startMs: number; endMs: number };
  value: number | null;
  valueUnit?: string;
  sampleCount: number;
  status: string;
}

/** 通知正文：只含判定事实和定位信息，不含日志正文。 */
export function buildNotificationPayload(facts: NotificationFacts): string {
  return JSON.stringify({
    event: `log-rule.${facts.event}`,
    incidentId: facts.incidentId,
    rule: { id: facts.ruleId, name: facts.ruleName },
    fingerprint: facts.fingerprint,
    environment: facts.environment,
    severity: facts.severity,
    status: facts.status,
    window: {
      from: new Date(facts.window.startMs).toISOString(),
      to: new Date(facts.window.endMs).toISOString(),
    },
    value: facts.value,
    ...(facts.valueUnit ? { valueUnit: facts.valueUnit } : {}),
    sampleCount: facts.sampleCount,
    link: `/operate/log-incidents/${facts.incidentId}`,
  });
}

export function signBody(secret: string, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(body, 'utf8').digest('hex')}`;
}

export interface DeliveryResult {
  ok: boolean;
  retryable: boolean;
  status: number | null;
  error: string | null;
}

/** 发送一次 Webhook；调用方负责重试与 outbox 状态。 */
export async function deliverWebhook(
  channel: WebhookChannel,
  body: string,
  idempotencyKey: string,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
  timeoutMs = 5000,
): Promise<DeliveryResult> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json',
    'x-horizon-idempotency-key': idempotencyKey,
    'x-horizon-event-id': idempotencyKey,
  };
  if (channel.secret) headers['x-horizon-signature'] = signBody(channel.secret, body);
  try {
    const response = await fetchImpl(channel.url, {
      method: 'POST',
      headers,
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(Math.min(timeoutMs, MAX_TIMEOUT_MS)),
    });
    await response.body?.cancel().catch(() => undefined);
    if (response.status >= 200 && response.status < 300) {
      return { ok: true, retryable: false, status: response.status, error: null };
    }
    const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
    return {
      ok: false,
      retryable,
      status: response.status,
      error: `Webhook 返回 HTTP ${response.status}`,
    };
  } catch {
    return { ok: false, retryable: true, status: null, error: 'Webhook 请求失败或超时' };
  }
}
