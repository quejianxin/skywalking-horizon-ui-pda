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

import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { ensureDiagnosisFile } from './storage.js';
import type { DiagnosisAuditEvent, DiagnosisAuditFilter } from '@skywalking-horizon-ui/api-client';

export const MAX_LIST_ROWS = 100;
export const CHECKPOINT_RETENTION_MS = 7 * 24 * 60 * 60_000;
const INTERRUPTED = 'interrupted';

export function openTaskDatabase(path: string, now: number): DatabaseSync {
  if (path !== ':memory:') ensureDiagnosisFile(path);
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      PRAGMA foreign_keys=ON;
      PRAGMA busy_timeout=3000;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS task (
        id TEXT PRIMARY KEY, actor TEXT NOT NULL, requestId TEXT NOT NULL, requestHash TEXT NOT NULL,
        mode TEXT NOT NULL, traceId TEXT, status TEXT NOT NULL, submittedAt INTEGER NOT NULL,
        startedAt INTEGER, finishedAt INTEGER, policyVersion TEXT NOT NULL, rulesVersion TEXT NOT NULL,
        report TEXT, failure TEXT, logSource TEXT, incidentId TEXT, UNIQUE(actor, requestId)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS task_actor_date ON task(actor, submittedAt DESC, id);
      CREATE INDEX IF NOT EXISTS task_trace_date ON task(actor, traceId, submittedAt DESC);
      CREATE TABLE IF NOT EXISTS task_checkpoint (
        taskId TEXT PRIMARY KEY REFERENCES task(id) ON DELETE CASCADE,
        sequence INTEGER NOT NULL CHECK (sequence > 0), atMs INTEGER NOT NULL, payload TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS task_checkpoint_time ON task_checkpoint(atMs);
      CREATE TABLE IF NOT EXISTS task_feedback (
        taskId TEXT PRIMARY KEY REFERENCES task(id), atMs INTEGER NOT NULL, value TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS task_alert (
        id TEXT PRIMARY KEY, taskId TEXT NOT NULL REFERENCES task(id), finding TEXT NOT NULL,
        ackActor TEXT, ackAt INTEGER
      ) STRICT;
      CREATE INDEX IF NOT EXISTS task_alert_task ON task_alert(taskId);
      CREATE TABLE IF NOT EXISTS task_audit (
        seq INTEGER PRIMARY KEY, atMs INTEGER NOT NULL, actor TEXT NOT NULL,
        action TEXT NOT NULL, result TEXT NOT NULL, objectRef TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS task_audit_time ON task_audit(atMs DESC, seq DESC);
    `);
    taskTransaction(db, () => {
      const columns = db.prepare('PRAGMA table_info(task)').all();
      if (!columns.some(({ name }) => name === 'logSource')) {
        db.exec('ALTER TABLE task ADD logSource TEXT');
      }
      if (!columns.some(({ name }) => name === 'incidentId')) {
        db.exec('ALTER TABLE task ADD incidentId TEXT');
      }
      db.exec(`CREATE INDEX IF NOT EXISTS task_incident_actor ON task(incidentId, actor, submittedAt DESC) WHERE incidentId IS NOT NULL`);
      db.prepare('DELETE FROM task_checkpoint WHERE atMs <= ?').run(now - CHECKPOINT_RETENTION_MS);
      db.prepare(`INSERT INTO task_audit(atMs, actor, action, result, objectRef)
        SELECT ?, actor, 'task.finish', 'failed', id FROM task WHERE status IN ('queued', 'running')`).run(now);
      db.prepare(`UPDATE task SET status='failed', finishedAt=?, failure=?
        WHERE status IN ('queued', 'running')`).run(now, INTERRUPTED);
    });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function taskTransaction<T>(db: DatabaseSync, run: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = run();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function recordTaskAudit(db: DatabaseSync, event: DiagnosisAuditEvent): void {
  const { atMs, actor, action, result, objectRef } = event;
  db.prepare('INSERT INTO task_audit(atMs, actor, action, result, objectRef) VALUES (?, ?, ?, ?, ?)')
    .run(atMs, actor, action, result, objectRef);
}

export function readTaskAudit(db: DatabaseSync, filter: DiagnosisAuditFilter): DiagnosisAuditEvent[] {
  const { actor, action, result, fromMs, toMs, limit = MAX_LIST_ROWS } = filter;
  const where = ['1=1'];
  const values: SQLInputValue[] = [];
  if (actor !== undefined) { where.push('actor = ?'); values.push(actor); }
  if (action !== undefined) { where.push('action = ?'); values.push(action); }
  if (result !== undefined) { where.push('result = ?'); values.push(result); }
  if (fromMs !== undefined) { where.push('atMs >= ?'); values.push(fromMs); }
  if (toMs !== undefined) { where.push('atMs <= ?'); values.push(toMs); }
  return db.prepare(`SELECT atMs, actor, action, result, objectRef FROM task_audit WHERE ${where.join(' AND ')}
    ORDER BY atMs DESC, seq DESC LIMIT ?`).all(...values, Math.min(MAX_LIST_ROWS, limit)) as unknown as DiagnosisAuditEvent[];
}
