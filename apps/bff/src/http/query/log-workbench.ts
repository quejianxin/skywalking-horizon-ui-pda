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

import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';
import type { z } from 'zod';
import { EsHttpError } from '../../client/elasticsearch.js';
import { runLogAggregate, EsLogFieldError } from '../../logic/log-search/aggregate.js';
import { runLogContext } from '../../logic/log-search/context.js';
import { runLogFields } from '../../logic/log-search/fields.js';
import { runLogPatterns } from '../../logic/log-search/patterns.js';
import { LogSearchRangeError, type LogSearchDeps } from '../../logic/log-search/search.js';
import { LogViewLimitError } from '../../logic/log-search/views.js';
import { LogQuerySyntaxError } from '../../logs/query.js';
import { LogSourceConfigurationError, LogSourceNotFoundError } from '../../logs/sources.js';
import type { LogSourceRecord } from '../../logs/types.js';
import { requireBrowserSession } from '../../user/middleware.js';
import { clientGone } from '../client-gone.js';
import { aggregateBody, contextBody, fieldsQuery, queryContextSchema, savedViewBody, savedViewParams } from './log-search-schema.js';
import type { LogSearchRouteDeps } from './log-search.js';

function invalid(reply: FastifyReply, error: z.ZodError): FastifyReply {
  return reply.code(400).send({ code: 'BAD_LOG_QUERY', message: '日志请求参数不合法',
    details: error.issues.map(({ path, message }) => ({ path: path.join('.'), message })) });
}

function handleError(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof LogQuerySyntaxError) {
    return reply.code(400).send({ code: 'BAD_LOG_QUERY', message: error.message, position: error.position });
  }
  if (error instanceof LogSearchRangeError || error instanceof LogSourceConfigurationError) {
    return reply.code(400).send({ code: 'BAD_LOG_QUERY', message: error.message });
  }
  if (error instanceof LogSourceNotFoundError) {
    return reply.code(404).send({ code: 'LOG_SOURCE_NOT_FOUND', message: error.message });
  }
  if (error instanceof EsLogFieldError) {
    return reply.code(422).send({ code: 'LOG_FIELD_UNSUPPORTED', message: error.message });
  }
  if (error instanceof EsHttpError) {
    return reply.code(503).send({ code: 'LOG_SOURCE_UNAVAILABLE', message: error.message, retryable: true });
  }
  if (error instanceof LogViewLimitError) {
    return reply.code(409).send({ code: 'LOG_VIEW_CONFLICT', message: error.message });
  }
  throw error;
}

function queryRoute<Params extends { sourceId: string }, Result>(
  deps: LogSearchRouteDeps, schema: z.ZodType<Params>, read: (record: LogSourceRecord, params: Params, deps: LogSearchDeps) => Promise<Result>,
  fromQuery = false,
) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const parsed = schema.safeParse(fromQuery ? req.query : req.body);
    if (!parsed.success) return invalid(reply, parsed.error);
    try {
      const record = deps.store.runtime(parsed.data.sourceId);
      return reply.send(await read(record, parsed.data, { fetch: deps.fetch, signal: clientGone(reply) }));
    } catch (error) {
      return handleError(reply, error);
    }
  };
}

function savedViewOwner(req: FastifyRequest, reply: FastifyReply): string | null {
  return requireBrowserSession(req, reply) ? req.session?.username ?? null : null;
}

export function registerLogWorkbenchRoutes(app: FastifyInstance, deps: LogSearchRouteDeps, preHandler: preHandlerAsyncHookHandler[]): void {
  const options = { preHandler };
  app.get('/api/logs/fields', options, queryRoute(deps, fieldsQuery, (record, _params, deps) => runLogFields(record, deps), true));
  app.post('/api/logs/aggregate', options, queryRoute(deps, aggregateBody, runLogAggregate));
  app.post('/api/logs/patterns', options, queryRoute(deps, queryContextSchema, runLogPatterns));
  app.post('/api/logs/context', options, queryRoute(deps, contextBody, runLogContext));
  app.get('/api/logs/views', options, async (req, reply) => {
    const owner = savedViewOwner(req, reply);
    if (!owner) return reply;
    return reply.send({ writable: !!deps.views, views: deps.views?.list(owner) ?? [] });
  });
  app.post('/api/logs/views', options, async (req, reply) => {
    const owner = savedViewOwner(req, reply);
    if (!owner) return reply;
    if (!deps.views) return reply.code(409).send({ code: 'LOG_VIEWS_READ_ONLY', message: '未配置保存查询的持久状态目录' });
    const parsed = savedViewBody.safeParse(req.body);
    if (!parsed.success) return invalid(reply, parsed.error);
    try {
      deps.store.runtime(parsed.data.query.sourceId);
      return reply.code(201).send(deps.views.create(owner, parsed.data));
    } catch (error) {
      return handleError(reply, error);
    }
  });
  app.delete('/api/logs/views/:id', options, async (req, reply) => {
    const owner = savedViewOwner(req, reply);
    if (!owner) return reply;
    const parsed = savedViewParams.safeParse(req.params);
    if (!parsed.success) return invalid(reply, parsed.error);
    if (!deps.views?.remove(owner, parsed.data.id)) return reply.code(404).send({ code: 'LOG_VIEW_NOT_FOUND' });
    return reply.code(204).send();
  });
}
