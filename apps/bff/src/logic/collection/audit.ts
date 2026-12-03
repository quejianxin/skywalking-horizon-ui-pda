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

import type { DatabaseSync, SQLInputValue } from 'node:sqlite';

export interface CollectionAuditFilters {
  fromMs?: number;
  toMs?: number;
  actor?: string;
  action?: string;
  result?: string;
  limit?: number;
}

export interface CollectionAuditEvent {
  atMs: number;
  actor: string;
  action: string;
  objectRef: string;
  result: 'success' | 'denied' | 'failed';
}

export type CollectionAuditAction = 'collection.rollout.create' | 'collection.rollout.confirm' | 'collection.rollout.failure';
const MAX_AUDIT_ROWS = 100;

export function appendCollectionAudit(db: DatabaseSync, event: CollectionAuditEvent): void {
  db.prepare('INSERT INTO collection_audit (at_ms, actor, action, object_ref, result) VALUES (?, ?, ?, ?, ?)')
    .run(event.atMs, event.actor, event.action, event.objectRef, event.result);
}

export function queryCollectionAudit(db: DatabaseSync, filters: CollectionAuditFilters): CollectionAuditEvent[] {
  const input: Array<[string, SQLInputValue | undefined]> = [
    ['at_ms >= ?', filters.fromMs], ['at_ms <= ?', filters.toMs], ['actor = ?', filters.actor],
    ['action = ?', filters.action], ['result = ?', filters.result],
  ];
  const provided = input.filter((entry): entry is [string, SQLInputValue] => entry[1] !== undefined);
  const limit = Number.isSafeInteger(filters.limit) ? Math.max(1, Math.min(filters.limit!, MAX_AUDIT_ROWS)) : MAX_AUDIT_ROWS;
  const where = provided.length ? `WHERE ${provided.map(([clause]) => clause).join(' AND ')}` : '';
  return db.prepare(`SELECT at_ms AS atMs, actor, action, object_ref AS objectRef, result FROM collection_audit
    ${where} ORDER BY at_ms DESC, seq DESC LIMIT ?`).all(...provided.map(([, value]) => value), limit) as unknown as CollectionAuditEvent[];
}
