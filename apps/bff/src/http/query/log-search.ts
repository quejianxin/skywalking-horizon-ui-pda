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
 * Elasticsearch 日志检索与日志串联链路。
 *
 *   GET  /api/logs/sources     — 检索页的数据源下拉（只有 id / 名称 / 索引）
 *   POST /api/logs/search      — SLS 子集语法检索一个数据源
 *   POST /api/logs/trace-link  — 同上，并把日志自带的 traceId 串到 OAP Span
 *
 * Elasticsearch 只接收全局 `logs:read` 和明确的 `external-logs:read`；串联还需要全局 `traces:read`。
 * 数据源列表只给检索必需的三个字段：持有 `logs:read` 不等于能看数据源地址与
 * 字段映射，那是 `log-source:read` 管理面的内容。
 * 每次查询记一条 info 日志：用户、数据源、耗时、命中数——不记查询语句本身。
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { FetchLike } from '@skywalking-horizon-ui/api-client';
import { buildOapOpts } from '../../client/graphql.js';
import { clientGone } from '../client-gone.js';
import { logger } from '../../logger.js';
import { LogQuerySyntaxError } from '../../logs/query.js';
import {
  LogSourceNotFoundError,
  LogSourceConfigurationError,
  type LogSourceStore,
} from '../../logs/sources.js';
import type { LogSearchRequest, LogSearchResponse, LogSearchSourceList, LogSourceRecord } from '../../logs/types.js';
import { LogSearchPageError, LogSearchRangeError } from '../../logic/log-search/search.js';
import { LogCursorError, LogSearchPagination } from '../../logic/log-search/pagination.js';
import { runTraceLink } from '../../logic/log-search/trace-link.js';
import { fetchLogLinkSpans } from '../../client/log-link-trace.js';
import { isLinkableTraceId, MAX_LOG_PAGE_SIZE } from '../../logs/types.js';
import { sessionHasVerb } from '../../rbac/policy.js';
import { resolveVerbsForRoles } from '../../rbac/verbs.js';
import type { AuthDeps } from '../../user/middleware.js';
import { requireAuth } from '../../user/middleware.js';
import type { DiagnosisLogReferences } from '../../logic/diagnosis/log-references.js';

import { searchBody } from './log-search-schema.js';
import { registerLogWorkbenchRoutes } from './log-workbench.js';
import type { SavedLogViewStore } from '../../logic/log-search/views.js';

const linkBody = z.object({
  rowTraceIds: z.array(z.string().refine(isLinkableTraceId).nullable()).max(MAX_LOG_PAGE_SIZE),
}).strict();

export interface LogSearchRouteDeps extends AuthDeps {
  store: Pick<LogSourceStore, 'runtime' | 'list' | 'revisionOf'>;
  fetch?: FetchLike;
  diagnosisLogRefs?: DiagnosisLogReferences;
  views?: Pick<SavedLogViewStore, 'list' | 'create' | 'remove'>;
}

function badQuery(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof LogQuerySyntaxError) {
    return reply.code(400).send({ code: 'BAD_LOG_QUERY', message: err.message, position: err.position });
  }
  if (err instanceof LogSearchRangeError || err instanceof LogSearchPageError) {
    return reply.code(400).send({ code: 'BAD_LOG_QUERY', message: err.message });
  }
  if (err instanceof LogCursorError) {
    return reply.code(err.expired ? 410 : 400).send({
      code: err.expired ? 'LOG_CURSOR_EXPIRED' : 'BAD_LOG_CURSOR', message: err.message,
    });
  }
  throw err;
}

/** 检索参数与数据源校验在发起请求前完成。 */
function resolveRequest(
  body: unknown,
  store: Pick<LogSourceStore, 'runtime'>,
  reply: FastifyReply,
): { record: LogSourceRecord; request: LogSearchRequest } | null {
  const parsed = searchBody.safeParse(body ?? {});
  if (!parsed.success) {
    reply.code(400).send({
      code: 'BAD_LOG_QUERY',
      message: '检索参数不合法',
      details: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
    });
    return null;
  }
  try {
    return { record: store.runtime(parsed.data.sourceId), request: parsed.data };
  } catch (err) {
    if (err instanceof LogSourceConfigurationError) {
      reply.code(400).send({ code: 'BAD_LOG_SOURCE', message: err.message });
      return null;
    }
    if (!(err instanceof LogSourceNotFoundError)) throw err;
    reply.code(404).send({ code: 'LOG_SOURCE_NOT_FOUND', message: err.message });
    return null;
  }
}

