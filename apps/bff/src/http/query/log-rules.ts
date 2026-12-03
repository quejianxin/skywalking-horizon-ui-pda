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

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { epochMs } from '../../logic/diagnosis/native-request.js';
import { runBacktest } from '../../logic/log-rules/backtest.js';
import { evaluationCursor, evaluationGroupKey } from '../../logic/log-rules/cursor.js';
import type { WebhookChannel } from '../../logic/log-rules/dispatch.js';
import type { LogRuleEngine } from '../../logic/log-rules/engine.js';
import { LogRuleValidationError } from '../../logic/log-rules/model.js';
import { LogRuleConflictError, type LogRuleStore } from '../../logic/log-rules/rule-store.js';
import { ruleSource, validateRuleSource } from '../../logic/log-rules/source.js';
import type { LogSourceStore } from '../../logs/sources.js';
import { sessionHasVerb } from '../../rbac/policy.js';
import { requireAuth, type AuthDeps } from '../../user/middleware.js';
import { clientGone } from '../client-gone.js';
import { idParams, input, note, pageSize, queryEpoch, ruleRoute, unavailable } from './log-rule-http.js';

const ROOT = '/api/log-rules';
const DETAIL = `${ROOT}/:id`;
const MAX_BACKTESTS = 2;
const FIELD_CHECK_MS = 5_000;
const EMPTY_ENGINE = { running: false, lastTickAt: null, lastError: null, pendingNotifications: 0, failedNotifications: 0 };
const version = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const draftHash = z.string().regex(/^[a-f0-9]{64}$/);
const publishRequest = z.object({ expectedDraftHash: draftHash, note: note.default('') }).strict();
const updateRequest = z.object({ expectedDraftHash: draftHash, spec: z.record(z.unknown()) }).strict();
const versionsQuery = z.object({ includeVersion: z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(version).optional() }).strict();
const backtestRequest = z.object({ fromMs: epochMs, toMs: epochMs, version: version.optional() }).strict();
const toggleRequest = z.object({ reason: note.default('') }).strict();
const evaluationQuery = z.object({ limit: pageSize, beforeEvalEnd: queryEpoch, groupKey: evaluationGroupKey.optional(),
  after: evaluationCursor.optional() }).strict().refine(({ after, beforeEvalEnd }) => !after || beforeEvalEnd === undefined);

export interface LogRuleRouteDeps extends AuthDeps {
  rules?: LogRuleStore;
  engine?: LogRuleEngine;
  sources: LogSourceStore;
  channels: readonly WebhookChannel[];
}

type RuleAction = (rules: LogRuleStore, req: FastifyRequest, reply: FastifyReply) => unknown;
function usingStore(deps: LogRuleRouteDeps, action: RuleAction, browserOnly = false) {
  return ruleRoute((req, reply) => deps.rules ? action(deps.rules, req, reply) : unavailable(reply), browserOnly);
}

function canQuery(deps: LogRuleRouteDeps, req: FastifyRequest, action: 'log-rule:publish' | 'log-rule:write') {
  const session = req.session && deps.sessions.get(req.session.sid);
  return !!session && [action, 'log-rule:read', 'logs:read', 'external-logs:read']
    .every((verb) => sessionHasVerb(deps.config.current, session, verb));
}

function checkChannel(deps: LogRuleRouteDeps, channelId?: string): void {
  if (channelId && !deps.channels.some((channel) => channel.id === channelId)) {
    throw new LogRuleValidationError('通知渠道未配置或不可用');
  }
}

function readRule(deps: LogRuleRouteDeps): RuleAction {
  return (rules, req) => {
    const { id } = input(idParams, req.params);
    const detail = rules.getRule(id);
    const activeVersion = detail.summary.activeVersion;
    if (activeVersion === null) return detail;
    const active = rules.getVersion(id, activeVersion);
    try {
      const source = ruleSource(deps.sources, active.spec.sourceId);
      return { ...detail, sourceBindingChanged: active.sourceRef !== source.ref };
    } catch (error) {
      if (error instanceof LogRuleValidationError) return detail;
      throw error;
    }
  };
}

function publishRule(deps: LogRuleRouteDeps): RuleAction {
  return async (rules, req, reply) => {
    const { id } = input(idParams, req.params);
    const body = input(publishRequest, req.body);
    const detail = rules.getRule(id);
    if (detail.draftHash !== body.expectedDraftHash) throw new LogRuleConflictError('草稿已变更，请重新读取后发布');
    checkChannel(deps, detail.draft.notification?.channelId);
    const bound = ruleSource(deps.sources, detail.draft.sourceId);
    const disconnected = clientGone(reply);
    await validateRuleSource(bound, detail.draft, { signal: AbortSignal.any([disconnected, AbortSignal.timeout(FIELD_CHECK_MS)]) });
    disconnected.throwIfAborted();
    if (!canQuery(deps, req, 'log-rule:publish')) return reply.code(403).send({ code: 'FORBIDDEN' });
    if (ruleSource(deps.sources, detail.draft.sourceId).ref !== bound.ref) {
      throw new LogRuleConflictError('数据源配置已变更，请重试');
    }
    return rules.publish({ actor: req.session!.username, id, sourceRef: bound.ref, ...body });
  };
}

