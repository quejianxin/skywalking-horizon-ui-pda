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
 * 把 OAP / Elasticsearch 的日志行收敛成调查证据：只保存定位字段和本地规则
 * 提取的信号，不保存正文。
 */

import { createHash } from 'node:crypto';
import type { InvestigationEvidence, InvestigationPlaybookId, InvestigationRelation, InvestigationSignal, LogRow } from '@skywalking-horizon-ui/api-client';
import type { LogSearchRow } from '../../logs/types.js';
import { isLinkableTraceId } from '../../logs/types.js';
import { readLogField } from '../log-search/field-value.js';
import { investigationKeys, type CorrelationKeys } from './investigation-links.js';
import { loginObservation, mqObservation } from './investigation-playbooks.js';

const MAX_CLASS_NAME_CHARS = 200;
const KEY_CHARS = 24;

export interface MappedRow {
  log: InvestigationEvidence & { traceId: string | null; requestId: string | null };
  /** 证据里出现的 request id 字段名；只用于生成下一轮精确查询。 */
  requestField: string | null;
  correlation: CorrelationKeys;
  observations: Partial<Record<InvestigationPlaybookId, 'support' | 'contradict' | null>>;
}

const SIGNAL_PATTERNS = [
  ['timeout', /\b(?:timed?\s*out|timeout|deadline exceeded)\b|超时/i],
  ['connection', /\b(?:connection (?:refused|reset|closed)|broken pipe|econnreset|econnrefused|network is unreachable)\b|连接(?:失败|拒绝|重置|中断)/i],
  ['resource', /\b(?:outofmemoryerror|out of memory|too many open files|no space left|disk full)\b|内存不足|磁盘(?:已满|空间不足)|文件句柄/i],
  ['exception', /\b(?:exception|stack\s*trace|panic:)\b|异常堆栈/i],
] as const satisfies readonly (readonly [InvestigationSignal, RegExp])[];

