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

import { Readable } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';
import type { DiagnosisTask } from '@skywalking-horizon-ui/api-client';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { DiagnosisTaskError, type DiagnosisTaskStore, type TaskAccess } from '../../logic/diagnosis/task-store.js';
import type { DiagnosisTaskWorker } from '../../logic/diagnosis/task-worker.js';
import { requireAuth, requireBrowserSession, type AuthDeps } from '../../user/middleware.js';
import type { Session } from '../../user/sessions.js';
import { clientGone } from '../client-gone.js';

const TASK_ID = z.object({ id: z.string().uuid() }).strict();
const MAX_SUBSCRIBERS = 32;
const MAX_PER_ACTOR = 4;
const REFRESH_MS = 750;
const STREAM_MS = 45_000;
const HEARTBEAT_TICKS = 12;

interface TaskLiveDeps extends AuthDeps {
  store: DiagnosisTaskStore;
  worker: DiagnosisTaskWorker;
}

type TaskReader = () => DiagnosisTask | null;

function readAllowed(read: () => DiagnosisTask): DiagnosisTask | null {
  try {
    return read();
  } catch (error) {
    if (error instanceof DiagnosisTaskError && error.code === 'not-found') return null;
    throw error;
  }
}

function isActive(task: DiagnosisTask): boolean {
  return task.status === 'queued' || task.status === 'running';
}

function eventId(task: DiagnosisTask): string {
  return `${task.status}:${task.checkpoint?.sequence ?? 0}`;
}

async function* events(read: TaskReader, last: string, signal: AbortSignal): AsyncGenerator<string> {
  let sent = last;
  let idle = 0;
  while (!signal.aborted) {
    const task = read();
    if (!task) {
      yield 'event: revoked\ndata: {}\n\n';
      return;
    }
    const id = eventId(task);
    if (id !== sent || !isActive(task)) {
      sent = id;
      idle = 0;
      yield `id: ${id}\nevent: task\ndata: ${JSON.stringify(task)}\n\n`;
    } else if (++idle >= HEARTBEAT_TICKS) {
      idle = 0;
      yield ': keep-alive\n\n';
    }
    if (!isActive(task)) return;
    try {
      await wait(REFRESH_MS, undefined, { signal });
    } catch (error) {
      if (signal.aborted) return;
      throw error;
    }
  }
}

class TaskSubscribers {
  private readonly byActor = new Map<string, number>();
  private count = 0;

  reserve(actor: string): (() => void) | null {
    const mine = this.byActor.get(actor) ?? 0;
    if (this.count >= MAX_SUBSCRIBERS || mine >= MAX_PER_ACTOR) return null;
    this.count++;
    this.byActor.set(actor, mine + 1);
    return () => {
      this.count--;
      const previous = this.byActor.get(actor) ?? 0;
      if (previous <= 1) this.byActor.delete(actor);
      else this.byActor.set(actor, previous - 1);
    };
  }
}

function unavailable(reply: FastifyReply) {
  return reply.code(404).send({ code: 'not-found' });
}

function sendEvents(reply: FastifyReply, read: TaskReader, last: string, signal: AbortSignal, release: () => void) {
  if (signal.aborted) {
    release();
    if (reply.raw.destroyed || reply.raw.writableFinished) return reply;
    return reply.code(503).send({ code: 'DIAGNOSIS_STREAM_CLOSING' });
  }
  const stream = Readable.from(events(read, last, signal));
  // 背压下迭代器可能停在 yield，不能只取消下一轮等待。
  const abort = () => {
    stream.destroy();
    if (!reply.raw.writableFinished && !reply.raw.destroyed) reply.raw.destroy();
  };
  signal.addEventListener('abort', abort, { once: true });
  reply.raw.once('close', () => {
    signal.removeEventListener('abort', abort);
    release();
  });
  return reply.type('text/event-stream; charset=utf-8').header('Cache-Control', 'no-store, no-transform')
    .header('X-Accel-Buffering', 'no').send(stream);
}

export function registerDiagnosisTaskLiveRoutes(
  app: FastifyInstance, root: string, deps: TaskLiveDeps, access: (session: Session) => TaskAccess,
): void {
  const preHandler = requireAuth(deps);
  const closing = new AbortController();
  const subscribers = new TaskSubscribers();
  app.addHook('preClose', async () => { closing.abort(); });
  app.get(`${root}/:id/stream`, { preHandler, exposeHeadRoute: false }, (req, reply) => {
    if (!requireBrowserSession(req, reply)) return reply;
    if (closing.signal.aborted) return reply.code(503).send({ code: 'DIAGNOSIS_STREAM_CLOSING' });
    const params = TASK_ID.safeParse(req.params);
    if (!params.success) return reply.code(400).send({ code: 'BAD_DIAGNOSIS_TASK' });
    const { sid, username } = req.session!;
    const read = () => {
      const session = deps.sessions.get(sid);
      if (session?.username !== username) return null;
      return readAllowed(() => deps.store.read(access(session), params.data.id));
    };
    if (!read()) return unavailable(reply);
    const release = subscribers.reserve(username);
    if (!release) return reply.code(429).send({ code: 'DIAGNOSIS_STREAM_BUSY' });
    const signal = AbortSignal.any([closing.signal, clientGone(reply), AbortSignal.timeout(STREAM_MS)]);
    const prior = req.headers['last-event-id'];
    const last = typeof prior === 'string' && /^[a-z]+:\d{1,5}$/.test(prior) ? prior : '';
    return sendEvents(reply, read, last, signal, release);
  });
  app.post(`${root}/:id/cancel`, { preHandler }, (req, reply) => {
    if (!requireBrowserSession(req, reply)) return reply;
    const params = TASK_ID.safeParse(req.params);
    if (!params.success) return reply.code(400).send({ code: 'BAD_DIAGNOSIS_TASK' });
    try {
      const task = deps.store.cancel(access(req.session!), params.data.id);
      deps.worker.cancel(task.id);
      return reply.header('Cache-Control', 'no-store').send(task);
    } catch (error) {
      if (!(error instanceof DiagnosisTaskError)) throw error;
      if (error.code === 'not-found') return unavailable(reply);
      return reply.code(409).send({ code: error.code });
    }
  });
}
