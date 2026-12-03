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
import { appendCollectionAudit, queryCollectionAudit } from './audit.js';
import type { CollectionAuditAction, CollectionAuditEvent, CollectionAuditFilters } from './audit.js';
import { inTransaction, openCollectionDatabase } from './database.js';
import { applyReport, FAILURE_THRESHOLD, RolloutRejected } from './rollout.js';
import type { CreateRollout, ReportAgent, RolloutDetail, RolloutSummary, RolloutTarget } from './rollout.js';

const ROLLOUT_COLUMNS = 'r.id, r.target_version AS targetVersion, r.status, r.created_at AS createdAt, r.updated_at AS updatedAt';
const MAX_LIST_ROWS = 100;

type RolloutRow = RolloutSummary & { rollbackAgentId: string | null; rollbackFailureCount: number | null };
type TargetRow = Pick<RolloutTarget, 'agentId' | 'previousStableVersion' | 'failureCount' | 'revision'> & { confirmed: number };
type MutationContext = { actor: string; action: CollectionAuditAction; objectRef: string };

export class CollectionStore {
  readonly #db: DatabaseSync;

  constructor(databasePath: string) {
    this.#db = openCollectionDatabase(databasePath);
  }

  close(): void {
    this.#db.close();
  }

  listAudit(filters: CollectionAuditFilters = {}): CollectionAuditEvent[] {
    return queryCollectionAudit(this.#db, filters);
  }

  list(limit: number, before?: number): { items: RolloutSummary[]; nextBefore: number | null } {
    const cap = Math.min(limit, MAX_LIST_ROWS);
    const sql = `SELECT rowid AS seq, ${ROLLOUT_COLUMNS} FROM collection_rollouts r`;
    const query = before === undefined
      ? this.#db.prepare(`${sql} ORDER BY rowid DESC LIMIT ?`).all(cap + 1)
      : this.#db.prepare(`${sql} WHERE rowid < ? ORDER BY rowid DESC LIMIT ?`).all(before, cap + 1);
    const page = (query as unknown as Array<RolloutSummary & { seq: number }>).slice(0, cap);
    return { items: page.map(({ seq: _seq, ...row }) => row), nextBefore: query.length > cap ? page.at(-1)!.seq : null };
  }

  get(id: string): RolloutDetail {
    const row = this.#db.prepare(`SELECT ${ROLLOUT_COLUMNS}, rollback_agent_id AS rollbackAgentId,
      rollback_failure_count AS rollbackFailureCount FROM collection_rollouts r WHERE id = ?`).get(id) as unknown as RolloutRow | undefined;
    if (!row) throw new RolloutRejected('COLLECTION_NOT_FOUND');
    const rows = this.#db.prepare(`SELECT agent_id AS agentId, previous_stable_version AS previousStableVersion,
      manually_confirmed AS confirmed, failure_count AS failureCount, revision FROM collection_targets
      WHERE rollout_id = ? ORDER BY agent_id`).all(id) as unknown as TargetRow[];
    const { rollbackAgentId, rollbackFailureCount, ...summary } = row;
    const rollbackReason = rollbackAgentId !== null && rollbackFailureCount !== null
      ? { code: 'consecutive_failures' as const, agentId: rollbackAgentId, failureCount: rollbackFailureCount }
      : null;
    return { ...summary, rollbackReason, targets: rows.map((target) => this.#projectTarget(summary, target)) };
  }

  create(input: CreateRollout, actor: string): RolloutDetail {
    const id = randomUUID();
    return this.#mutate({ actor, action: 'collection.rollout.create', objectRef: id }, (at) => {
      const targets = input.targets.map((target) => this.#resolveBaseline(target));
      this.#db.prepare(`INSERT INTO collection_rollouts (id, target_version, status, created_at, updated_at)
        VALUES (?, ?, 'rollout', ?, ?)`).run(id, input.targetVersion, at, at);
      const insert = this.#db.prepare(`INSERT INTO collection_targets (rollout_id, agent_id, previous_stable_version)
        VALUES (?, ?, ?)`);
      for (const { agentId, previousStableVersion } of targets) insert.run(id, agentId, previousStableVersion);
      return this.get(id);
    });
  }

  report(id: string, agentId: string, report: ReportAgent, actor: string): RolloutDetail {
    const action = report.action === 'confirm' ? 'collection.rollout.confirm' : 'collection.rollout.failure';
    return this.#mutate({ actor, action, objectRef: id }, (at) => {
      const prior = this.get(id);
      const target = this.#targetForReport(prior, agentId, report);
      const next = applyReport(target, report);
      this.#recordTarget(id, next);
      const targets = prior.targets.map((row) => row.agentId === agentId ? next : row);
      this.#advance(prior, targets, next, at);
      return this.get(id);
    });
  }

  #projectTarget(rollout: RolloutSummary, target: TargetRow): RolloutTarget {
    const { confirmed, ...row } = target;
    return {
      ...row,
      manuallyConfirmed: confirmed === 1,
      recordedStableVersion: rollout.status === 'active' ? rollout.targetVersion : row.previousStableVersion,
      // 现有机器协议没有 Agent 安装版本的遥测字段，不能从登记记录推断。
      observedAppliedVersion: null,
    };
  }

  #resolveBaseline(target: CreateRollout['targets'][number]) {
    const { agentId } = target;
    const open = this.#db.prepare(`SELECT 1 FROM collection_targets t
      JOIN collection_rollouts r ON r.id = t.rollout_id WHERE t.agent_id = ? AND r.status = 'rollout'`).get(agentId);
    if (open) throw new RolloutRejected('COLLECTION_AGENT_BUSY');
    const stable = this.#db.prepare('SELECT version FROM collection_stable WHERE agent_id = ?').get(agentId) as { version: string } | undefined;
    if (stable && target.previousStableVersion !== undefined && target.previousStableVersion !== stable.version) {
      throw new RolloutRejected('COLLECTION_BASELINE_CHANGED');
    }
    return { agentId, previousStableVersion: stable?.version ?? target.previousStableVersion ?? null };
  }

  #targetForReport(rollout: RolloutDetail, agentId: string, report: ReportAgent): RolloutTarget {
    if (rollout.status !== 'rollout') throw new RolloutRejected('COLLECTION_FINALIZED');
    if (rollout.targetVersion !== report.targetVersion) throw new RolloutRejected('COLLECTION_WRONG_VERSION');
    const target = rollout.targets.find((row) => row.agentId === agentId);
    if (!target) throw new RolloutRejected('COLLECTION_NOT_TARGETED');
    return target;
  }

  #recordTarget(id: string, target: RolloutTarget): void {
    this.#db.prepare(`UPDATE collection_targets SET manually_confirmed = ?, failure_count = ?, revision = ?
      WHERE rollout_id = ? AND agent_id = ?`).run(
      Number(target.manuallyConfirmed), target.failureCount, target.revision, id, target.agentId,
    );
  }

  #advance(rollout: RolloutDetail, targets: RolloutTarget[], changed: RolloutTarget, at: number): void {
    const shouldRollback = changed.failureCount >= FAILURE_THRESHOLD;
    const status = shouldRollback ? 'rolled_back' : targets.every((row) => row.manuallyConfirmed) ? 'active' : 'rollout';
    this.#db.prepare(`UPDATE collection_rollouts SET status = ?, updated_at = ?, rollback_agent_id = ?,
      rollback_failure_count = ? WHERE id = ?`).run(
      status, at, shouldRollback ? changed.agentId : null, shouldRollback ? changed.failureCount : null, rollout.id,
    );
    if (status === 'rollout') return;
    const save = this.#db.prepare(`INSERT INTO collection_stable (agent_id, version) VALUES (?, ?)
      ON CONFLICT (agent_id) DO UPDATE SET version = excluded.version`);
    for (const target of targets) {
      const version = status === 'active' ? rollout.targetVersion : target.previousStableVersion;
      if (version !== null) save.run(target.agentId, version);
    }
  }

  #mutate(context: MutationContext, change: (atMs: number) => RolloutDetail): RolloutDetail {
    const result = inTransaction(this.#db, () => {
      const atMs = Date.now();
      let outcome: RolloutDetail | RolloutRejected;
      try {
        outcome = change(atMs);
      } catch (error) {
        // 业务拒绝仅在写入前触发；存储错误必须回滚业务与审计。
        if (!(error instanceof RolloutRejected)) throw error;
        outcome = error;
      }
      appendCollectionAudit(this.#db, { ...context, atMs, result: outcome instanceof RolloutRejected ? 'denied' : 'success' });
      return outcome;
    });
    if (result instanceof RolloutRejected) throw result;
    return result;
  }
}