const EXCEPTION_PATTERN = /\b([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*(?:Exception|Error))\b/;
const LEVEL_FIELDS = ['level', 'severity', 'log.level'] as const;
const LOGGER_FIELDS = ['logger', 'class', 'logger_name', 'loggerName', 'log.logger'] as const;
const EXCEPTION_FIELDS = ['exception', 'error', 'error.type', 'throwable'] as const;
const REQUEST_FIELDS = ['requestId', 'request_id', 'request.id', 'requestID', 'X-Request-Id', 'x-request-id'] as const;

const LEVELS = new Map<string, string>([
  ['error', 'error'], ['fatal', 'error'], ['warn', 'warn'], ['warning', 'warn'],
  ['info', 'info'], ['debug', 'debug'], ['trace', 'debug'],
]);

const INTENTS = [
  ['timeout', /\b(?:timeout|timed?\s*out|slow|latency)\b|超时|慢|延迟/i],
  ['connection', /\b(?:connection|connect|refused|reset|unreachable)\b|连接|断连|网络/i],
  ['resource', /\b(?:memory|oom|cpu|disk|file descriptors?|leak)\b|内存|资源|磁盘|句柄|泄漏/i],
  ['exception', /\b(?:exception|error|stack\s*trace|fail(?:ed|ure)?|crash)\b|异常|错误|报错|失败|崩溃/i],
] as const satisfies readonly (readonly [InvestigationSignal, RegExp])[];

/** 用户问题只在本机映射成有限意图，不发送给模型。 */
export function intentSignals(question: string): InvestigationSignal[] {
  return INTENTS.filter(([, pattern]) => pattern.test(question)).map(([signal]) => signal);
}

export function levelOf(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toLowerCase();
  if (value === '') return null;
  return LEVELS.get(value) ?? null;
}

export function signalsOf(text: string): InvestigationSignal[] {
  return SIGNAL_PATTERNS.filter(([, pattern]) => pattern.test(text)).map(([signal]) => signal);
}

function exceptionOf(text: string): string | null {
  const match = EXCEPTION_PATTERN.exec(text);
  return match && match[1].length <= MAX_CLASS_NAME_CHARS ? match[1] : null;
}

function keyOf(...parts: (number | string | null)[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, KEY_CHARS);
}

function loggerOf(value: string | null): string | null {
  return value && value.length <= MAX_CLASS_NAME_CHARS && /^[a-zA-Z_$][\w$.]*$/.test(value) ? value : null;
}

function oapTag(row: LogRow, fields: readonly string[]): string | null {
  for (const field of fields) {
    const found = row.tags.find((tag) => tag.key === field);
    if (found && found.value !== '') return found.value;
  }
  return null;
}

function structuredEvidence(field: (key: string) => unknown, traceId: string | null, requestId: string | null) {
  return {
    correlation: investigationKeys(field, traceId, requestId),
    observations: { 'cosmic-login': loginObservation(field), 'cosmic-mq': mqObservation(field) },
  };
}

function oapEvidenceKey(row: LogRow, traceId: string | null): string {
  // 同毫秒的相同正文可能对应不同结构化证据；同名标签保留原顺序以匹配首值读取。
  const tags = row.tags.map(({ key, value }) => [key, value] as const)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  return `oap:${keyOf(row.timestamp, row.serviceId, row.serviceInstanceId, traceId, row.content, JSON.stringify(tags))}`;
}

export function fromOapRow(row: LogRow, relation: InvestigationRelation): MappedRow | null {
  if (!Number.isSafeInteger(row.timestamp) || row.timestamp <= 0) return null;
  const traceId = row.traceId && isLinkableTraceId(row.traceId) ? row.traceId : null;
  const exceptionTag = oapTag(row, EXCEPTION_FIELDS);
  const requestField = REQUEST_FIELDS.find((field) => row.tags.some((tag) => tag.key === field && tag.value !== '')) ?? null;
  const requestId = requestField ? oapTag(row, [requestField]) : null;
  return {
    requestField,
    ...structuredEvidence((field) => oapTag(row, [field]), traceId, requestId),
    log: {
      key: oapEvidenceKey(row, traceId),
      timestamp: row.timestamp,
      service: row.serviceName ?? null,
      instance: row.serviceInstanceName ?? null,
      logger: loggerOf(oapTag(row, LOGGER_FIELDS)),
      exception: exceptionOf(exceptionTag ?? row.content),
      level: levelOf(oapTag(row, LEVEL_FIELDS)),
      signals: signalsOf(`${row.content}\n${exceptionTag ?? ''}`),
      relation,
      locator: {
        kind: 'oap', serviceId: row.serviceId ?? null, instanceId: row.serviceInstanceId ?? null, traceId,
      },
      traceId,
      requestId,
    },
  };
}

function firstField(fields: Record<string, unknown>, names: readonly string[]): string | null {
  for (const name of names) {
    const value = readLogField(fields, name);
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return null;
}

function requestFieldOf(fields: Record<string, unknown>): { field: string; value: string } | null {
  for (const field of REQUEST_FIELDS) {
    const value = readLogField(fields, field);
    if (typeof value === 'string' && value !== '') return { field, value };
  }
  return null;
}

export function fromEsRow(row: LogSearchRow, relation: InvestigationRelation, fallbackIndex: string): MappedRow | null {
  if (row.timestamp === null || !Number.isSafeInteger(row.timestamp) || row.timestamp <= 0) return null;
  const request = requestFieldOf(row.fields);
  const traceId = row.traceId && isLinkableTraceId(row.traceId) ? row.traceId : null;
  const exceptionTag = firstField(row.fields, EXCEPTION_FIELDS);
  const index = row.index ?? fallbackIndex;
  return {
    requestField: request?.field ?? null,
    ...structuredEvidence((field) => readLogField(row.fields, field), traceId, request?.value ?? null),
    log: {
      key: `es:${keyOf(index, row.id)}`,
      timestamp: row.timestamp,
      service: row.service,
      instance: null,
      logger: loggerOf(firstField(row.fields, LOGGER_FIELDS)),
      exception: exceptionOf(exceptionTag ?? row.message),
      level: levelOf(row.level),
      signals: signalsOf(`${row.message}\n${exceptionTag ?? ''}`),
      relation,
      locator: { kind: 'elasticsearch', index, id: row.id },
      traceId,
      requestId: request?.value ?? null,
    },
  };
}
