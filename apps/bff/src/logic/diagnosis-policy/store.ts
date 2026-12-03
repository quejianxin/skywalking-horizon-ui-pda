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

import { closeSync, constants, fstatSync, mkdirSync, openSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ApprovedModelBinding } from './model.js';
import {
  POLICY_PAGE_LIMIT, type FrozenDiagnosisRun, type PolicyAuditEvent, type PolicyAuditFilter,
  type PolicyDecision, type PolicyMode, type PolicyRequest, type RunRef,
} from './types.js';

const DATABASE_BUSY_MS = 2_000;
const PRIVATE_FILE_MODE = 0o600;
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS policy_request (
    id TEXT PRIMARY KEY, base_version INTEGER NOT NULL, mode TEXT NOT NULL,
    target_ref TEXT, model_revision TEXT,
    status TEXT NOT NULL DEFAULT 'pending', version INTEGER UNIQUE,
    requested_by TEXT NOT NULL, requested_at_ms INTEGER NOT NULL,
    decided_by TEXT, decided_at_ms INTEGER, decision_reason TEXT,
    revoked_by TEXT, revoked_at_ms INTEGER, revocation_reason TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS policy_request_recent ON policy_request(requested_at_ms DESC);
  CREATE TABLE IF NOT EXISTS policy_run (
    run_id TEXT PRIMARY KEY, actor TEXT NOT NULL, policy_version INTEGER NOT NULL,
    mode TEXT NOT NULL, approved_model_ref TEXT REFERENCES policy_request(id), frozen_at_ms INTEGER NOT NULL,
    started_at_ms INTEGER
  ) STRICT;
  CREATE INDEX IF NOT EXISTS policy_run_actor ON policy_run(actor, frozen_at_ms DESC);
  CREATE TABLE IF NOT EXISTS policy_audit (
    seq INTEGER PRIMARY KEY, at_ms INTEGER NOT NULL, actor TEXT NOT NULL,
    action TEXT NOT NULL, result TEXT NOT NULL, object_ref TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS policy_audit_time ON policy_audit(at_ms DESC, seq DESC);
  CREATE INDEX IF NOT EXISTS policy_audit_actor ON policy_audit(actor, at_ms DESC, seq DESC);
  CREATE TABLE IF NOT EXISTS policy_quota (
    actor TEXT NOT NULL, day TEXT NOT NULL, runs INTEGER NOT NULL DEFAULT 0, model_calls INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(actor, day)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS policy_quota_day ON policy_quota(day, actor);
  CREATE TABLE IF NOT EXISTS policy_model_call (
    run_id TEXT PRIMARY KEY REFERENCES policy_run(run_id), call_id TEXT NOT NULL UNIQUE
  ) STRICT;
  CREATE TABLE IF NOT EXISTS policy_investigation_call (
    run_id TEXT NOT NULL REFERENCES policy_model_call(run_id), ordinal INTEGER NOT NULL,
    call_id TEXT NOT NULL UNIQUE, PRIMARY KEY(run_id, ordinal)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS policy_circuit (
    target_ref TEXT PRIMARY KEY, failures INTEGER NOT NULL DEFAULT 0, open_until_ms INTEGER NOT NULL DEFAULT 0,
    call_id TEXT, lease_until_ms INTEGER NOT NULL DEFAULT 0
  ) STRICT;
`;
const REQUEST_FIELDS = `
  id, base_version AS baseVersion, mode, status, version, requested_by AS requestedBy,
  requested_at_ms AS requestedAtMs, decided_by AS decidedBy, decided_at_ms AS decidedAtMs,
  decision_reason AS decisionReason, revoked_by AS revokedBy, revoked_at_ms AS revokedAtMs,
  revocation_reason AS revocationReason
`;
const PRIVATE_REQUEST_FIELDS = `${REQUEST_FIELDS}, target_ref AS targetRef, model_revision AS modelRevision`;
const RUN_FIELDS = `
  run_id AS runId, actor, policy_version AS policyVersion, mode,
  approved_model_ref AS approvedModelRef, frozen_at_ms AS frozenAtMs, started_at_ms AS startedAtMs
`;

type StoredPolicy = PolicyRequest & { targetRef: string | null; modelRevision: string | null };
export function approvalBinding(policy: StoredPolicy | null): ApprovedModelBinding | null {
  return policy?.targetRef ? { targetRef: policy.targetRef, revision: policy.modelRevision } : null;
}

function ensurePrivateDatabase(filePath: string): void {
  if (!isAbsolute(filePath)) throw new Error('诊断策略数据库必须使用独立的绝对路径');
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const fd = openSync(filePath, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, PRIVATE_FILE_MODE);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0) throw new Error('诊断策略数据库必须为仅所有者可访问的普通文件');
  } finally {
    closeSync(fd);
  }
}

export class PolicyStore {
  readonly db: DatabaseSync;

  constructor(filePath: string) {
    if (filePath !== ':memory:') ensurePrivateDatabase(filePath);
    this.db = new DatabaseSync(filePath, { timeout: DATABASE_BUSY_MS });
    try {
      this.db.exec(SCHEMA);
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  transaction<T>(action: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }

  record(event: PolicyAuditEvent): void {
    this.db.prepare('INSERT INTO policy_audit(at_ms, actor, action, result, object_ref) VALUES (?, ?, ?, ?, ?)')
      .run(event.atMs, event.actor, event.action, event.result, event.objectRef);
  }

  audit(filter: PolicyAuditFilter): PolicyAuditEvent[] {
    const from = filter.fromMs ?? 0;
    const to = filter.toMs ?? Number.MAX_SAFE_INTEGER;
    const predicates = [
      ...(filter.actor === undefined ? [] : [{ sql: 'actor = ?', value: filter.actor }]),
      ...(filter.action === undefined ? [] : [{ sql: 'action = ?', value: filter.action }]),
      ...(filter.result === undefined ? [] : [{ sql: 'result = ?', value: filter.result }]),
    ];
    const where = predicates.map(({ sql }) => `AND ${sql}`).join(' ');
    return this.db.prepare(`SELECT at_ms AS atMs, actor, action, result, object_ref AS objectRef FROM policy_audit
      WHERE at_ms BETWEEN ? AND ? ${where} ORDER BY at_ms DESC, seq DESC LIMIT ?`)
      .all(from, to, ...predicates.map(({ value }) => value), filter.limit ?? POLICY_PAGE_LIMIT) as unknown as PolicyAuditEvent[];
  }

  listRequests(): PolicyRequest[] {
    return this.db.prepare(`SELECT ${REQUEST_FIELDS} FROM policy_request ORDER BY requested_at_ms DESC, rowid DESC LIMIT ?`)
      .all(POLICY_PAGE_LIMIT) as unknown as PolicyRequest[];
  }

  latest(): StoredPolicy | null {
    return this.db.prepare(`SELECT ${PRIVATE_REQUEST_FIELDS} FROM policy_request WHERE version IS NOT NULL ORDER BY version DESC LIMIT 1`)
      .get() as unknown as StoredPolicy | undefined ?? null;
  }

  getRequest(id: string): StoredPolicy | null {
    return this.db.prepare(`SELECT ${PRIVATE_REQUEST_FIELDS} FROM policy_request WHERE id = ?`)
      .get(id) as unknown as StoredPolicy | undefined ?? null;
  }

  getVersion(version: number): StoredPolicy | null {
    return this.db.prepare(`SELECT ${PRIVATE_REQUEST_FIELDS} FROM policy_request WHERE version = ?`)
      .get(version) as unknown as StoredPolicy | undefined ?? null;
  }

  submit(request: { id: string; actor: string; atMs: number; baseVersion: number; mode: PolicyMode; binding: ApprovedModelBinding | null }): void {
    const { id, actor, atMs, baseVersion, mode, binding } = request;
    this.db.prepare(`INSERT INTO policy_request(id, base_version, mode, target_ref, model_revision, requested_by, requested_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, baseVersion, mode, binding?.targetRef ?? null, binding?.revision ?? null, actor, atMs);
  }

  decide(ref: RunRef, decision: PolicyDecision, atMs: number, version: number | null): void {
    this.db.prepare(`UPDATE policy_request SET status = ?, version = ?, decided_by = ?, decided_at_ms = ?, decision_reason = ? WHERE id = ?`)
      .run(decision.decision === 'approve' ? 'approved' : 'rejected', version, ref.actor, atMs, decision.reason, ref.runId);
  }

  revoke(ref: RunRef, reason: string, atMs: number): void {
    this.db.prepare(`UPDATE policy_request SET status = 'revoked', revoked_by = ?, revoked_at_ms = ?, revocation_reason = ? WHERE id = ?`)
      .run(ref.actor, atMs, reason, ref.runId);
  }

  insertRun(run: FrozenDiagnosisRun): void {
    this.db.prepare(`INSERT INTO policy_run(run_id, actor, policy_version, mode, approved_model_ref, frozen_at_ms) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(run.runId, run.actor, run.policyVersion, run.mode, run.approvedModelRef, run.frozenAtMs);
  }

  getRun(runId: string): FrozenDiagnosisRun | null {
    return this.db.prepare(`SELECT ${RUN_FIELDS} FROM policy_run WHERE run_id = ?`).get(runId) as unknown as FrozenDiagnosisRun | undefined ?? null;
  }

  listRuns(actor: string): FrozenDiagnosisRun[] {
    return this.db.prepare(`SELECT ${RUN_FIELDS} FROM policy_run WHERE actor = ? ORDER BY frozen_at_ms DESC, rowid DESC LIMIT ?`)
      .all(actor, POLICY_PAGE_LIMIT) as unknown as FrozenDiagnosisRun[];
  }

  startRun(ref: RunRef, atMs: number): void {
    this.db.prepare('UPDATE policy_run SET started_at_ms = ? WHERE run_id = ? AND actor = ?').run(atMs, ref.runId, ref.actor);
  }
}
