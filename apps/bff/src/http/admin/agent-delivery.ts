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
import { AgentDeliveryError, type AgentDeliveryStore, deliverySelection } from '../../logic/collection/agent-delivery.js';
import { type AuthDeps, requireAuth, requireBrowserSession } from '../../user/middleware.js';

const PATH = '/api/admin/collection/agent-delivery';
const UNAVAILABLE = 'AGENT_DELIVERY_UNAVAILABLE';

export function registerAgentDeliveryRoutes(app: FastifyInstance, deps: AuthDeps, store: AgentDeliveryStore): void {
  const preHandler = requireAuth(deps);
  app.get(PATH, { preHandler }, (req, reply) => {
    if (!requireBrowserSession(req, reply)) return reply;
    return run(req, reply, () => store.view(req.session!.username));
  });
  app.post(PATH, { preHandler }, (req, reply) => {
    if (!requireBrowserSession(req, reply)) return reply;
    const input = deliverySelection.safeParse(req.body);
    if (!input.success) return reply.code(400).send({ code: 'AGENT_DELIVERY_BAD_INPUT' });
    return run(req, reply, () => reply.code(202).send(store.submit(input.data, req.session!.username)));
  });
}

function run(req: FastifyRequest, reply: FastifyReply, action: () => unknown): unknown {
  reply.header('Cache-Control', 'no-store');
  try { return action(); }
  catch (error) {
    if (error instanceof AgentDeliveryError) {
      return reply.code(error.code === UNAVAILABLE ? 503 : 409).send({ code: error.code });
    }
    req.log.error({ kind: error instanceof Error ? error.name : 'unknown' }, 'Agent 手动下发记录不可用');
    return reply.code(503).send({ code: UNAVAILABLE });
  }
}
