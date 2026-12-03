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
import type { DiagnosisLogFact, DiagnosisLogSignal } from '@skywalking-horizon-ui/api-client';
import { isLinkableTraceId } from '../../logs/types.js';
import type { Session } from '../../user/sessions.js';

const REF_TTL_MS = 10 * 60_000;
const MAX_REFS = 5_000;
const MAX_MESSAGE_PREFIX = 4_096;
const LOG_SIGNALS = [
  ['connection', /\b(?:connection (?:refused|reset)|broken pipe|econnreset|econnrefused)\b|连接(?:拒绝|重置)/i],
  ['resource', /\b(?:outofmemoryerror|out of memory|too many open files)\b|内存不足|文件句柄/i],
] as const satisfies readonly (readonly [DiagnosisLogSignal, RegExp])[];
const LOG_LEVELS = new Map<string, DiagnosisLogFact['level']>([
  ['error', 'error'], ['fatal', 'error'], ['warn', 'warn'], ['warning', 'warn'],
  ['info', 'info'], ['debug', 'debug'], ['trace', 'debug'],
]);

export interface LogReferenceInput {
  source: DiagnosisLogFact['source'];
  window: DiagnosisLogFact['window'];
  stage: DiagnosisLogFact['stage'];
  timestamp: number | null;
  level: string | null;
  message: string;
  traceId: string | null;
}

interface LogReference {
  sid: string;
  actor: string;
  expiresAt: number;
  fact: DiagnosisLogFact;
  traceId: string | null;
}

/** 引用只证明同一会话读过这次返回的行，不充当 OAP/ES 永久记录 ID。 */
export class DiagnosisLogReferences {
  private readonly entries = new Map<string, LogReference>();

  constructor(private readonly clock = Date.now) {}

  issue(session: Session, input: LogReferenceInput): string | undefined {
    const { timestamp, source, window, stage, level, message, traceId } = input;
    if (timestamp === null || !Number.isSafeInteger(timestamp) || timestamp <= 0) return undefined;
    const now = this.clock();
    this.prune(now);
    const text = message.slice(0, MAX_MESSAGE_PREFIX);
    const signals = LOG_SIGNALS.filter(([, pattern]) => pattern.test(text)).map(([signal]) => signal);
    const ref = randomUUID();
    this.entries.set(ref, {
      sid: session.sid, actor: session.username, expiresAt: now + REF_TTL_MS,
      fact: {
        ref, source, timestamp, window, stage,
        level: LOG_LEVELS.get(level?.trim().toLowerCase() ?? '') ?? 'unknown',
        mentionsTimeout: /\b(?:timeout|timed out)\b|超时/i.test(text),
        signals,
      },
      traceId: traceId && isLinkableTraceId(traceId) ? traceId : null,
    });
    return ref;
  }

  resolve(session: Session, ref: string): Pick<LogReference, 'fact' | 'traceId'> | null {
    const entry = this.entries.get(ref);
    if (!entry || entry.expiresAt <= this.clock()) return null;
    if (entry.sid !== session.sid || entry.actor !== session.username) return null;
    return { fact: entry.fact, traceId: entry.traceId };
  }

  private prune(now: number): void {
    for (const [ref, entry] of this.entries) {
      if (this.entries.size < MAX_REFS && entry.expiresAt > now) break;
      this.entries.delete(ref);
    }
  }
}
