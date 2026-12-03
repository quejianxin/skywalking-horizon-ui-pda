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

import type { SQLInputValue } from 'node:sqlite';
import type { LogIncident, LogIncidentDetail, LogIncidentPage, LogIncidentQuery, LogIncidentTransition } from '@skywalking-horizon-ui/api-client';
import { encodeCursor } from './cursor.js';
import { ruleTransaction } from './database.js';
import { applyGroup, boundedObservations, suppressUnfinished, type IncidentRow, type WindowCommit } from './incident-events.js';
import { everyMs, RULE_LIMITS } from './model.js';
import { LogRuleConflictError, LogRuleNotFoundError, type LogRuleStore } from './rule-store.js';

const MAX_LIST = 100;
export const MAX_SILENCE_MS = 7 * 24 * 60 * 60_000;

export interface IncidentQuery extends Omit<LogIncidentQuery, 'after'> {
  cursor?: [number, string];
}

function toIncident(row: IncidentRow): LogIncident {
  const {
    groupLabels, ackActor, ackAt, ackNote, pendingHits: _pending, recoveryHits: _recovery,
    lastNotifiedAt: _last, ...incident
  } = row;
  return { ...incident, groupLabels: JSON.parse(groupLabels) as Record<string, string>,
    ack: ackAt === null ? null : { actor: ackActor ?? '', atMs: ackAt, note: ackNote ?? '' } };
}

function listFilter(query: IncidentQuery): { where: string; values: SQLInputValue[] } {
  const clauses = ['1=1'];
  const values: SQLInputValue[] = [];
  if (query.status === 'closed') clauses.push('closedAt IS NOT NULL');
  if (!query.status || query.status === 'open') clauses.push('closedAt IS NULL');
  const options = [
    ['ruleId = ?', query.ruleId], ['severity = ?', query.severity], ['openedAt < ?', query.beforeOpenedAt],
    ['openedAt >= ?', query.fromMs], ['openedAt < ?', query.toMs],
  ] as const;
  for (const [clause, value] of options) {
    if (value === undefined) continue;
    clauses.push(clause);
    values.push(value);
  }
  if (query.cursor) {
    const [time, id] = query.cursor;
    clauses.push('(openedAt < ? OR (openedAt = ? AND id > ?))');
    values.push(time, time, id);
  }
  return { where: clauses.join(' AND '), values };
}

export class IncidentStore {
  constructor(private readonly rules: LogRuleStore) {}

  private get db() { return this.rules.db; }

  /** 仅活跃版本与有效租约能在同一事务提交窗口与检查点。 */
  applyWindow(input: WindowCommit, now = Date.now()): boolean {
    return ruleTransaction(this.db, () => {
      if (!this.canCommit(input, now)) return false;
      const rows = this.db.prepare('SELECT * FROM log_incident WHERE ruleId = ? AND closedAt IS NULL LIMIT ?')
        .all(input.rule.id, RULE_LIMITS.groupsPerWindow + 1) as unknown as IncidentRow[];
      const open = new Map(rows.map((row) => [row.groupKey, row]));
      for (const group of boundedObservations(input, open)) applyGroup(this.db, input, group, open.get(group.key), now);
      this.db.prepare(`INSERT INTO log_rule_checkpoint(ruleId, version, nextEvalEnd, updatedAt) VALUES (?, ?, ?, ?)
        ON CONFLICT(ruleId) DO UPDATE SET version = excluded.version, nextEvalEnd = excluded.nextEvalEnd,
        updatedAt = excluded.updatedAt`)
        .run(input.rule.id, input.rule.version, input.evalEndMs + everyMs(input.rule.spec), now);
      return true;
    });
  }

