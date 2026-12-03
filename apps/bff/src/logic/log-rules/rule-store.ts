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
  LogRuleAuditEvent, LogRuleDetail, LogRuleEvaluation, LogRuleEvaluationPage,
  LogRuleSpec, LogRuleSummary, LogRuleVersion,
} from '@skywalking-horizon-ui/api-client';
import { encodeCursor } from './cursor.js';
import { openRuleDatabase, ruleTransaction } from './database.js';
import { parseRuleSpec, ruleSpecSchema, specHash } from './model.js';

export class LogRuleNotFoundError extends Error {}
export class LogRuleConflictError extends Error {}

interface RuleRow {
  id: string;
  updatedAt: number;
  updatedBy: string;
  enabled: number;
  disabledReason: string | null;
  activeVersion: number | null;
  activeSpec: string | null;
  activeHash: string | null;
  activeSourceRef: string | null;
  draftSpec: string;
  draftHash: string;
  lastEvalEnd: number | null;
  lastStatus: LogRuleSummary['lastStatus'];
  lastDataQuality: LogRuleSummary['lastDataQuality'];
  openIncidents: number;
}

interface VersionRow extends Omit<LogRuleVersion, 'spec'> {
  spec: string;
  sourceRef: string;
}

interface EvaluationRow extends Omit<LogRuleEvaluation, 'groupLabels'> {}

export interface ActiveRule {
  id: string;
  generation: number;
  version: number;
  spec: LogRuleSpec;
  sourceRef: string;
}

export interface EvaluationQuery {
  beforeEvalEnd?: number;
  cursor?: [number, string, number];
  groupKey?: string;
  limit?: number;
}

export interface RuleAuditQuery {
  actor?: string;
  action?: string;
  result?: string;
  fromMs?: number;
  toMs?: number;
  limit?: number;
}

export interface PublishRequest {
  actor: string;
  id: string;
  expectedDraftHash: string;
  sourceRef: string;
  note: string;
}

const MAX_PAGE = 100;
const MAX_RULES = 100;
const LATEST = `FROM log_rule_evaluation e WHERE e.ruleId = r.id AND e.version = r.activeVersion
  ORDER BY e.evalEndMs DESC, e.groupKey LIMIT 1`;
const RULE_COLUMNS = `SELECT r.*,
  (SELECT e.evalEndMs ${LATEST}) AS lastEvalEnd,
  (SELECT e.status ${LATEST}) AS lastStatus,
  (SELECT e.dataQuality ${LATEST}) AS lastDataQuality,
  (SELECT COUNT(*) FROM log_incident i WHERE i.ruleId = r.id AND i.closedAt IS NULL) AS openIncidents
  FROM log_rule r`;

function parseStored(text: string): LogRuleSpec {
  return ruleSpecSchema.parse(JSON.parse(text));
}

function summaryOf(row: RuleRow): LogRuleSummary {
  const spec = parseStored(row.activeSpec ?? row.draftSpec);
  return {
    id: row.id, name: spec.name, description: spec.description, enabled: row.enabled === 1,
    activeVersion: row.activeVersion, draftVersion: row.draftHash === row.activeHash ? row.activeVersion : (row.activeVersion ?? 0) + 1,
    sourceId: spec.sourceId, environment: spec.environment, severity: spec.severity,
    updatedAt: row.updatedAt, updatedBy: row.updatedBy, lastEvalEnd: row.lastEvalEnd,
    lastStatus: row.lastStatus, lastDataQuality: row.lastDataQuality, openIncidents: row.openIncidents,
  };
}

function detailOf(row: RuleRow): LogRuleDetail {
  return {
    summary: summaryOf(row), draft: parseStored(row.draftSpec), draftHash: row.draftHash,
    active: row.activeSpec ? parseStored(row.activeSpec) : null, disabledReason: row.disabledReason,
  };
}

function labelsFromKey(key: string): Record<string, string> {
  const pairs = JSON.parse(key) as Array<[string, string | null]>;
  return Object.fromEntries(pairs.filter((entry): entry is [string, string] => entry[1] !== null));
}

export class LogRuleStore {
  readonly db: DatabaseSync;

  constructor(filePath: string) {
    this.db = openRuleDatabase(filePath);
  }

