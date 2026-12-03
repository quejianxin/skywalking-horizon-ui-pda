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

import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { EsHttpError } from '../../client/elasticsearch.js';
import { epochMs } from '../../logic/diagnosis/native-request.js';
import { LogRuleValidationError } from '../../logic/log-rules/model.js';
import { LogRuleConflictError, LogRuleNotFoundError } from '../../logic/log-rules/rule-store.js';
import { requireBrowserSession } from '../../user/middleware.js';

export const id = z.string().uuid();
export const idParams = z.object({ id }).strict();
export const pageSize = z.coerce.number().int().min(1).max(100).optional();
export const queryEpoch = z.coerce.number().pipe(epochMs).optional();
export const note = z.string().trim().max(500);

export function input<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new LogRuleValidationError('日志告警请求不合法',
    parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })));
  return parsed.data;
}

export function unavailable(reply: FastifyReply) {
  return reply.code(503).send({ code: 'LOG_RULES_UNAVAILABLE' });
}

export function ruleRoute(run: (req: FastifyRequest, reply: FastifyReply) => unknown, browserOnly = false) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header('Cache-Control', 'no-store');
    if (browserOnly && !requireBrowserSession(req, reply)) return reply;
    try {
      return await run(req, reply);
    } catch (error) {
      if (reply.raw.destroyed || reply.sent) return reply;
      if (error instanceof LogRuleValidationError) {
        return reply.code(400).send({ code: 'BAD_LOG_RULE_REQUEST', message: error.message, details: error.details });
      }
      if (error instanceof LogRuleConflictError) return reply.code(409).send({ code: 'LOG_RULE_CONFLICT', message: error.message });
      if (error instanceof LogRuleNotFoundError) return reply.code(404).send({ code: 'LOG_RULE_NOT_FOUND', message: error.message });
      if (!(error instanceof EsHttpError)) {
        req.log.error({ kind: error instanceof Error ? error.name : 'unknown' }, '日志告警操作失败');
      }
      return unavailable(reply);
    }
  };
}
