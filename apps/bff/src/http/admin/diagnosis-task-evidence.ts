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

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { DiagnosisTask } from '@skywalking-horizon-ui/api-client';
import { z } from 'zod';
import type { IngestDiagnosisClient } from '../../client/ingest-diagnosis.js';
import { sessionHasVerb } from '../../rbac/policy.js';
import { requireAuth, requireBrowserSession, type AuthDeps } from '../../user/middleware.js';
import type { Session } from '../../user/sessions.js';
import { clientGone } from '../client-gone.js';
import { verifyIngestEvent } from '../../logic/diagnosis/event-verification.js';
import { traceIdSchema } from '../../logic/diagnosis/native-request.js';
import { DiagnosisTaskError, type DiagnosisTaskStore, type TaskAccess } from '../../logic/diagnosis/task-store.js';

const params = z.object({ id: z.string().uuid() });
const eventQuery = z.object({ eventId: z.string().uuid().transform((id) => id.toLowerCase()) }).strict();
const sqlQuery = z.object({ traceId: traceIdSchema }).strict();
const BASE = '/api/diagnosis/tasks/:id/evidence';
const NOT_FOUND = { code: 'not-found' };
const NO_CONTEXT = { code: 'DIAGNOSIS_EVIDENCE_CONTEXT_UNAVAILABLE' };

interface EvidenceRouteDeps extends AuthDeps {
  store: DiagnosisTaskStore;
  ingest: IngestDiagnosisClient;
}

type AccessFor = (session: Session) => TaskAccess;

function readTask(req: FastifyRequest, deps: EvidenceRouteDeps, accessFor: AccessFor): DiagnosisTask | null {
  const parsed = params.safeParse(req.params);
  const session = req.session && deps.sessions.get(req.session.sid);
  if (!parsed.success || !session) return null;
  try {
    return deps.store.read(accessFor(session), parsed.data.id);
  } catch (error) {
    if (error instanceof DiagnosisTaskError && error.code === 'not-found') return null;
    throw error;
  }
}

export function registerTaskEvidenceRoutes(app: FastifyInstance, deps: EvidenceRouteDeps, accessFor: AccessFor): void {
  const auth = { preHandler: requireAuth(deps) };
  app.get(`${BASE}/event`, auth, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!requireBrowserSession(req, reply)) return reply;
    const parsed = eventQuery.safeParse(req.query);
    if (!parsed.success || !params.safeParse(req.params).success) return reply.code(400).send({ code: 'BAD_EVIDENCE_QUERY' });
    const task = readTask(req, deps, accessFor);
    if (!task) return reply.code(404).send(NOT_FOUND);
    const trace = task.report?.trace;
    if (!task.traceId || trace?.coverage !== 'observed' || !trace.context.window) return reply.code(409).send(NO_CONTEXT);
    const result = await verifyIngestEvent(deps.ingest, {
      traceId: task.traceId, window: trace.context.window, eventId: parsed.data.eventId,
    }, clientGone(reply));
    const session = deps.sessions.get(req.session!.sid);
    if (!session || !sessionHasVerb(deps.config.current, session, 'collection:read') || !readTask(req, deps, accessFor)) {
      return reply.code(404).send(NOT_FOUND);
    }
    return reply.send(result);
  });
  app.get(`${BASE}/sql`, auth, (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!requireBrowserSession(req, reply)) return reply;
    const parsed = sqlQuery.safeParse(req.query);
    if (!parsed.success || !params.safeParse(req.params).success) return reply.code(400).send({ code: 'BAD_EVIDENCE_QUERY' });
    const task = readTask(req, deps, accessFor);
    if (!task || task.traceId !== parsed.data.traceId) return reply.code(404).send(NOT_FOUND);
    const check = task.report?.trace?.sqlCheck;
    return check ? reply.send(check) : reply.code(409).send(NO_CONTEXT);
  });
}
