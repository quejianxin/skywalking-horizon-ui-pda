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

import type { IncidentCaptureResponse } from '@skywalking-horizon-ui/api-client';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { IncidentCaptureStore } from '../../logic/incident-capture/store.js';
import { epochMs } from '../../logic/diagnosis/native-request.js';
import { incidentCursor } from '../../logic/log-rules/cursor.js';
import type { IncidentStore } from '../../logic/log-rules/incident-store.js';
import { requireAuth, type AuthDeps } from '../../user/middleware.js';
import { id, idParams, input, note, pageSize, queryEpoch, ruleRoute, unavailable } from './log-rule-http.js';

const ROOT = '/api/log-incidents';
const DETAIL = `${ROOT}/:id`;
const querySchema = z.object({ status: z.enum(['open', 'closed', 'all']).optional(), ruleId: id.optional(),
  severity: z.enum(['P1', 'P2', 'P3', 'P4']).optional(), fromMs: queryEpoch, toMs: queryEpoch,
  limit: pageSize, beforeOpenedAt: queryEpoch, after: incidentCursor.optional() }).strict()
  .refine(({ fromMs, toMs }) => fromMs === undefined || toMs === undefined || fromMs < toMs)
  .refine(({ after, beforeOpenedAt }) => !after || beforeOpenedAt === undefined);
const ack = z.object({ note }).strict();
const silence = z.object({ untilMs: epochMs }).strict();

interface LogIncidentDeps extends AuthDeps {
  incidents?: IncidentStore;
  captures?: IncidentCaptureStore;
  captureEnabled?: boolean;
}

export function registerLogIncidentRoutes(app: FastifyInstance, deps: LogIncidentDeps): void {
  const auth = { preHandler: requireAuth(deps) };
  const { incidents } = deps;
  app.get(ROOT, auth, ruleRoute((req) => {
    const { after: cursor, ...query } = input(querySchema, req.query);
    return incidents?.listIncidents({ ...query, cursor }) ?? { incidents: [], nextBeforeOpenedAt: null, nextCursor: null };
  }));
  app.get(DETAIL, auth, ruleRoute((req, reply) => incidents?.getIncident(input(idParams, req.params).id) ?? unavailable(reply)));
  app.get(`${DETAIL}/capture`, auth, ruleRoute((req, reply) => {
    const { id: incidentId } = input(idParams, req.params);
    const enabled = deps.captureEnabled ?? false;
    if (!incidents || (enabled && !deps.captures)) return unavailable(reply);
    incidents.requireIncident(incidentId);
    return { enabled, capture: deps.captures?.read(incidentId) ?? null } satisfies IncidentCaptureResponse;
  }));
  app.post(`${DETAIL}/ack`, auth, ruleRoute((req, reply) => {
    if (!incidents) return unavailable(reply);
    return incidents.ackIncident(input(idParams, req.params).id, req.session!.username, input(ack, req.body).note);
  }, true));
  app.post(`${DETAIL}/silence`, auth, ruleRoute((req, reply) => {
    if (!incidents) return unavailable(reply);
    return incidents.silenceIncident(input(idParams, req.params).id, req.session!.username, input(silence, req.body).untilMs);
  }, true));
}
