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
import { requireAuth, requireBrowserSession, type AuthDeps } from '../../user/middleware.js';
import { sessionHasVerb } from '../../rbac/policy.js';
import {
  decidePolicySchema, idSchema, revokePolicySchema, submitPolicySchema, type DiagnosisPolicyService,
} from '../../logic/diagnosis-policy/service.js';
import { DiagnosisPolicyError, POLICY_ERRORS } from '../../logic/diagnosis-policy/types.js';
import type { DiagnosisTaskStore } from '../../logic/diagnosis/task-store.js';
import { diagnosisTaskAccess } from './diagnosis-tasks.js';

const BASE = '/api/admin/diagnosis-policy';
const paramsSchema = z.object({ id: idSchema }).strict();
const emptyBodySchema = z.object({}).strict();

export interface DiagnosisPolicyRouteDeps extends AuthDeps {
  policy: DiagnosisPolicyService;
  tasks: Pick<DiagnosisTaskStore, 'visibleTaskIds'>;
}

function sendError(req: FastifyRequest, reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof z.ZodError) {
    return reply.code(400).send({ code: 'invalid-policy-input', message: 'Invalid diagnosis policy input.' });
  }
  if (err instanceof DiagnosisPolicyError) {
    const [status, message] = POLICY_ERRORS[err.code];
    return reply.code(status).send({ code: err.code, message });
  }
  req.log.error({ name: err instanceof Error ? err.name : 'Error' }, '诊断策略请求未能完成');
  return reply.code(503).send({ code: 'policy-storage-unavailable', message: 'Diagnosis policy is unavailable.' });
}

type PolicyHandler = (actor: string, req: FastifyRequest) => unknown;
function handle(action: PolicyHandler, { status = 200, human = false } = {}) {
  return async (req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | undefined> => {
    const actor = req.session?.username;
    if (!actor) return reply.code(401).send({ error: 'unauthenticated' });
    if (human && !requireBrowserSession(req, reply)) return undefined;
    reply.header('Cache-Control', 'no-store');
    try {
      return reply.code(status).send(action(actor, req));
    } catch (err) {
      return sendError(req, reply, err);
    }
  };
}

/** 所有路由的 verb 由统一 ROUTE_POLICY 检查；审批与撤销额外要求真人会话。 */
export function registerDiagnosisPolicyRoutes(app: FastifyInstance, deps: DiagnosisPolicyRouteDeps): void {
  const auth = { preHandler: requireAuth(deps) };
  const policy = deps.policy;
  app.get(BASE, auth, handle(() => policy.overview()));
  app.post(`${BASE}/requests`, auth, handle((actor, req) => policy.submit(actor, submitPolicySchema.parse(req.body)), { status: 201 }));
  app.post(`${BASE}/requests/:id/decision`, auth, handle((actor, req) => {
    const { id } = paramsSchema.parse(req.params);
    return policy.decide({ actor, runId: id }, decidePolicySchema.parse(req.body));
  }, { human: true }));
  app.post(`${BASE}/requests/:id/revoke`, auth, handle((actor, req) => {
    const { id } = paramsSchema.parse(req.params);
    return policy.revoke({ actor, runId: id }, revokePolicySchema.parse(req.body));
  }, { human: true }));
  app.get(`${BASE}/quota`, auth, handle((actor) => policy.quota(actor)));
  app.get(`${BASE}/quota/all`, { preHandler: [auth.preHandler, async (req, reply) => {
    if (!req.session || !sessionHasVerb(deps.config.current, req.session, 'admin')) {
      return reply.code(403).send({ error: 'forbidden' });
    }
  }] }, handle(() => policy.quotaAll()));
  app.get(`${BASE}/runs`, auth, handle((actor, req) => {
    const runs = policy.runs(actor);
    const ids = deps.tasks.visibleTaskIds(diagnosisTaskAccess(deps, req.session!), runs.map(({ runId }) => runId));
    return runs.filter(({ runId }) => ids.has(runId));
  }, { human: true }));
  app.get(`${BASE}/catalog`, auth, handle(() => policy.catalog()));
  app.get(`${BASE}/tools`, auth, handle(() => policy.tools()));
  app.post(`${BASE}/tools/run`, auth, handle((actor, req) => policy.runTool(actor, req.body)));
  app.post(`${BASE}/evaluate`, auth, handle((actor, req) => {
    emptyBodySchema.parse(req.body ?? {});
    return policy.evaluate(actor);
  }));
}
