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
import type { LogIncident, LogIncidentTransition, LogRuleDataQuality } from '@skywalking-horizon-ui/api-client';
import { buildNotificationPayload, type NotificationEvent } from './dispatch.js';
import { advanceState, evaluateCondition, everyMs, groupKeyOf, idleState, incidentFingerprint, RULE_LIMITS, windowRange } from './model.js';
import type { StateBefore } from './model.js';
import type { ActiveRule } from './rule-store.js';
import type { WindowEvaluation, EvaluatedGroup } from './evaluator.js';

export interface IncidentRow extends Omit<LogIncident, 'groupLabels' | 'ack'> {
  groupLabels: string;
  pendingHits: number;
  recoveryHits: number;
  ackActor: string | null;
  ackAt: number | null;
  ackNote: string | null;
  lastNotifiedAt: number;
}

export interface WindowCommit {
  rule: ActiveRule;
  owner: string;
  expected: number | null;
  evalEndMs: number;
  evaluation: WindowEvaluation;
  notify: boolean;
  hasGap?: boolean;
}

export interface Observation extends EvaluatedGroup {
  key: string;
  dataQuality: LogRuleDataQuality;
  note?: string;
}

export function openState(row: IncidentRow | undefined): StateBefore {
  if (!row || row.closedAt !== null) return idleState();
  return { status: row.status as StateBefore['status'], pendingHits: row.pendingHits, recoveryHits: row.recoveryHits };
}

function observations(
  input: WindowCommit,
  open: ReadonlyMap<string, IncidentRow>,
): Observation[] {
  const { rule, evaluation } = input;
  const byKey = new Map<string, Observation>();
  if (evaluation.dataQuality === 'complete') {
    for (const group of evaluation.groups) {
      const key = groupKeyOf(rule.spec.groupBy, group.labels);
      byKey.set(key, { ...group, key, dataQuality: 'complete' });
    }
  }
  for (const [key, row] of open) {
    if (byKey.has(key)) continue;
    byKey.set(key, { key, labels: JSON.parse(row.groupLabels) as Record<string, string>, count: 0,
      population: 0, dataQuality: evaluation.dataQuality });
  }
  if (byKey.size === 0) {
    const dataQuality = rule.spec.groupBy.length > 0 && evaluation.dataQuality === 'complete'
      ? 'unknown' : evaluation.dataQuality;
    byKey.set('[]', { key: '[]', labels: {}, count: 0, population: 0, dataQuality });
  }
  return [...byKey.values()];
}

function capacityMarker(note: string): Observation {
  return { key: '[]', labels: {}, count: 0, population: 0, dataQuality: 'partial', note };
}

export function boundedObservations(input: WindowCommit, open: ReadonlyMap<string, IncidentRow>): Observation[] {
  const limit = RULE_LIMITS.groupsPerWindow;
  if (open.size > limit) return [capacityMarker('已开放分组超过评估上限，请调整并重新发布规则')];
  const groups = observations(input, open);
  if (groups.length <= limit) return groups;
  // ES 返回完整数据，但当前容量无法容纳新分组。仍评估已开放分组，避免满额时无法恢复。
  return [capacityMarker('已开放与当前分组的总数超过评估上限，暂缓判断新分组'),
    ...groups.filter(({ key }) => open.has(key))];
}

function eventContext(input: WindowCommit, group: Observation, row: IncidentRow | undefined, now: number) {
  const { rule, evalEndMs } = input;
  const observed = evaluateCondition(rule.spec, { population: group.population, sampleCount: group.count,
    metricValue: group.metricValue, dataQuality: group.dataQuality });
  const before = openState(row);
  const isContinuous = !input.hasGap && (!row || row.lastEvalEndMs === evalEndMs - everyMs(rule.spec));
  const continuous = isContinuous ? before : { ...before, pendingHits: 0, recoveryHits: 0 };
  const decision = advanceState(rule.spec, continuous, observed.conditionMet, observed.recoveryMet);
  const dataQuality = observed.conditionMet === null && group.dataQuality === 'complete' ? 'unknown' : group.dataQuality;
  const note = [input.hasGap ? '恢复评估前存在未覆盖的历史窗口' : '', group.note,
    ...(input.evaluation.warnings.slice(0, 3)), observed.note ?? decision.note].filter(Boolean).join('；') || null;
  return { rule, evalEndMs, group, row, now, decision, dataQuality, note, value: observed.value,
    hasDecision: observed.conditionMet !== null, mayNotify: input.notify };
}

type EventContext = ReturnType<typeof eventContext>;

export function applyGroup(db: DatabaseSync, input: WindowCommit, group: Observation, row: IncidentRow | undefined, now: number): void {
  const ctx = eventContext(input, group, row, now);
  const inserted = db.prepare(`INSERT INTO log_rule_evaluation
    (ruleId, version, groupKey, evalEndMs, status, value, denominator, sampleCount, dataQuality, note)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`)
    .run(ctx.rule.id, ctx.rule.version, group.key, ctx.evalEndMs, ctx.decision.status, ctx.value,
      group.dataQuality === 'complete' && ctx.rule.spec.condition.metric !== 'p95' ? group.population : null,
      group.count, ctx.dataQuality, ctx.note);
  if (Number(inserted.changes) === 0 || (!row && ctx.decision.status === 'OK')) return;
  const id = row?.id ?? createIncident(db, ctx);
  if (row) updateIncident(db, id, ctx);
  const { transition } = ctx.decision;
  if (transition) writeTransition(db, id, transition, ctx);
  if (isClosing(ctx)) suppressUnfinished(db, id, true);
  const event = notificationOf(db, id, ctx);
  const channel = ctx.rule.spec.notification;
  if (event && channel) enqueue(db, id, event, channel.channelId, ctx);
}

