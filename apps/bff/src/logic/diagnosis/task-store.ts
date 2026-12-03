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

import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type {
  DiagnosisAuditEvent, DiagnosisAuditFilter, DiagnosisFeedback, DiagnosisFinding, DiagnosisLogFact, DiagnosisReport,
  DiagnosisTask, DiagnosisTaskCheckpoint, DiagnosisTaskMode, DiagnosisTaskStatus, DiagnosisTaskSummary, LogInvestigationProgress,
} from '@skywalking-horizon-ui/api-client';
import { CHECKPOINT_RETENTION_MS, MAX_LIST_ROWS, openTaskDatabase, readTaskAudit, recordTaskAudit, taskTransaction } from './task-database.js';

import { lockTaskExecutor } from './storage.js';

const MAX_PENDING = 32;
const MAX_PENDING_PER_ACTOR = 4;
const MAX_CHECKPOINT_BYTES = 512 * 1024;
const SUMMARY_COLUMNS = 'id, mode, traceId, actor, status, submittedAt, startedAt, finishedAt, policyVersion, rulesVersion, incidentId';

type Failure = NonNullable<DiagnosisTask['failure']>;
export interface TaskAccess {
  actor: string;
  modes: readonly DiagnosisTaskMode[];
  canReadExternalLogs?: boolean;
  canReadOapInvestigation?: boolean;
  canReadIncidents?: boolean;
}
export interface TaskQuery {
  traceId?: string; incidentId?: string; status?: DiagnosisTaskStatus; fromMs?: number; toMs?: number; limit?: number;
}
export interface TaskAdmission {
  actor: string; requestId: string; requestHash: string; mode: DiagnosisTaskMode;
  traceId: string | null; policyVersion: string; rulesVersion: string;
  logSource?: DiagnosisLogFact['source'];
  incidentId?: string;
}

// 旧报告仍可回放；没有来源的旧日志任务默认不可见，不能猜成 OAP。
const LOG_SOURCE = `coalesce(logSource, json_extract(report, '$.log.source'),
  json_extract(report, '$.investigation.source.kind'))`;
const ACCESS = `actor=? AND mode IN (SELECT value FROM json_each(?)) AND (
  mode='trace' OR (${LOG_SOURCE}='oap' AND (mode!='investigation' OR ?=1))
  OR (${LOG_SOURCE}='elasticsearch' AND ?=1)) AND (incidentId IS NULL OR ?=1)`;

function accessValues(access: TaskAccess): SQLInputValue[] {
  return [access.actor, JSON.stringify(access.modes), Number(Boolean(access.canReadOapInvestigation)),
    Number(Boolean(access.canReadExternalLogs)), Number(Boolean(access.canReadIncidents))];
}

function summaryOf(value: object): DiagnosisTaskSummary {
  const { id, mode, traceId, actor, status, submittedAt, startedAt, finishedAt, policyVersion, rulesVersion, incidentId }
    = value as DiagnosisTaskSummary;
  return { id, mode, traceId, actor, status, submittedAt, startedAt, finishedAt, policyVersion, rulesVersion,
    ...(incidentId ? { incidentId } : {}) };
}

export class DiagnosisTaskError extends Error {
  constructor(readonly code: 'queue-full' | 'request-conflict' | 'not-found' | 'not-completed' | 'feedback-conflict' | 'not-cancelable') {
    super(code);
  }
}

export class DiagnosisTaskStore {
  private readonly db: DatabaseSync;

  private readonly executorLock: DatabaseSync | null;

  constructor(path: string, private readonly clock = Date.now) {
    this.executorLock = path === ':memory:' ? null : lockTaskExecutor(path);
    try {
      this.db = openTaskDatabase(path, clock());
    } catch (error) {
      this.executorLock?.close();
      throw error;
    }
  }

  findRequest(input: Pick<TaskAdmission, 'actor' | 'requestId' | 'requestHash'>): DiagnosisTaskSummary | null {
    const row = this.db.prepare(`SELECT ${SUMMARY_COLUMNS}, requestHash FROM task WHERE actor=? AND requestId=?`)
      .get(input.actor, input.requestId);
    if (!row) return null;
    if (row.requestHash !== input.requestHash) throw new DiagnosisTaskError('request-conflict');
    return summaryOf(row);
  }