function toggleRule(deps: LogRuleRouteDeps, enabled: boolean): RuleAction {
  return (rules, req) => {
    const { id } = input(idParams, req.params);
    const { reason } = input(toggleRequest, req.body ?? {});
    if (enabled) {
      const detail = rules.getRule(id);
      if (detail.summary.activeVersion === null) throw new LogRuleConflictError('规则尚未发布');
      const active = rules.getVersion(id, detail.summary.activeVersion);
      if (ruleSource(deps.sources, active.spec.sourceId).ref !== active.sourceRef) {
        throw new LogRuleConflictError('数据源配置已变更，请重新发布规则');
      }
      checkChannel(deps, active.spec.notification?.channelId);
    }
    return rules.setEnabled(req.session!.username, id, enabled, reason);
  };
}

function selectDraft(rules: LogRuleStore, sources: LogSourceStore, id: string) {
  const { draft, summary } = rules.getRule(id);
  return { id, version: summary.draftVersion ?? (summary.activeVersion ?? 0) + 1, spec: draft, sourceRef: ruleSource(sources, draft.sourceId).ref };
}

function backtestRule(deps: LogRuleRouteDeps): RuleAction {
  const running = new Set<string>();
  return async (rules, req, reply) => {
    const { id } = input(idParams, req.params);
    const body = input(backtestRequest, req.body);
    const actor = req.session!.username;
    if (running.size >= MAX_BACKTESTS || running.has(actor)) return reply.code(429).send({ code: 'LOG_RULE_BACKTEST_BUSY' });
    const selected = body.version === undefined ? selectDraft(rules, deps.sources, id) : rules.getVersion(id, body.version);
    running.add(actor);
    try {
      const signal = clientGone(reply);
      if (selected.spec.condition.metric === 'p95') {
        const bound = ruleSource(deps.sources, selected.spec.sourceId);
        if (bound.ref !== selected.sourceRef) throw new LogRuleConflictError('数据源配置已变更，请重试');
        await validateRuleSource(bound, selected.spec, { signal: AbortSignal.any([signal, AbortSignal.timeout(FIELD_CHECK_MS)]) });
      }
      const result = canQuery(deps, req, 'log-rule:write')
        ? await runBacktest(deps.sources, selected, body, { signal }) : null;
      const allowed = result !== null && canQuery(deps, req, 'log-rule:write');
      rules.recordAudit(actor, 'rule.backtest', allowed ? 'success' : 'denied', id);
      if (!allowed) return reply.code(403).send({ code: 'FORBIDDEN' });
      return result;
    } catch (error) {
      rules.recordAudit(actor, 'rule.backtest', 'failed', id);
      throw error;
    } finally {
      running.delete(actor);
    }
  };
}

export function registerLogRuleRoutes(app: FastifyInstance, deps: LogRuleRouteDeps): void {
  const auth = { preHandler: requireAuth(deps) };
  app.get(ROOT, auth, ruleRoute(() => ({ writable: !!deps.rules, rules: deps.rules?.listRules() ?? [] })));
  app.get(`${ROOT}/channels`, auth, ruleRoute(() => ({ enabled: !!deps.rules,
    channels: deps.channels.map(({ id }) => ({ id })), sources: deps.sources.list().map(({ id, name }) => ({ id, name })),
    engine: deps.engine?.status() ?? EMPTY_ENGINE })));
  app.get(DETAIL, auth, usingStore(deps, readRule(deps)));
  app.get(`${DETAIL}/versions`, auth, usingStore(deps, (rules, req) => {
    const { id } = input(idParams, req.params);
    const { includeVersion } = input(versionsQuery, req.query);
    return { versions: rules.listVersions(id, includeVersion) };
  }));
  app.get(`${DETAIL}/evaluations`, auth, usingStore(deps, (rules, req) => {
    const { after: cursor, ...query } = input(evaluationQuery, req.query);
    return rules.listEvaluations(input(idParams, req.params).id, { ...query, cursor });
  }));
  app.post(ROOT, auth, usingStore(deps, (rules, req, reply) => {
    const result = rules.createRule(req.session!.username, req.body);
    return reply.code(201).send(result);
  }, true));
  app.put(DETAIL, auth, usingStore(deps, (rules, req) => {
    const { id } = input(idParams, req.params);
    const { spec, expectedDraftHash } = input(updateRequest, req.body);
    return rules.updateDraft(req.session!.username, id, spec, expectedDraftHash);
  }, true));
  app.delete(DETAIL, auth, usingStore(deps, (rules, req, reply) => {
    const { expectedDraftHash } = input(z.object({ expectedDraftHash: draftHash }).strict(), req.body);
    rules.deleteDraft(req.session!.username, input(idParams, req.params).id, expectedDraftHash);
    return reply.code(204).send();
  }, true));
  app.post(`${DETAIL}/publish`, auth, usingStore(deps, publishRule(deps), true));
  app.post(`${DETAIL}/enable`, auth, usingStore(deps, toggleRule(deps, true), true));
  app.post(`${DETAIL}/disable`, auth, usingStore(deps, toggleRule(deps, false), true));
  app.post(`${DETAIL}/test`, auth, usingStore(deps, backtestRule(deps), true));
}
