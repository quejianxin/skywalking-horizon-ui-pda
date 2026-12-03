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
import type { FetchLike } from '@skywalking-horizon-ui/api-client';
import { z } from 'zod';
import type { AuthDeps } from '../../user/middleware.js';
import { requireAuth } from '../../user/middleware.js';
import { sessionHasVerb } from '../../rbac/policy.js';
import { clientGone } from '../client-gone.js';
import { readNativeDiagnosis, type NativeDiagnosisRequest } from '../../logic/diagnosis/read-native.js';

import { nativeDiagnosisSchema } from '../../logic/diagnosis/native-request.js';

const query = z.object({
  source: z.literal('native'),
  stage: z.enum(['default', 'cold']),
  startMs: z.string().optional(),
  endMs: z.string().optional(),
  step: z.string().optional(),
}).strict();

export interface DiagnosisRouteDeps extends AuthDeps {
  fetch?: FetchLike;
  tasksEnabled?: boolean;
}

function resolveRequest(traceId: string, input: unknown): NativeDiagnosisRequest | null {
  const parsed = query.safeParse(input);
  if (!parsed.success) return null;
  const { stage, startMs, endMs, step } = parsed.data;
  const window = startMs === undefined && endMs === undefined && step === undefined
    ? null : { startMs: Number(startMs), endMs: Number(endMs), step };
  const request = nativeDiagnosisSchema.safeParse({ traceId, context: { stage, window } });
  return request.success ? request.data : null;
}

function requireTraceRead(deps: DiagnosisRouteDeps) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    if (!req.session || !sessionHasVerb(deps.config.current, req.session, 'traces:read')) {
      return reply.code(403).send({ error: 'permission_denied', verb: 'traces:read' });
    }
  };
}

export function registerDiagnosisRoutes(app: FastifyInstance, deps: DiagnosisRouteDeps): void {
  const preHandler = [requireAuth(deps), requireTraceRead(deps)];
  app.get('/api/diagnosis/status', { preHandler }, async () => ({ enabled: true, tasksEnabled: deps.tasksEnabled === true }));
  app.get<{ Params: { traceId: string } }>(
    '/api/diagnosis/traces/:traceId', { preHandler },
    async (req, reply) => {
      const input = resolveRequest(req.params.traceId, req.query);
      if (!input) {
        return reply.code(400).send({ code: 'BAD_TRACE_CONTEXT', message: 'Trace ID、来源、阶段或时间范围不合法' });
      }
      const signal = clientGone(reply);
      try {
        const bundle = await readNativeDiagnosis(input, { ...deps, signal });
        return reply.header('Cache-Control', 'no-store').send({ ...bundle, tasksEnabled: deps.tasksEnabled === true });
      } catch (error) {
        if (signal.aborted) return reply;
        // 上游错误可能包含服务地址或原始证据，不写入用户可见的错误或审计。
        req.log.warn({ kind: error instanceof Error ? error.name : 'unknown' }, '原生 Trace 诊断读取失败');
        return reply.code(502).send({ code: 'DIAGNOSIS_TRACE_UNREACHABLE', message: '未能从 OAP 读取原生 Trace' });
      }
    },
  );
}