  admit(input: TaskAdmission): { created: boolean; task: DiagnosisTaskSummary } {
    return taskTransaction(this.db, () => {
      const existing = this.findRequest(input);
      if (existing) return { created: false, task: existing };
      const task: DiagnosisTaskSummary = {
        id: randomUUID(), mode: input.mode, traceId: input.traceId, actor: input.actor,
        submittedAt: this.clock(), status: 'queued', startedAt: null, finishedAt: null,
        policyVersion: input.policyVersion, rulesVersion: input.rulesVersion,
        ...(input.incidentId ? { incidentId: input.incidentId } : {}),
      };
      this.assertCapacity(task.actor);
      this.db.prepare(`INSERT INTO task (${SUMMARY_COLUMNS}, requestId, requestHash, logSource)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(task.id, task.mode, task.traceId, task.actor, task.status, task.submittedAt, null, null,
          task.policyVersion, task.rulesVersion, task.incidentId ?? null, input.requestId, input.requestHash, input.logSource ?? null);
      this.record(task, 'task.submit', 'success');
      return { created: true, task };
    });
  }

  private assertCapacity(actor: string): void {
    const pending = this.db.prepare(`SELECT count(*) AS total, sum(actor=?) AS mine FROM task
      WHERE status IN ('queued', 'running')`).get(actor);
    if (Number(pending?.total) >= MAX_PENDING || Number(pending?.mine) >= MAX_PENDING_PER_ACTOR) {
      throw new DiagnosisTaskError('queue-full');
    }
  }

  start(task: DiagnosisTaskSummary): boolean {
    return this.db.prepare(`UPDATE task SET status='running', startedAt=? WHERE id=? AND status='queued'`)
      .run(this.clock(), task.id).changes === 1;
  }

  checkpoint(task: DiagnosisTaskSummary, investigation: LogInvestigationProgress): void {
    const sequence = investigation.steps.length;
    const payload = JSON.stringify(investigation);
    if (!sequence || Buffer.byteLength(payload) > MAX_CHECKPOINT_BYTES) {
      this.record(task, 'task.checkpoint', 'failed');
      return;
    }
    const now = this.clock();
    taskTransaction(this.db, () => {
      this.db.prepare('DELETE FROM task_checkpoint WHERE atMs <= ?').run(now - CHECKPOINT_RETENTION_MS);
      this.db.prepare(`INSERT INTO task_checkpoint(taskId, sequence, atMs, payload)
        SELECT id, ?, ?, ? FROM task WHERE id=? AND actor=? AND status='running' AND mode='investigation'
        ON CONFLICT(taskId) DO UPDATE SET sequence=excluded.sequence, atMs=excluded.atMs, payload=excluded.payload
          WHERE excluded.sequence > task_checkpoint.sequence`).run(sequence, now, payload, task.id, task.actor);
    });
  }

  cancel(access: TaskAccess, id: string): DiagnosisTask {
    return taskTransaction(this.db, () => {
      const task = this.read(access, id);
      if (task.status === 'canceled') return task;
      const updated = this.db.prepare(`UPDATE task SET status='canceled', finishedAt=?
        WHERE id=? AND status IN ('queued','running')`).run(this.clock(), id);
      if (updated.changes !== 1) throw new DiagnosisTaskError('not-cancelable');
      this.record(task, 'task.cancel', 'success');
      return this.read(access, id);
    });
  }

  finish(task: DiagnosisTaskSummary, report: DiagnosisReport | null, failure: Failure | null): void {
    taskTransaction(this.db, () => {
      const updated = this.db.prepare(`UPDATE task SET status=?, finishedAt=?, report=?, failure=?
        WHERE id=? AND status IN ('queued', 'running')`)
        .run(failure ? 'failed' : 'completed', this.clock(), report && JSON.stringify(report), failure, task.id);
      if (updated.changes !== 1) return;
      this.record(task, 'task.finish', failure ? 'failed' : 'success');
      if (!failure) {
        this.db.prepare('DELETE FROM task_checkpoint WHERE taskId=?').run(task.id);
        this.addAlerts(task.id, report?.trace?.findings ?? []);
      }
    });
  }

  private addAlerts(id: string, findings: readonly DiagnosisFinding[]): void {
    const statement = this.db.prepare('INSERT INTO task_alert(id, taskId, finding) VALUES (?, ?, ?)');
    for (const finding of findings.filter((value) => value.severity === 'critical')) {
      statement.run(randomUUID(), id, JSON.stringify(finding));
    }
  }

  list(access: TaskAccess, filter: TaskQuery): DiagnosisTaskSummary[] {
    const { traceId, incidentId, status, fromMs, toMs, limit = MAX_LIST_ROWS } = filter;
    const params = accessValues(access);
    const where = [ACCESS];
    if (traceId !== undefined) { where.push('traceId=?'); params.push(traceId); }
    if (incidentId !== undefined) { where.push('incidentId=?'); params.push(incidentId); }
    if (status !== undefined) { where.push('status=?'); params.push(status); }
    if (fromMs !== undefined) { where.push('submittedAt>=?'); params.push(fromMs); }
    if (toMs !== undefined) { where.push('submittedAt<=?'); params.push(toMs); }
    return this.db.prepare(`SELECT ${SUMMARY_COLUMNS} FROM task WHERE ${where.join(' AND ')}
      ORDER BY submittedAt DESC, rowid DESC LIMIT ?`).all(...params, Math.min(limit, MAX_LIST_ROWS)).map(summaryOf);
  }

  visibleTaskIds(access: TaskAccess, ids: readonly string[]): ReadonlySet<string> {
    if (!access.modes.length || !ids.length) return new Set();
    const rows = this.db.prepare(`SELECT id FROM task WHERE ${ACCESS} AND id IN (SELECT value FROM json_each(?))`)
      .all(...accessValues(access), JSON.stringify(ids));
    return new Set(rows.map(({ id }) => String(id)));
  }

  read(access: TaskAccess, id: string): DiagnosisTask {
    const row = this.db.prepare(`SELECT ${SUMMARY_COLUMNS}, report, failure FROM task
      WHERE id=? AND ${ACCESS}`)
      .get(id, ...accessValues(access));
    if (!row) throw new DiagnosisTaskError('not-found');
    const feedback = this.db.prepare('SELECT atMs, value FROM task_feedback WHERE taskId=?').all(id);
    const alerts = this.db.prepare('SELECT id, finding, ackActor, ackAt FROM task_alert WHERE taskId=? ORDER BY rowid').all(id);
    const checkpoint = this.readCheckpoint(id);
    return {
      ...summaryOf(row), report: row.report ? JSON.parse(String(row.report)) as DiagnosisReport : null,
      ...(checkpoint ? { checkpoint } : {}),
      failure: row.failure as DiagnosisTask['failure'], feedback: feedback as unknown as DiagnosisTask['feedback'],
      alerts: alerts.map((alert) => ({
        id: String(alert.id), finding: JSON.parse(String(alert.finding)) as DiagnosisFinding,
        ack: alert.ackAt === null ? null : { actor: String(alert.ackActor), atMs: Number(alert.ackAt) },
      })),
    };
  }

  private readCheckpoint(id: string): DiagnosisTaskCheckpoint | null {
    const row = this.db.prepare('SELECT sequence, atMs, payload FROM task_checkpoint WHERE taskId=? AND atMs > ?')
      .get(id, this.clock() - CHECKPOINT_RETENTION_MS);
    return row ? { sequence: Number(row.sequence), atMs: Number(row.atMs),
      investigation: JSON.parse(String(row.payload)) as LogInvestigationProgress } : null;
  }

  feedback(access: TaskAccess, id: string, value: DiagnosisFeedback): DiagnosisTask {
    return taskTransaction(this.db, () => {
      const task = this.completed(access, id);
      if (task.feedback[0]?.value === value) return task;
      if (task.feedback.length > 0) throw new DiagnosisTaskError('feedback-conflict');
      this.db.prepare('INSERT INTO task_feedback(taskId, atMs, value) VALUES (?, ?, ?)').run(id, this.clock(), value);
      this.record(task, 'task.feedback', 'success');
      return this.read(access, id);
    });
  }

  acknowledge(access: TaskAccess, id: string, alertId: string): DiagnosisTask {
    return taskTransaction(this.db, () => {
      const task = this.completed(access, id);
      const alert = task.alerts.find(({ id: key }) => key === alertId);
      if (!alert) throw new DiagnosisTaskError('not-found');
      if (alert.ack) return task;
      this.db.prepare('UPDATE task_alert SET ackAt=?, ackActor=? WHERE id=? AND taskId=? AND ackAt IS NULL')
        .run(this.clock(), access.actor, alertId, id);
      this.record({ ...task, id: alertId }, 'task.alert.ack', 'success');
      return this.read(access, id);
    });
  }

  private completed(access: TaskAccess, id: string): DiagnosisTask {
    const task = this.read(access, id);
    if (task.status !== 'completed') throw new DiagnosisTaskError('not-completed');
    return task;
  }

  private record(task: Pick<DiagnosisTaskSummary, 'actor' | 'id'>, action: string, result: DiagnosisAuditEvent['result']): void {
    recordTaskAudit(this.db, { atMs: this.clock(), actor: task.actor, action, result, objectRef: task.id });
  }

  listAudit(filter: DiagnosisAuditFilter): DiagnosisAuditEvent[] { return readTaskAudit(this.db, filter); }
  close(): void {
    try { this.db.close(); }
    finally { this.executorLock?.close(); }
  }
}
