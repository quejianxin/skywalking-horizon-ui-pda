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

import type { FastifyInstance } from 'fastify';
import type { DiagnosisAuditEvent, DiagnosisAuditFilter } from '@skywalking-horizon-ui/api-client';
import { z } from 'zod';
import { requireAuth, requireBrowserSession, type AuthDeps } from '../../user/middleware.js';
import { sessionHasVerb } from '../../rbac/policy.js';
import { epochMs } from '../../logic/diagnosis/native-request.js';

const MAX_EVENTS = 100;
const label = (max: number) => z.string().min(1).max(max).regex(/^[^\p{C}]+$/u);
const schema = z.object({
  fromMs: z.coerce.number().pipe(epochMs).optional(), toMs: z.coerce.number().pipe(epochMs).optional(),
  actor: label(256).optional(), action: label(128).optional(), result: z.enum(['success', 'denied', 'failed']).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_EVENTS).optional(),
}).strict().refine(({ fromMs, toMs }) => fromMs === undefined || toMs === undefined || fromMs <= toMs);

export type AuditReader = (filter: DiagnosisAuditFilter) => readonly DiagnosisAuditEvent[];

export function registerDiagnosisAuditRoute(app: FastifyInstance, deps: AuthDeps, readers: readonly AuditReader[]): void {
  app.get('/api/admin/diagnosis-audit', { preHandler: requireAuth(deps) }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!requireBrowserSession(req, reply)) return reply;
    const query = schema.safeParse(req.query);
    if (!query.success) return reply.code(400).send({ code: 'BAD_DIAGNOSIS_AUDIT_FILTER' });
    const session = req.session!;
    const mayReadAll = sessionHasVerb(deps.config.current, session, 'admin');
    if (!mayReadAll && query.data.actor !== undefined && query.data.actor !== session.username) return { events: [] };
    const filter = mayReadAll ? query.data : { ...query.data, actor: session.username };
    const limit = filter.limit ?? MAX_EVENTS;
    try {
      const events = readers.flatMap((read) => read(filter)).sort((a, b) => b.atMs - a.atMs).slice(0, limit);
      return { events };
    } catch (error) {
      req.log.error({ kind: error instanceof Error ? error.name : 'unknown' }, '诊断审计读取失败');
      return reply.code(503).send({ code: 'DIAGNOSIS_AUDIT_UNAVAILABLE' });
    }
  });
}
