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

import {
  closeSync, constants, fstatSync, linkSync, openSync, opendirSync, readSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import type { AgentDeliveryJob, AgentDeliverySelection, AgentDeliveryView } from '@skywalking-horizon-ui/api-client';
import { z } from 'zod';

const MAX_JSON_BYTES = 128 * 1024;
const MAX_DIRECTORY_ENTRIES = 4_000;
const INVENTORY_MAX_AGE_MS = 35_000;
const REQUEST_TTL_MS = 120_000;
const CLOCK_SKEW_MS = 2_000;
const HISTORY_LIMIT = 20;
const KEY_BYTES = 32;
const version = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/);
const id = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const containerId = z.string().regex(/^[0-9a-f]{64}$/);
const epoch = z.number().int().positive().safe();
const startedAt = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u);
export const deliverySelection = z.object({ id, containerId, expectedVersion: version, expectedStartedAt: startedAt, version, executorId: id }).strict();
const requestSchema = z.object({ id, containerId, version, expectedVersion: version, expectedStartedAt: startedAt.optional(),
  actor: z.string().min(1).max(256), submittedAt: epoch, executorId: id, signature: z.string().regex(/^[0-9a-f]{64}$/),
}).strict();
const resultSchema = z.object({ id, containerId, version,
  state: z.enum(['running', 'succeeded', 'failed', 'expired', 'interrupted']), updatedAt: epoch,
  code: z.enum(['target-changed', 'version-unavailable', 'activation-failed', 'restart-failed', 'health-failed', 'expired', 'interrupted']).optional(),
}).strict();
const targetSchema = z.object({ containerId, name: z.string().min(1).max(256), currentVersion: version.nullable(),
  startedAt: startedAt.optional(), versions: z.array(version).max(50) }).strict();
const hostName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/u).optional();
const inventorySchema = z.object({ executorId: id, hostName, updatedAt: epoch, targets: z.array(targetSchema).max(100) }).strict();
type Inventory = z.infer<typeof inventorySchema>;
type Request = z.infer<typeof requestSchema>;

function matchesInventory(selection: AgentDeliverySelection, inventory: Inventory): boolean {
  const target = inventory.targets.find(({ containerId }) => containerId === selection.containerId);
  return inventory.executorId === selection.executorId && target !== undefined
    && target.currentVersion === selection.expectedVersion && selection.version !== selection.expectedVersion
    && target.versions.includes(selection.version)
    && target.startedAt !== undefined && target.startedAt === selection.expectedStartedAt;
}

export class AgentDeliveryError extends Error {
  constructor(readonly code: 'AGENT_DELIVERY_UNAVAILABLE' | 'AGENT_TARGET_CHANGED' | 'AGENT_DELIVERY_BUSY' | 'AGENT_REQUEST_CONFLICT') {
    super(code);
  }
}

function fileMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function readJson(path: string): unknown {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if (fileMissing(error)) return null; throw error; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_JSON_BYTES) throw new Error('下发记录格式非法');
    const bytes = Buffer.alloc(MAX_JSON_BYTES + 1);
    const size = readSync(fd, bytes, 0, bytes.length, 0);
    if (size !== stat.size) throw new Error('下发记录长度不一致');
    return JSON.parse(bytes.toString('utf8', 0, size)) as unknown;
  } finally { closeSync(fd); }
}

function signingKey(path: string | undefined): Buffer {
  if (!path || !isAbsolute(path)) throw new Error('Agent 下发签名密钥须为绝对路径');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size !== KEY_BYTES || (stat.mode & 0o007) !== 0 || (stat.mode & 0o022) !== 0) {
      throw new Error('Agent 下发签名密钥必须是长度为 32 字节且不允许其他用户读取或写入的普通文件');
    }
    const key = Buffer.alloc(KEY_BYTES);
    if (readSync(fd, key, 0, key.length, 0) !== KEY_BYTES) throw new Error('Agent 下发签名密钥长度不一致');
    return key;
  } finally { closeSync(fd); }
}

function sign(data: Omit<Request, 'signature'>, key: Buffer): string {
  const { id: requestId, containerId: target, expectedVersion, version: next, actor, submittedAt, executorId, expectedStartedAt } = data;
  // 只有带运行代际的新请求追加该字段；旧请求的签名载荷不变。
  const message = JSON.stringify([requestId, target, expectedVersion, next, actor, submittedAt, executorId,
    ...(expectedStartedAt === undefined ? [] : [expectedStartedAt])]);
  return createHmac('sha256', key).update(message).digest('hex');
}

function writeExclusive(path: string, value: Request): void {
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(value), { flag: 'wx', mode: 0o640 });
  try { linkSync(temp, path); } finally { unlinkSync(temp); }
}

export class AgentDeliveryStore {
  private readonly key: Buffer | null;