  private canCommit(input: WindowCommit, now: number): boolean {
    const lease = this.db.prepare('SELECT 1 FROM log_rule_engine_lease WHERE id = 1 AND owner = ? AND leaseUntil > ?')
      .get(input.owner, now);
    const active = this.db.prepare('SELECT 1 FROM log_rule WHERE id = ? AND enabled = 1 AND activeVersion = ? AND generation = ?')
      .get(input.rule.id, input.rule.version, input.rule.generation);
    return !!lease && !!active && this.rules.readCheckpoint(input.rule.id) === input.expected;
  }

  listIncidents(query: IncidentQuery): LogIncidentPage {
    const { where, values } = listFilter(query);
    const limit = Math.min(query.limit ?? MAX_LIST, MAX_LIST);
    const rows = this.db.prepare(`SELECT * FROM log_incident WHERE ${where} ORDER BY openedAt DESC, id LIMIT ?`)
      .all(...values, limit + 1) as unknown as IncidentRow[];
    const page = rows.slice(0, limit);
    const last = rows.length > limit ? page.at(-1) : undefined;
    return { incidents: page.map(toIncident), nextBeforeOpenedAt: last?.openedAt ?? null,
      nextCursor: last ? encodeCursor([last.openedAt, last.id]) : null };
  }

  requireIncident(id: string): void {
    if (!this.db.prepare('SELECT 1 FROM log_incident WHERE id = ?').get(id)) {
      throw new LogRuleNotFoundError('日志事件不存在');
    }
  }

  getIncident(id: string): LogIncidentDetail {
    const row = this.db.prepare('SELECT * FROM log_incident WHERE id = ?').get(id) as unknown as IncidentRow | undefined;
    if (!row) throw new LogRuleNotFoundError('日志事件不存在');
    const transitions = this.db.prepare(`SELECT type, evalEndMs, atMs, value, note FROM
      (SELECT * FROM log_incident_transition WHERE incidentId = ? ORDER BY id DESC LIMIT ?) ORDER BY id`)
      .all(id, MAX_LIST) as unknown as LogIncidentTransition[];
    return { incident: toIncident(row), hasFired: this.firingContext(id).evalEndMs !== null,
      transitions, ruleUrl: `/operate/log-rules/${row.ruleId}` };
  }

  firingContext(id: string): { ruleId: string; ruleVersion: number; groupKey: string; evalEndMs: number | null } {
    const row = this.db.prepare(`SELECT i.ruleId, i.ruleVersion, i.groupKey, (
      SELECT t.evalEndMs FROM log_incident_transition t WHERE t.incidentId = i.id AND t.type = 'FIRING' ORDER BY t.id LIMIT 1
      ) AS evalEndMs FROM log_incident i WHERE i.id = ?`).get(id);
    if (!row) throw new LogRuleNotFoundError('日志事件不存在');
    return row as unknown as ReturnType<IncidentStore['firingContext']>;
  }

  ackIncident(id: string, actor: string, note: string, now = Date.now()): LogIncidentDetail {
    return this.adjust(id, actor, 'incident.ack', now, () => {
      this.db.prepare('UPDATE log_incident SET ackActor = ?, ackAt = ?, ackNote = ? WHERE id = ?').run(actor, now, note, id);
      suppressUnfinished(this.db, id, true);
    });
  }

  silenceIncident(id: string, actor: string, untilMs: number, now = Date.now()): LogIncidentDetail {
    if (untilMs <= now || untilMs > now + MAX_SILENCE_MS) throw new LogRuleConflictError('静默截止时间必须在未来七天内');
    return this.adjust(id, actor, 'incident.silence', now, () => {
      this.db.prepare('UPDATE log_incident SET silenceUntilMs = ? WHERE id = ?').run(untilMs, id);
      suppressUnfinished(this.db, id, false);
    });
  }

  private adjust(id: string, actor: string, action: string, now: number, update: () => void): LogIncidentDetail {
    return ruleTransaction(this.db, () => {
      if (this.getIncident(id).incident.closedAt !== null) throw new LogRuleConflictError('事件已结束');
      update();
      this.rules.recordAudit(actor, action, 'success', id, now);
      return this.getIncident(id);
    });
  }
}