  close(): void {
    this.db.close();
  }

  recordAudit(actor: string, action: string, result: LogRuleAuditEvent['result'], objectRef: string, now = Date.now()): void {
    this.db.prepare('INSERT INTO log_rule_audit(atMs, actor, action, result, objectRef) VALUES (?, ?, ?, ?, ?)')
      .run(now, actor, action, result, objectRef);
  }

  listRules(): LogRuleSummary[] {
    const rows = this.db.prepare(`${RULE_COLUMNS} ORDER BY r.updatedAt DESC, r.id`).all() as unknown as RuleRow[];
    return rows.map(summaryOf);
  }

  getRule(id: string): LogRuleDetail {
    return detailOf(this.ruleRow(id));
  }

  private ruleRow(id: string): RuleRow {
    const row = this.db.prepare(`${RULE_COLUMNS} WHERE r.id = ?`).get(id) as unknown as RuleRow | undefined;
    if (!row) throw new LogRuleNotFoundError('日志规则不存在');
    return row;
  }

  createRule(actor: string, input: unknown, now = Date.now()): LogRuleDetail {
    const spec = parseRuleSpec(input);
    const id = randomUUID();
    return ruleTransaction(this.db, () => {
      const count = this.db.prepare('SELECT COUNT(*) AS n FROM log_rule').get();
      if (Number(count?.n) >= MAX_RULES) throw new LogRuleConflictError('日志规则数量达到上限');
      this.db.prepare(`INSERT INTO log_rule(id, createdAt, updatedAt, updatedBy, enabled, draftSpec, draftHash)
        VALUES (?, ?, ?, ?, 0, ?, ?)`)
        .run(id, now, now, actor, JSON.stringify(spec), specHash(spec));
      this.recordAudit(actor, 'rule.create', 'success', id, now);
      return this.getRule(id);
    });
  }

  updateDraft(actor: string, id: string, input: unknown, expectedDraftHash: string, now = Date.now()): LogRuleDetail {
    const spec = parseRuleSpec(input);
    return ruleTransaction(this.db, () => {
      if (this.ruleRow(id).draftHash !== expectedDraftHash) throw new LogRuleConflictError('草稿已变更，请重新读取后编辑');
      this.db.prepare('UPDATE log_rule SET draftSpec = ?, draftHash = ?, updatedAt = ?, updatedBy = ? WHERE id = ?')
        .run(JSON.stringify(spec), specHash(spec), now, actor, id);
      this.recordAudit(actor, 'rule.draft.update', 'success', id, now);
      return this.getRule(id);
    });
  }

