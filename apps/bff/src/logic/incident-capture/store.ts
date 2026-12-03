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
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { IncidentCapture, IncidentCaptureReadout, IncidentCaptureWindow } from '@skywalking-horizon-ui/api-client';
import { ruleTransaction } from '../log-rules/database.js';

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS log_capture_cursor (
    id INTEGER PRIMARY KEY CHECK (id = 1), transitionId INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS log_capture_skip (
    afterId INTEGER PRIMARY KEY, throughId INTEGER CHECK (throughId >= afterId)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS log_capture (
    incidentId TEXT PRIMARY KEY, ruleId TEXT NOT NULL, ruleVersion INTEGER NOT NULL,
    groupKey TEXT NOT NULL, sourceId TEXT NOT NULL, evalEndMs INTEGER NOT NULL,
    value REAL, sampleCount INTEGER, expiresAtMs INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS log_capture_expiry ON log_capture(expiresAtMs);
  CREATE TABLE IF NOT EXISTS log_capture_stage (
    incidentId TEXT NOT NULL REFERENCES log_capture(incidentId) ON DELETE CASCADE,
    phase TEXT NOT NULL CHECK (phase IN ('pre','post')),
    startMs INTEGER NOT NULL, endMs INTEGER NOT NULL, dueAtMs INTEGER NOT NULL,
    capturedAtMs INTEGER, payload TEXT, claim TEXT, claimUntilMs INTEGER,
    PRIMARY KEY (incidentId, phase)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS log_capture_due ON log_capture_stage(dueAtMs) WHERE capturedAtMs IS NULL;
`;

const policySchema = z.object({
  preMinutes: z.number().int().min(1).max(30).default(5),
  postMinutes: z.number().int().min(1).max(60).default(10),
  retentionDays: z.number().int().min(1).max(30).default(7),
}).strict();
export type IncidentCapturePolicy = z.input<typeof policySchema>;

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const MAX_CAPTURES = 5_000;
const SCAN_BATCH = 50;
const CLAIM_MS = 30_000;

interface CaptureRow {
  incidentId: string;
  ruleId: string;
  ruleVersion: number;
  groupKey: string;
  sourceId: string;
  evalEndMs: number;
  value: number | null;
  sampleCount: number | null;
  expiresAtMs: number;
}

interface TransitionRow extends Omit<CaptureRow, 'expiresAtMs'> {
  transitionId: number;
  atMs: number;
  latenessMinutes: number;
}

interface StageRow extends Omit<IncidentCaptureWindow, 'readout'> {
  payload: string | null;
}

export interface CaptureJob {
  incidentId: string;
  ruleId: string;
  ruleVersion: number;
  generation: number | null;
  groupKey: string;
  phase: StageRow['phase'];
  startMs: number;
  endMs: number;
  claim: string;
}

const transitionsSql = `SELECT t.id AS transitionId, t.incidentId, i.ruleId, i.ruleVersion,
    i.groupKey, json_extract(v.spec, '$.sourceId') AS sourceId, t.evalEndMs, t.value, t.atMs,
    json_extract(v.spec, '$.window.latenessMinutes') AS latenessMinutes, e.sampleCount
  FROM log_incident_transition t
  JOIN log_incident i ON i.id = t.incidentId
  JOIN log_rule_version v ON v.ruleId = i.ruleId AND v.version = i.ruleVersion
  LEFT JOIN log_rule_evaluation e ON e.ruleId = i.ruleId AND e.version = i.ruleVersion
    AND e.groupKey = i.groupKey AND e.evalEndMs = t.evalEndMs
  WHERE t.id > ? AND t.type = 'FIRING' AND t.id > COALESCE((
    SELECT throughId FROM log_capture_skip s WHERE s.afterId < t.id ORDER BY s.afterId DESC LIMIT 1
  ), 0) AND NOT EXISTS (
    SELECT 1 FROM log_incident_transition older
    WHERE older.incidentId = t.incidentId AND older.type = 'FIRING' AND older.id < t.id
  ) ORDER BY t.id LIMIT ?`;

/** 只读取已提交的状态转换；现场写入失败不影响告警及通知事务。 */
export class IncidentCaptureStore {
  private readonly policy: z.output<typeof policySchema>;

  static exists(db: DatabaseSync): boolean {
    return Boolean(db.prepare(`SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'log_capture_cursor'`).get());
  }

  constructor(private readonly db: DatabaseSync, policy: IncidentCapturePolicy = {}) {
    this.policy = policySchema.parse(policy);
    ruleTransaction(db, () => {
      db.exec(SCHEMA);
      db.exec(`INSERT OR IGNORE INTO log_capture_cursor(id, transitionId)
        SELECT 1, COALESCE(MAX(id), 0) FROM log_incident_transition`);
    });
  }

  private pruneExpired(now: number): void {
    this.db.prepare('DELETE FROM log_capture WHERE expiresAtMs <= ?').run(now);
  }

  pause(now: number): void {
    ruleTransaction(this.db, () => {
      this.db.prepare(`INSERT OR IGNORE INTO log_capture_skip(afterId)
        SELECT ? WHERE NOT EXISTS (SELECT 1 FROM log_capture_skip WHERE throughId IS NULL)`).run(this.transitionHead());
      this.pruneExpired(now);
    });
  }

  scan(now: number): number {
    return ruleTransaction(this.db, () => {
      this.pruneExpired(now);
      const head = this.transitionHead();
      // 只跳过暂停后、恢复前的转换，关闭前尚未入队的事件仍保留。
      this.db.prepare('UPDATE log_capture_skip SET throughId = ? WHERE throughId IS NULL').run(head);
      const cursor = Number(this.db.prepare('SELECT transitionId FROM log_capture_cursor WHERE id = 1').get()?.transitionId);
      const rows = this.db.prepare(transitionsSql).all(cursor, SCAN_BATCH) as unknown as TransitionRow[];
      let remaining = MAX_CAPTURES - Number(this.db.prepare('SELECT COUNT(*) AS count FROM log_capture').get()?.count);
      let skipped = 0;
      for (const row of rows) {
        const expiresAtMs = row.atMs + this.policy.retentionDays * DAY_MS;
        if (expiresAtMs <= now) continue;
        if (remaining <= 0) { skipped++; continue; }
        this.schedule(row, expiresAtMs);
        remaining--;
      }
      const nextCursor = rows.length === SCAN_BATCH ? rows.at(-1)!.transitionId : head;
      this.db.prepare('UPDATE log_capture_cursor SET transitionId = MAX(transitionId, ?) WHERE id = 1').run(nextCursor);
      this.db.prepare('DELETE FROM log_capture_skip WHERE throughId = afterId OR throughId <= ?').run(nextCursor);
      return skipped;
    });
  }

  private transitionHead(): number {
    return Number(this.db.prepare('SELECT COALESCE(MAX(id), 0) AS head FROM log_incident_transition').get()?.head);
  }

  private schedule(row: TransitionRow, expiresAtMs: number): void {
    const { incidentId, ruleId, ruleVersion, groupKey, sourceId, evalEndMs } = row;
    const inserted = this.db.prepare(`INSERT INTO log_capture VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`)
      .run(incidentId, ruleId, ruleVersion, groupKey, sourceId, evalEndMs, row.value, row.sampleCount, expiresAtMs);
    if (!inserted.changes) return;
    const postEndMs = evalEndMs + this.policy.postMinutes * MINUTE_MS;
    const insert = this.db.prepare(`INSERT INTO log_capture_stage (incidentId, phase, startMs, endMs, dueAtMs)
      VALUES (?, ?, ?, ?, ?)`);
    insert.run(incidentId, 'pre', Math.max(0, evalEndMs - this.policy.preMinutes * MINUTE_MS), evalEndMs, row.atMs);
    insert.run(incidentId, 'post', evalEndMs, postEndMs, postEndMs + row.latenessMinutes * MINUTE_MS);
  }

  claim(now: number): CaptureJob | null {
    return ruleTransaction(this.db, () => {
      const job = this.db.prepare(`SELECT s.incidentId, s.phase, s.startMs, s.endMs, c.ruleId, c.ruleVersion, c.groupKey, r.generation
        FROM log_capture_stage s JOIN log_capture c ON c.incidentId = s.incidentId
        LEFT JOIN log_rule r ON r.id = c.ruleId AND r.activeVersion = c.ruleVersion AND r.enabled = 1
        WHERE s.capturedAtMs IS NULL AND s.dueAtMs <= ? AND (s.claimUntilMs IS NULL OR s.claimUntilMs <= ?)
          AND c.expiresAtMs > ?
        ORDER BY s.dueAtMs, s.incidentId, s.phase LIMIT 1`).get(now, now, now) as Omit<CaptureJob, 'claim'> | undefined;
      if (!job) return null;
      const claim = randomUUID();
      this.db.prepare('UPDATE log_capture_stage SET claim = ?, claimUntilMs = ? WHERE incidentId = ? AND phase = ?')
        .run(claim, now + CLAIM_MS, job.incidentId, job.phase);
      return { ...job, claim };
    });
  }

  finish(job: CaptureJob, result: IncidentCaptureReadout, now: number): void {
    this.db.prepare(`UPDATE log_capture_stage SET payload = CASE
      WHEN ? AND NOT EXISTS (SELECT 1 FROM log_rule WHERE id = ? AND activeVersion = ? AND generation = ? AND enabled = 1)
      THEN ? ELSE ? END, capturedAtMs = ?, claim = NULL, claimUntilMs = NULL
      WHERE incidentId = ? AND phase = ? AND claim = ? AND claimUntilMs > ?
        AND EXISTS (SELECT 1 FROM log_capture c WHERE c.incidentId = log_capture_stage.incidentId AND c.expiresAtMs > ?)`)
      .run(Number(result.status === 'saved'), job.ruleId, job.ruleVersion, job.generation,
        JSON.stringify({ status: 'skipped', reason: 'rule_inactive' }), JSON.stringify(result),
        now, job.incidentId, job.phase, job.claim, now, now);
  }

  release(job: CaptureJob): void {
    this.db.prepare(`UPDATE log_capture_stage SET claim = NULL, claimUntilMs = NULL
      WHERE incidentId = ? AND phase = ? AND claim = ?`).run(job.incidentId, job.phase, job.claim);
  }

  read(incidentId: string, now = Date.now()): IncidentCapture | null {
    const row = this.db.prepare('SELECT * FROM log_capture WHERE incidentId = ? AND expiresAtMs > ?')
      .get(incidentId, now) as CaptureRow | undefined;
    if (!row) return null;
    const rows = this.db.prepare(`SELECT phase, startMs, endMs, dueAtMs, capturedAtMs, payload
      FROM log_capture_stage WHERE incidentId = ? ORDER BY startMs`).all(incidentId) as unknown as StageRow[];
    return {
      incidentId, ruleVersion: row.ruleVersion, sourceId: row.sourceId, expiresAtMs: row.expiresAtMs,
      trigger: { evalEndMs: row.evalEndMs, value: row.value, sampleCount: row.sampleCount },
      windows: rows.map(({ payload, ...window }) => ({ ...window, readout: payload ? JSON.parse(payload) as IncidentCaptureReadout : null })),
      profiling: { status: 'not_started', reason: 'no_oap_target_binding' },
    };
  }
}