  constructor(private readonly directory?: string, keyFile?: string, private readonly clock = Date.now) {
    if (directory && !isAbsolute(directory)) throw new Error('Agent 手动下发目录须为绝对路径');
    this.key = directory ? signingKey(keyFile) : null;
  }

  private inventory(now: number): Inventory | null {
    if (!this.directory) return null;
    const parsed = inventorySchema.safeParse(readJson(join(this.directory, 'inventory.json')));
    if (!parsed.success || now - parsed.data.updatedAt > INVENTORY_MAX_AGE_MS || parsed.data.updatedAt - now > CLOCK_SKEW_MS) return null;
    return parsed.data;
  }

  private readRequest(key: string): Request | null {
    const parsed = requestSchema.safeParse(readJson(join(this.directory!, 'requests', `${key}.json`)));
    if (!this.key || !parsed.success || parsed.data.id !== key) return null;
    const { signature, ...data } = parsed.data;
    return timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(sign(data, this.key), 'hex')) ? parsed.data : null;
  }

  private *requests(): Generator<Request> {
    const dir = opendirSync(join(this.directory!, 'requests'));
    let seen = 0;
    try {
      for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
        if (++seen > MAX_DIRECTORY_ENTRIES) throw new AgentDeliveryError('AGENT_DELIVERY_UNAVAILABLE');
        const key = entry.name.endsWith('.json') ? entry.name.slice(0, -5) : '';
        if (!entry.isFile() || !id.safeParse(key).success) continue;
        const request = this.readRequest(key);
        if (request) yield request;
      }
    } finally { dir.closeSync(); }
  }

  private job(request: Request, now: number): AgentDeliveryJob {
    const { id: key, containerId: target, version: next, submittedAt } = request;
    const parsed = resultSchema.safeParse(readJson(join(this.directory!, 'results', `${key}.json`)));
    const base = { id: key, containerId: target, version: next, submittedAt };
    if (parsed.success && parsed.data.id === key && parsed.data.containerId === target && parsed.data.version === next) {
      const { state, updatedAt, code } = parsed.data;
      return { ...base, state, updatedAt, code };
    }
    if (now - submittedAt > REQUEST_TTL_MS) return { ...base, state: 'expired', updatedAt: submittedAt + REQUEST_TTL_MS };
    return { ...base, state: 'queued', updatedAt: submittedAt };
  }

  view(actor: string): AgentDeliveryView {
    if (!this.directory) return { state: 'unconfigured', targets: [], jobs: [] };
    const now = this.clock();
    const inventory = this.inventory(now);
    const jobs = [...this.requests()].filter((request) => request.actor === actor)
      .sort((left, right) => right.submittedAt - left.submittedAt).slice(0, HISTORY_LIMIT).map((request) => this.job(request, now));
    return { state: inventory ? 'available' : 'unavailable', executorId: inventory?.executorId,
      hostName: inventory?.hostName, targets: inventory?.targets ?? [], jobs };
  }

  submit(selection: AgentDeliverySelection, actor: string): AgentDeliveryJob {
    if (!this.directory || !this.key) throw new AgentDeliveryError('AGENT_DELIVERY_UNAVAILABLE');
    const now = this.clock();
    const prior = this.readRequest(selection.id);
    if (prior) return this.retry(prior, selection, actor, now);
    this.checkSelection(selection, now);
    const data = { ...selection, actor, submittedAt: now };
    const request = requestSchema.parse({ ...data, signature: sign(data, this.key) });
    try { writeExclusive(join(this.directory, 'requests', `${request.id}.json`), request); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const existing = this.readRequest(selection.id);
      if (!existing) throw new AgentDeliveryError('AGENT_REQUEST_CONFLICT');
      return this.retry(existing, selection, actor, now);
    }
    return this.job(request, now);
  }

  private retry(prior: Request, selection: AgentDeliverySelection, actor: string, now: number): AgentDeliveryJob {
    if (prior.actor !== actor || prior.containerId !== selection.containerId || prior.version !== selection.version
        || prior.expectedVersion !== selection.expectedVersion || prior.executorId !== selection.executorId
        || prior.expectedStartedAt !== selection.expectedStartedAt) {
      throw new AgentDeliveryError('AGENT_REQUEST_CONFLICT');
    }
    return this.job(prior, now);
  }

  private checkSelection(selection: AgentDeliverySelection, now: number): void {
    const inventory = this.inventory(now);
    if (!inventory) throw new AgentDeliveryError('AGENT_DELIVERY_UNAVAILABLE');
    if (!matchesInventory(selection, inventory)) throw new AgentDeliveryError('AGENT_TARGET_CHANGED');
    for (const request of this.requests()) {
      if (request.containerId !== selection.containerId) continue;
      const { state } = this.job(request, now);
      if (state === 'queued' || state === 'running') throw new AgentDeliveryError('AGENT_DELIVERY_BUSY');
    }
  }
}