  publish(input: PublishRequest, now = Date.now()): LogRuleDetail {
    const { actor, id, expectedDraftHash, sourceRef } = input;
    return ruleTransaction(this.db, () => {
      const row = this.ruleRow(id);
      if (row.draftHash !== expectedDraftHash) throw new LogRuleConflictError('草稿已变更，请重新读取后发布');
      if (row.activeHash === row.draftHash && row.activeSourceRef === sourceRef) return detailOf(row);
      const version = (row.activeVersion ?? 0) + 1;
      this.db.prepare(`INSERT INTO log_rule_version(ruleId, version, spec, hash, sourceRef, publishedBy, publishedAt, note)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, version, row.draftSpec, row.draftHash, sourceRef, actor, now, input.note);
      this.db.prepare(`UPDATE log_rule SET activeVersion = ?, activeSpec = draftSpec, activeHash = draftHash,
        activeSourceRef = ?, enabled = 1, disabledReason = NULL, updatedAt = ?, updatedBy = ? WHERE id = ?`)
        .run(version, sourceRef, now, actor, id);
      this.db.prepare('DELETE FROM log_rule_checkpoint WHERE ruleId = ?').run(id);
      this.migrateOpenIncidents(id, version, now);
      this.recordAudit(actor, 'rule.publish', 'success', id, now);
      return this.getRule(id);
    });
  }

  /** 迁移不是恢复，不发送恢复通知。 */
  private migrateOpenIncidents(id: string, version: number, now: number): void {
    this.db.prepare(`INSERT INTO log_incident_transition(incidentId, type, evalEndMs, atMs, value, note)
      SELECT id, 'VERSION_CHANGED', lastEvalEndMs, ?, value, ? FROM log_incident WHERE ruleId = ? AND closedAt IS NULL`)
      .run(now, `规则发布为 v${version}`, id);
    this.suppressRuleNotifications(id);
    this.db.prepare(`UPDATE log_incident SET status = 'MIGRATED', closedAt = ? WHERE ruleId = ? AND closedAt IS NULL`)
      .run(now, id);
  }

  private suppressRuleNotifications(id: string): void {
    // 无法撤回已发出的请求；撤销领取令牌，旧结果不能再写回重试队列。
    this.db.prepare(`UPDATE log_notification_outbox SET status = 'suppressed', claimToken = NULL
      WHERE status IN ('pending', 'sending') AND incidentId IN (SELECT id FROM log_incident WHERE ruleId = ?)`)
      .run(id);
  }

  setEnabled(actor: string, id: string, isEnabled: boolean, reason: string, now = Date.now()): LogRuleDetail {
    return ruleTransaction(this.db, () => {
      const row = this.ruleRow(id);
      if (isEnabled && row.activeVersion === null) throw new LogRuleConflictError('规则尚未发布');
      if (isEnabled === (row.enabled === 1)) return detailOf(row);
      this.db.prepare('UPDATE log_rule SET enabled = ?, generation = generation + 1, disabledReason = ?, updatedAt = ?, updatedBy = ? WHERE id = ?')
        .run(isEnabled ? 1 : 0, isEnabled ? null : reason, now, actor, id);
      this.db.prepare('DELETE FROM log_rule_checkpoint WHERE ruleId = ?').run(id);
      this.db.prepare('UPDATE log_incident SET pendingHits = 0, recoveryHits = 0 WHERE ruleId = ? AND closedAt IS NULL').run(id);
      if (!isEnabled) this.suppressRuleNotifications(id);
      this.recordAudit(actor, isEnabled ? 'rule.enable' : 'rule.disable', 'success', id, now);
      return this.getRule(id);
    });
  }

  deleteDraft(actor: string, id: string, expectedDraftHash: string, now = Date.now()): void {
    ruleTransaction(this.db, () => {
      const row = this.ruleRow(id);
      if (row.activeVersion !== null) throw new LogRuleConflictError('已发布规则只能停用，不能删除');
      if (row.draftHash !== expectedDraftHash) throw new LogRuleConflictError('草稿已变更，请重新读取后删除');
      this.db.prepare('DELETE FROM log_rule WHERE id = ?').run(id);
      this.recordAudit(actor, 'rule.delete', 'success', id, now);
    });
  }

  listVersions(id: string, includeVersion?: number): LogRuleVersion[] {
    this.ruleRow(id);
    const columns = 'SELECT version, spec, hash, publishedBy, publishedAt, note FROM log_rule_version WHERE ruleId = ?';
    const recent = this.db.prepare(`${columns} ORDER BY version DESC LIMIT ?`).all(id, MAX_PAGE) as unknown as VersionRow[];
    const include = includeVersion !== undefined && !recent.some(({ version }) => version === includeVersion)
      ? this.db.prepare(`${columns} AND version = ?`).get(id, includeVersion) as unknown as VersionRow | undefined
      : undefined;
    return (include ? [...recent, include] : recent).map((row) => ({ ...row, spec: parseStored(row.spec) }));
  }

  getVersion(id: string, version: number): ActiveRule {
    const row = this.db.prepare('SELECT spec, sourceRef FROM log_rule_version WHERE ruleId = ? AND version = ?')
      .get(id, version) as unknown as VersionRow | undefined;
    if (!row) throw new LogRuleNotFoundError('日志规则版本不存在');
    return { id, version, generation: 0, spec: parseStored(row.spec), sourceRef: row.sourceRef };
  }

  listEvaluations(ruleId: string, query: EvaluationQuery): LogRuleEvaluationPage {
    this.ruleRow(ruleId);
    const limit = Math.min(query.limit ?? MAX_PAGE, MAX_PAGE);
    const where = ['ruleId = ?'];
    const values: SQLInputValue[] = [ruleId];
    if (query.beforeEvalEnd !== undefined) { where.push('evalEndMs < ?'); values.push(query.beforeEvalEnd); }
    if (query.groupKey !== undefined) { where.push('groupKey = ?'); values.push(query.groupKey); }
    if (query.cursor) {
      where.push('(evalEndMs < ? OR (evalEndMs = ? AND (groupKey > ? OR (groupKey = ? AND version < ?))))');
      const [end, key, version] = query.cursor;
      values.push(end, end, key, key, version);
    }
    const rows = this.db.prepare(`SELECT * FROM log_rule_evaluation WHERE ${where.join(' AND ')}
      ORDER BY evalEndMs DESC, groupKey, version DESC LIMIT ?`).all(...values, limit + 1) as unknown as EvaluationRow[];
    const page = rows.slice(0, limit);
    const last = rows.length > limit ? page.at(-1) : undefined;
    return {
      evaluations: page.map((row) => ({ ...row, groupLabels: labelsFromKey(row.groupKey) })),
      nextBeforeEvalEnd: last?.evalEndMs ?? null,
      nextCursor: last ? encodeCursor([last.evalEndMs, last.groupKey, last.version]) : null,
    };
  }

  activeRules(): ActiveRule[] {
    const rows = this.db.prepare(`SELECT id, generation, activeVersion, activeSpec, activeSourceRef FROM log_rule
      WHERE enabled = 1 AND activeVersion IS NOT NULL ORDER BY id`).all() as unknown as Array<{
        id: string; generation: number; activeVersion: number; activeSpec: string; activeSourceRef: string;
      }>;
    return rows.map((row) => ({ id: row.id, generation: row.generation, version: row.activeVersion, spec: parseStored(row.activeSpec), sourceRef: row.activeSourceRef }));
  }

  activeGeneration(id: string, version: number): number | null {
    const row = this.db.prepare('SELECT generation FROM log_rule WHERE id = ? AND activeVersion = ? AND enabled = 1')
      .get(id, version);
    return typeof row?.generation === 'number' ? row.generation : null;
  }

  readCheckpoint(ruleId: string): number | null {
    const row = this.db.prepare('SELECT nextEvalEnd FROM log_rule_checkpoint WHERE ruleId = ?').get(ruleId);
    return typeof row?.nextEvalEnd === 'number' ? row.nextEvalEnd : null;
  }

  acquireLease(owner: string, now: number, ttlMs: number): boolean {
    const result = this.db.prepare(`INSERT INTO log_rule_engine_lease(id, owner, leaseUntil) VALUES (1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET owner = excluded.owner, leaseUntil = excluded.leaseUntil
      WHERE log_rule_engine_lease.leaseUntil <= ?`).run(owner, now + ttlMs, now);
    return Number(result.changes) === 1;
  }

  renewLease(owner: string, now: number, ttlMs: number): boolean {
    const result = this.db.prepare('UPDATE log_rule_engine_lease SET leaseUntil = ? WHERE id = 1 AND owner = ? AND leaseUntil > ?')
      .run(now + ttlMs, owner, now);
    return Number(result.changes) === 1;
  }

  releaseLease(owner: string): void {
    this.db.prepare('DELETE FROM log_rule_engine_lease WHERE id = 1 AND owner = ?').run(owner);
  }

  listAudit(query: RuleAuditQuery): LogRuleAuditEvent[] {
    const where = ['1=1'];
    const values: SQLInputValue[] = [];
    if (query.actor !== undefined) { where.push('actor = ?'); values.push(query.actor); }
    if (query.action !== undefined) { where.push('action = ?'); values.push(query.action); }
    if (query.result !== undefined) { where.push('result = ?'); values.push(query.result); }
    if (query.fromMs !== undefined) { where.push('atMs >= ?'); values.push(query.fromMs); }
    if (query.toMs !== undefined) { where.push('atMs <= ?'); values.push(query.toMs); }
    return this.db.prepare(`SELECT atMs, actor, action, result, objectRef FROM log_rule_audit
      WHERE ${where.join(' AND ')} ORDER BY atMs DESC, seq DESC LIMIT ?`)
      .all(...values, Math.min(query.limit ?? MAX_PAGE, MAX_PAGE)) as unknown as LogRuleAuditEvent[];
  }
}