function isClosing(ctx: EventContext): boolean {
  return ctx.decision.status === 'OK' || ctx.decision.status === 'RECOVERED';
}

function createIncident(db: DatabaseSync, ctx: EventContext): string {
  const { rule, group, decision, evalEndMs } = ctx;
  const id = randomUUID();
  db.prepare(`INSERT INTO log_incident
    (id, ruleId, ruleName, ruleVersion, fingerprint, environment, groupKey, groupLabels, status, severity,
     pendingHits, recoveryHits, openedAt, lastSeenAt, value, sampleCount, dataQuality, lastEvalEndMs)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, rule.id, rule.spec.name, rule.version, incidentFingerprint(rule.id, rule.spec.environment, group.key),
      rule.spec.environment, group.key, JSON.stringify(group.labels), decision.status, rule.spec.severity,
      decision.pendingHits, decision.recoveryHits, evalEndMs, evalEndMs, ctx.value, group.count, ctx.dataQuality, evalEndMs);
  return id;
}

function updateIncident(db: DatabaseSync, id: string, ctx: EventContext): void {
  const { decision, evalEndMs, row } = ctx;
  db.prepare(`UPDATE log_incident SET status = ?, pendingHits = ?, recoveryHits = ?, lastSeenAt = ?,
    value = ?, sampleCount = ?, dataQuality = ?, lastEvalEndMs = ?, closedAt = ? WHERE id = ?`)
    .run(decision.status === 'OK' ? 'CLEARED' : decision.status, decision.pendingHits, decision.recoveryHits,
      ctx.hasDecision ? evalEndMs : row?.lastSeenAt ?? evalEndMs, ctx.value, ctx.group.count, ctx.dataQuality,
      evalEndMs, isClosing(ctx) ? ctx.now : null, id);
}

function writeTransition(db: DatabaseSync, id: string, transition: LogIncidentTransition['type'], ctx: EventContext): void {
  db.prepare(`INSERT INTO log_incident_transition(incidentId, type, evalEndMs, atMs, value, note)
    VALUES (?, ?, ?, ?, ?, ?)`).run(id, transition, ctx.evalEndMs, ctx.now, ctx.value, ctx.note);
}

function notificationOf(db: DatabaseSync, id: string, ctx: EventContext): NotificationEvent | null {
  const { row, decision, hasDecision, mayNotify, rule, now } = ctx;
  const channel = rule.spec.notification;
  if (!mayNotify || !hasDecision || !channel || (row?.silenceUntilMs ?? 0) > now) return null;
  if (decision.notify === 'recovery') {
    const attempted = db.prepare(`SELECT 1 FROM log_notification_outbox WHERE incidentId = ?
      AND event IN ('firing', 'repeat') AND (attempts > 0 OR status = 'sent') LIMIT 1`).get(id);
    return attempted ? 'recovery' : null;
  }
  if (row?.ackAt != null) return null;
  if (decision.notify === 'firing') return 'firing';
  if (decision.status !== 'FIRING') return null;
  const pending = db.prepare(`SELECT 1 FROM log_notification_outbox WHERE incidentId = ?
    AND status IN ('pending', 'sending') LIMIT 1`).get(id);
  if (pending || now - (row?.lastNotifiedAt ?? 0) < channel.repeatMinutes * 60_000) return null;
  return row?.lastNotifiedAt ? 'repeat' : 'firing';
}

function enqueue(db: DatabaseSync, id: string, event: NotificationEvent, channelId: string, ctx: EventContext): void {
  const { rule, group, evalEndMs, now } = ctx;
  const body = buildNotificationPayload({
    event, incidentId: id, ruleId: rule.id, ruleName: rule.spec.name,
    fingerprint: incidentFingerprint(rule.id, rule.spec.environment, group.key),
    environment: rule.spec.environment, severity: rule.spec.severity, window: windowRange(rule.spec, evalEndMs),
    value: ctx.value, valueUnit: rule.spec.condition.aggregation?.unit, sampleCount: group.count, status: ctx.decision.status,
  });
  db.prepare(`INSERT INTO log_notification_outbox
    (incidentId, channelId, event, payload, idempotencyKey, status, attempts, nextAttemptAt, createdAt)
    VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?)`)
    .run(id, channelId, event, body, `${id}:${event}:${evalEndMs}`, now, now);
  db.prepare('UPDATE log_incident SET lastNotifiedAt = ? WHERE id = ?').run(now, id);
}

export function suppressUnfinished(db: DatabaseSync, incidentId: string, keepRecovery: boolean): void {
  db.prepare(`UPDATE log_notification_outbox SET status = 'suppressed', claimToken = NULL
    WHERE incidentId = ? AND status IN ('pending', 'sending') AND (event <> 'recovery' OR ? = 0)`)
    .run(incidentId, keepRecovery ? 1 : 0);
}
