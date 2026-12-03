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
import type { IngestDiagnosisClient } from '../../client/ingest-diagnosis.js';
import { readCollectionOverview } from '../../logic/collection/overview.js';
import { agentIdSchema, createRolloutSchema, reportSchema, RolloutRejected } from '../../logic/collection/rollout.js';
import type { CollectionStore } from '../../logic/collection/store.js';
import type { AuthDeps } from '../../user/middleware.js';
import { requireAuth } from '../../user/middleware.js';
import { clientGone } from '../client-gone.js';

const BASE = '/api/admin/collection';
const ROLLOUTS = `${BASE}/rollouts`;
const ROLLOUT = `${ROLLOUTS}/:id`;
const DECIMAL = /^\d{1,16}$/;
const eventQuery = z.object({ limit: z.string().regex(DECIMAL).transform(Number).pipe(z.number().int().min(1).max(200)).optional() }).strict();
const recentRollouts = z.object({ before: z.string().regex(DECIMAL).transform(Number).pipe(z.number().int().positive().safe()).optional() }).strict();
const releaseId = z.object({ id: z.string().uuid() });
const agentReleaseId = releaseId.extend({ agentId: agentIdSchema });
const BAD_INPUT = { code: 'COLLECTION_BAD_INPUT' };
const STORAGE_UNAVAILABLE = { code: 'COLLECTION_STORAGE_UNAVAILABLE' };

export interface CollectionDeps extends AuthDeps {
  ingest: IngestDiagnosisClient;
  store?: CollectionStore;
}

export function registerCollectionRoutes(app: FastifyInstance, deps: CollectionDeps): void {
  const { ingest, store } = deps;
  const auth = requireAuth(deps);
  if (store) app.addHook('onClose', () => store.close());

  app.get(`${BASE}/overview`, { preHandler: auth }, async (req, reply) => {
    const query = eventQuery.safeParse(req.query);
    if (!query.success) return reply.code(400).send(BAD_INPUT);
    return readCollectionOverview(ingest, query.data.limit ?? 50, clientGone(reply));
  });

  app.get(ROLLOUTS, { preHandler: auth }, async (req, reply) => {
    const query = recentRollouts.safeParse(req.query);
    if (!query.success) return reply.code(400).send(BAD_INPUT);
    return handleStore(req, reply, store, (db) => db.list(25, query.data.before));
  });

  app.get(ROLLOUT, { preHandler: auth }, async (req, reply) => {
    const params = releaseId.safeParse(req.params);
    if (!params.success) return reply.code(400).send(BAD_INPUT);
    return handleStore(req, reply, store, (db) => db.get(params.data.id));
  });

  app.post(ROLLOUTS, { preHandler: auth }, async (req, reply) => {
    const actor = writeActor(req, reply);
    if (!actor) return;
    const input = createRolloutSchema.safeParse(req.body);
    if (!input.success) return reply.code(400).send(BAD_INPUT);
    return handleStore(req, reply, store, (db) => reply.code(201).send(db.create(input.data, actor)));
  });

  app.post(`${ROLLOUT}/agents/:agentId`, { preHandler: auth }, async (req, reply) => {
    const actor = writeActor(req, reply);
    if (!actor) return;
    const params = agentReleaseId.safeParse(req.params);
    const input = reportSchema.safeParse(req.body);
    if (!params.success || !input.success) return reply.code(400).send(BAD_INPUT);
    return handleStore(req, reply, store, (db) => db.report(params.data.id, params.data.agentId, input.data, actor));
  });
}

function writeActor(req: FastifyRequest, reply: FastifyReply): string | undefined {
  // 灰度是人工登记，机器令牌不能作为操作员会话代行。
  if (req.authKind === 'session' && req.session?.username) return req.session.username;
  reply.code(403).send({ code: 'COLLECTION_SESSION_REQUIRED' });
  return undefined;
}

function handleStore<T>(req: FastifyRequest, reply: FastifyReply, store: CollectionStore | undefined, run: (db: CollectionStore) => T) {
  if (!store) return reply.code(503).send(STORAGE_UNAVAILABLE);
  try {
    return run(store);
  } catch (error) {
    if (error instanceof RolloutRejected) {
      return reply.code(error.code === 'COLLECTION_NOT_FOUND' ? 404 : 409).send({ code: error.code });
    }
    req.log.error('采集治理存储操作失败');
    return reply.code(503).send(STORAGE_UNAVAILABLE);
  }
}