function attachDiagnosisReferences(
  result: LogSearchResponse, req: FastifyRequest, deps: LogSearchRouteDeps,
): LogSearchResponse {
  const { session } = req;
  const { diagnosisLogRefs: references } = deps;
  if (!references || !session || req.authKind !== 'session' || !result.reachable) return result;
  if (!['logs:read', 'diagnosis-task:read', 'diagnosis-task:write']
    .every((verb) => sessionHasVerb(deps.config.current, session, verb))) return result;
  const logs = result.logs.map((row) => ({ ...row, diagnosisRef: references.issue(session, {
    ...row, source: 'elasticsearch', stage: null, window: result.window,
  }) }));
  return { ...result, logs };
}

function cursorPrincipal(req: FastifyRequest, deps: LogSearchRouteDeps): string {
  const session = req.session!; // 仅在双权限 preHandler 通过后读取。
  const { roles, enabled } = deps.config.current.rbac;
  const grants = resolveVerbsForRoles(roles, session.roles, enabled);
  return JSON.stringify([req.authKind, session.sid, session.username, grants.sort(), session.verbCap?.slice().sort()]);
}

export function registerLogSearchRoutes(app: FastifyInstance, deps: LogSearchRouteDeps): void {
  const pagination = new LogSearchPagination();
  const auth = requireAuth(deps);
  const preHandler = [auth, async (req: FastifyRequest, reply: FastifyReply) => {
    for (const verb of ['logs:read', 'external-logs:read']) {
      if (!req.session || !sessionHasVerb(deps.config.current, req.session, verb)) {
        return void reply.code(403).send({ error: 'permission_denied', verb, reason: 'not_attributable_to_a_service' });
      }
    }
  }];
  registerLogWorkbenchRoutes(app, deps, preHandler);

  app.get('/api/logs/sources', { preHandler }, async (): Promise<LogSearchSourceList> => ({
    sources: deps.store.list().map((source) => ({ id: source.id, name: source.name, index: source.index })),
  }));

  app.post('/api/logs/search', { preHandler }, async (req, reply) => {
    const resolved = resolveRequest(req.body, deps.store, reply);
    if (!resolved) return reply;
    const signal = clientGone(reply);
    try {
      const result = await pagination.read(resolved.record, resolved.request, {
        principal: cursorPrincipal(req, deps),
        sourceRevision: deps.store.revisionOf(resolved.record.id),
      }, { fetch: deps.fetch, signal });
      logger.info(
        `日志检索 user=${req.session?.username ?? '-'} source=${resolved.record.id} `
        + `rows=${result.logs.length} total=${result.total} tookMs=${result.tookMs} reachable=${result.reachable}`,
      );
      return reply.send(attachDiagnosisReferences(result, req, deps));
    } catch (err) {
      return badQuery(reply, err);
    }
  });

  app.post('/api/logs/trace-link', { preHandler }, async (req, reply) => {
    // 两个权限都必须是全局授权，不能用其中一个全局授权补齐另一个的 layer/group 限制。
    for (const verb of ['logs:read', 'traces:read'] as const) {
      if (!req.session || !sessionHasVerb(deps.config.current, req.session, verb)) {
        return reply.code(403).send({ error: 'permission_denied', verb, reason: 'not_attributable_to_a_service' });
      }
    }
    const parsed = linkBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ code: 'BAD_LOG_QUERY', message: '本页 Trace ID 不合法' });
    const signal = clientGone(reply);
    const oap = buildOapOpts(deps.config.current, deps.fetch, signal);
    const result = await runTraceLink(parsed.data.rowTraceIds, {
      signal,
      spanFetcher: (traceId) => fetchLogLinkSpans(oap, traceId),
    });
    logger.info(
      `日志串联 user=${req.session?.username ?? '-'} logs=${parsed.data.rowTraceIds.length} `
      + `linked=${result.linkedCount} failed=${result.failedTraceCount} skipped=${result.skippedTraceCount}`,
    );
    return reply.send(result);
  });
}
