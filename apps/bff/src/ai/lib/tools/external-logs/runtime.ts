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
import type { ConfigSource } from '../../../../config/loader.js';
import { logger } from '../../../../logger.js';
import { LogSourceConfigurationError, LogSourceNotFoundError, type LogSourceStore } from '../../../../logs/sources.js';
import type { LogSourceRecord } from '../../../../logs/types.js';
import { sessionHasVerb, type VerbSubject } from '../../../../rbac/policy.js';
import { VERBS } from '../../../../rbac/verbs.js';
import { denied } from '../access.js';

export const EXTERNAL_LOG_LIMITS = {
  windowMs: 24 * 60 * 60 * 1000,
  rows: 25,
  buckets: 50,
  queryChars: 256,
  deadlineMs: 10_000,
  callsPerTurn: 30,
  activeMsPerTurn: 180_000,
  callsPerMinute: 12,
} as const;

const REQUIRED_VERBS = [VERBS.logsRead, VERBS.externalLogsRead] as const;
const RATE_WINDOW_MS = 60_000;
const MAX_ACTIVE_ACTORS = 1024;
const MAX_IN_FLIGHT = 8;
const MAX_IN_FLIGHT_PER_ACTOR = 2;

export type ExternalLogSourceReader = Pick<LogSourceStore, 'list' | 'runtime' | 'revisionOf'>;

export interface ExternalLogContext {
  store: ExternalLogSourceReader;
  config: ConfigSource;
  actor: string;
  requestId?: string;
  signal?: AbortSignal;
  /** 每次工具调用重新解析同一凭据，不能用请求启动时的授权快照。 */
  resolveSubject(): Promise<VerbSubject | null>;
}

export interface ExternalLogSourceBinding {
  sourceId: string;
  sourceRevision: number;
}

type FailureStatus = 'disabled' | 'denied' | 'invalid-request' | 'unknown-source' | 'source-changed'
  | 'source-unavailable' | 'cancelled' | 'deadline' | 'budget-exhausted';

export class ExternalLogFailure extends Error {
  constructor(readonly status: FailureStatus, readonly missingVerb?: string) {
    super(status);
  }
}

export function resolveSource(store: ExternalLogSourceReader, source: ExternalLogSourceBinding): LogSourceRecord {
  const record = store.runtime(source.sourceId);
  if (record.id !== source.sourceId || store.revisionOf(source.sourceId) !== source.sourceRevision) {
    throw new ExternalLogFailure('source-changed');
  }
  return record;
}

interface ActorBudget {
  attempts: readonly number[];
  inFlight: number;
}

interface Budget {
  actors: Map<string, ActorBudget>;
  inFlight: number;
}

// MCP 无会话；以应用内数据源仓库和登录账号共享短时限额，避免依靠客户端维护配额。
const BUDGETS = new WeakMap<ExternalLogSourceReader, Budget>();

function budgetFor(store: ExternalLogSourceReader): Budget {
  const existing = BUDGETS.get(store);
  if (existing) return existing;
  const budget = { actors: new Map(), inFlight: 0 };
  BUDGETS.set(store, budget);
  return budget;
}

function removeIdleActors(budget: Budget, cutoff: number): void {
  for (const [actor, { attempts, inFlight }] of budget.actors) {
    if (inFlight === 0 && (attempts.at(-1) ?? 0) <= cutoff) budget.actors.delete(actor);
  }
}

function admit(budget: Budget, actor: string): () => void {
  const now = performance.now();
  const cutoff = now - RATE_WINDOW_MS;
  const entry = budget.actors.get(actor);
  const attempts = entry?.attempts.filter((at) => at > cutoff) ?? [];
  const inFlight = entry?.inFlight ?? 0;
  if (!entry && budget.actors.size >= MAX_ACTIVE_ACTORS) removeIdleActors(budget, cutoff);
  if ((!entry && budget.actors.size >= MAX_ACTIVE_ACTORS) || budget.inFlight >= MAX_IN_FLIGHT
    || inFlight >= MAX_IN_FLIGHT_PER_ACTOR || attempts.length >= EXTERNAL_LOG_LIMITS.callsPerMinute) {
    throw new ExternalLogFailure('budget-exhausted');
  }
  budget.actors.set(actor, { attempts: [...attempts, now], inFlight: inFlight + 1 });
  budget.inFlight += 1;
  return () => {
    const current = budget.actors.get(actor);
    if (current) budget.actors.set(actor, { ...current, inFlight: current.inFlight - 1 });
    budget.inFlight -= 1;
  };
}

async function authorize(context: ExternalLogContext, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const subject = await context.resolveSubject();
  const missingVerb = REQUIRED_VERBS.find((verb) => !subject || !sessionHasVerb(context.config.current, subject, verb));
  if (missingVerb) throw new ExternalLogFailure('denied', missingVerb);
  signal.throwIfAborted();
}

function failureOf(error: unknown, signal: AbortSignal, caller?: AbortSignal): ExternalLogFailure {
  if (caller?.aborted) return new ExternalLogFailure('cancelled');
  if (signal.aborted) return new ExternalLogFailure('deadline');
  if (error instanceof ExternalLogFailure) return error;
  if (error instanceof LogSourceNotFoundError) return new ExternalLogFailure('unknown-source');
  if (error instanceof LogSourceConfigurationError) return new ExternalLogFailure('source-unavailable');
  return new ExternalLogFailure('source-unavailable');
}

interface Invocation {
  store: ExternalLogSourceReader;
  signal: AbortSignal;
  queryId: string;
}

type Evidence = { status: 'ok' | 'partial' } & Record<string, unknown>;

export function createExternalLogRunner(context: ExternalLogContext | undefined) {
  let calls = 0;
  let activeMs: number = EXTERNAL_LOG_LIMITS.activeMsPerTurn;

  return async (
    operation: string,
    read: (invocation: Invocation) => Evidence | Promise<Evidence>,
    binding?: ExternalLogSourceBinding,
  ): Promise<string> => {
    if (!context) return JSON.stringify({ status: 'disabled' });
    const queryId = randomUUID();
    const startedAt = performance.now();
    const timeoutMs = Math.floor(Math.min(activeMs, EXTERNAL_LOG_LIMITS.deadlineMs));
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = context.signal ? AbortSignal.any([context.signal, timeout]) : timeout;
    let release: (() => void) | undefined;
    let status: string = 'source-unavailable';
    try {
      await authorize(context, signal);
      if (calls >= EXTERNAL_LOG_LIMITS.callsPerTurn || timeoutMs < 1 || activeMs < timeoutMs) {
        throw new ExternalLogFailure('budget-exhausted');
      }
      release = admit(budgetFor(context.store), context.actor);
      calls += 1;
      activeMs -= timeoutMs;
      const evidence = await read({ store: context.store, signal, queryId });
      await authorize(context, signal);
      if (binding) resolveSource(context.store, binding);
      status = evidence.status;
      return JSON.stringify({ queryId, ...evidence });
    } catch (error) {
      const failure = failureOf(error, signal, context.signal);
      status = failure.status;
      return failure.missingVerb ? denied(failure.missingVerb) : JSON.stringify({ status, queryId });
    } finally {
      if (release) {
        release();
        activeMs += Math.max(0, timeoutMs - (performance.now() - startedAt));
      }
      logger.info({ operation, actor: context.actor, requestId: context.requestId, queryId,
        sourceId: binding?.sourceId, status, elapsedMs: Math.round(performance.now() - startedAt) }, '外部日志 AI 工具调用');
    }
  };
}

