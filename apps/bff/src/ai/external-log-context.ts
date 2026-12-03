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

import type { FastifyRequest } from 'fastify';
import type { VerbSubject } from '../rbac/policy.js';
import type { AuthDeps } from '../user/middleware.js';
import type { ExternalLogContext, ExternalLogSourceReader } from './lib/tools/external-logs/runtime.js';

export interface ExternalLogRouteDeps {
  logSources?: ExternalLogSourceReader;
}

export function externalLogContext(
  deps: AuthDeps & ExternalLogRouteDeps,
  req: FastifyRequest,
  signal: AbortSignal,
): ExternalLogContext | undefined {
  const { session, authKind, tokenId, headers, id } = req;
  const { logSources, config } = deps;
  if (!logSources || !session || !authKind) return undefined;
  const { sid, username } = session;
  const authorization = headers.authorization;

  return {
    store: logSources,
    config,
    actor: username,
    requestId: id,
    signal,
    async resolveSubject(): Promise<VerbSubject | null> {
      if (authKind === 'session') {
        const live = deps.sessions.get(sid);
        return live?.username === username ? live : null;
      }
      const live = authKind === 'oauth-token'
        ? await deps.oauthTokens?.resolve(authorization)
        : await deps.tokens?.resolve(authorization);
      return live?.username === username && live.tokenId === tokenId ? live : null;
    },
  };
}
