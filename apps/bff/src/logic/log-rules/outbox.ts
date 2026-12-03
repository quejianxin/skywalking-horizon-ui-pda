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
import type { DeliveryResult } from './dispatch.js';
import { ruleTransaction } from './database.js';

const CLAIM_MS = 30_000;
const MAX_ATTEMPTS = 8;
const MIN_RETRY_MS = 30_000;
const MAX_RETRY_MS = 30 * 60_000;

export interface ClaimedNotification {
  id: number;
  channelId: string;
  payload: string;
  idempotencyKey: string;
  attempts: number;
  claimToken: string;
}

export class NotificationOutbox {
  constructor(private readonly db: DatabaseSync) {}

  claim(now = Date.now()): ClaimedNotification | undefined {
    return ruleTransaction(this.db, () => {
      this.reconcile(now);
      const token = randomUUID();
      return this.db.prepare(`UPDATE log_notification_outbox SET status = 'sending', claimToken = ?,
        attempts = attempts + 1, nextAttemptAt = ? WHERE id = (
          SELECT q.id FROM log_notification_outbox q WHERE q.status = 'pending' AND q.nextAttemptAt <= ?
          AND NOT EXISTS (SELECT 1 FROM log_notification_outbox p WHERE p.incidentId = q.incidentId
            AND p.id < q.id AND p.status IN ('pending', 'sending'))
          ORDER BY q.nextAttemptAt, q.id LIMIT 1
        ) RETURNING id, channelId, payload, idempotencyKey, attempts, claimToken`)
        .get(token, now + CLAIM_MS, now) as unknown as ClaimedNotification | undefined;
    });
  }

  private reconcile(now: number): void {
    this.db.prepare(`UPDATE log_notification_outbox SET
      status = CASE WHEN attempts >= ? THEN 'failed' ELSE 'pending' END,
      claimToken = NULL, lastError = '投递租约已过期，投递结果未知'
      WHERE status = 'sending' AND nextAttemptAt <= ?`).run(MAX_ATTEMPTS, now);
    this.db.prepare(`UPDATE log_notification_outbox AS q SET status = 'suppressed'
      WHERE status = 'pending' AND EXISTS (SELECT 1 FROM log_incident i JOIN log_rule r ON r.id = i.ruleId
        WHERE i.id = q.incidentId AND (i.silenceUntilMs > ? OR r.enabled <> 1 OR r.activeVersion <> i.ruleVersion
          OR (q.event <> 'recovery' AND (i.closedAt IS NOT NULL OR i.ackAt IS NOT NULL))))`).run(now);
  }

  complete(item: ClaimedNotification, result: DeliveryResult, now = Date.now()): boolean {
    const canRetry = result.retryable && item.attempts < MAX_ATTEMPTS;
    const status = result.ok ? 'sent' : canRetry ? 'pending' : 'failed';
    const backoff = Math.min(MIN_RETRY_MS * 2 ** (item.attempts - 1), MAX_RETRY_MS);
    const updated = this.db.prepare(`UPDATE log_notification_outbox SET status = ?, claimToken = NULL,
      nextAttemptAt = ?, sentAt = ?, lastError = ? WHERE id = ? AND status = 'sending' AND claimToken = ? AND nextAttemptAt > ?`)
      .run(status, now + backoff, result.ok ? now : null, result.error, item.id, item.claimToken, now);
    return Number(updated.changes) === 1;
  }

  counts(): { pendingNotifications: number; failedNotifications: number } {
    const row = this.db.prepare(`SELECT COUNT(*) FILTER (WHERE status IN ('pending', 'sending')) AS pending,
      COUNT(*) FILTER (WHERE status = 'failed') AS failed FROM log_notification_outbox
      WHERE status IN ('pending', 'sending', 'failed')`).get();
    return { pendingNotifications: Number(row?.pending ?? 0), failedNotifications: Number(row?.failed ?? 0) };
  }
}
