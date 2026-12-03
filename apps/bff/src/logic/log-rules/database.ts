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

/**
 * 日志规则引擎的 SQLite 结构。
 *
 * 评估记录、事件、状态转换与通知 outbox 在同一事务里提交。唯一约束承担
 * 去重：同一版本、分组、窗口只评估一次；同一事件同一转换只记一次；同一
 * 通知幂等键只入队一次。因此双副本或重启补算不会产生重复事件，仍可能重复
 * 投递同一条通知，接收端按幂等键去重。
 */

import { DatabaseSync } from 'node:sqlite';
import { ensureDiagnosisFile } from '../diagnosis/storage.js';

const SCHEMA = `
  PRAGMA foreign_keys=ON;
  PRAGMA busy_timeout=3000;
  PRAGMA journal_mode=WAL;
  PRAGMA synchronous=FULL;

  CREATE TABLE IF NOT EXISTS log_rule (
    id TEXT PRIMARY KEY,
    createdAt INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL,
    updatedBy TEXT NOT NULL,
    enabled INTEGER NOT NULL,
    generation INTEGER NOT NULL DEFAULT 0,
    disabledReason TEXT,
    activeVersion INTEGER,
    activeSpec TEXT,
    activeHash TEXT,
    activeSourceRef TEXT,
    draftSpec TEXT NOT NULL,
    draftHash TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS log_rule_version (
    ruleId TEXT NOT NULL,
    version INTEGER NOT NULL,
    spec TEXT NOT NULL,
    hash TEXT NOT NULL,
    sourceRef TEXT NOT NULL,
    publishedBy TEXT NOT NULL,
    publishedAt INTEGER NOT NULL,
    note TEXT NOT NULL,
    PRIMARY KEY (ruleId, version)
  ) STRICT;

  -- 每个规则只保留一条检查点；版本变化时由发布流程重置为“从最新窗口开始”。
  CREATE TABLE IF NOT EXISTS log_rule_checkpoint (
    ruleId TEXT PRIMARY KEY,
    version INTEGER NOT NULL,
    nextEvalEnd INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS log_rule_evaluation (
    ruleId TEXT NOT NULL,
    version INTEGER NOT NULL,
    groupKey TEXT NOT NULL,
    evalEndMs INTEGER NOT NULL,
    status TEXT NOT NULL,
    value REAL,
    denominator REAL,
    sampleCount INTEGER NOT NULL,
    dataQuality TEXT NOT NULL,
    note TEXT,
    PRIMARY KEY (ruleId, version, groupKey, evalEndMs)
  ) STRICT;

  CREATE INDEX IF NOT EXISTS log_eval_rule_time ON log_rule_evaluation(ruleId, evalEndMs DESC, groupKey);

  CREATE TABLE IF NOT EXISTS log_incident (
    id TEXT PRIMARY KEY,
    ruleId TEXT NOT NULL,
    ruleName TEXT NOT NULL,
    ruleVersion INTEGER NOT NULL,
    fingerprint TEXT NOT NULL,
    environment TEXT NOT NULL,
    groupKey TEXT NOT NULL,
    groupLabels TEXT NOT NULL,
    status TEXT NOT NULL,
    severity TEXT NOT NULL,
    pendingHits INTEGER NOT NULL,
    recoveryHits INTEGER NOT NULL,
    openedAt INTEGER NOT NULL,
    lastSeenAt INTEGER NOT NULL,
    closedAt INTEGER,
    ackActor TEXT,
    ackAt INTEGER,
    ackNote TEXT,
    silenceUntilMs INTEGER,
    lastNotifiedAt INTEGER NOT NULL DEFAULT 0,
    value REAL,
    sampleCount INTEGER NOT NULL,
    dataQuality TEXT NOT NULL,
    lastEvalEndMs INTEGER NOT NULL
  ) STRICT;

  -- 开放事件按指纹唯一；历史事件可以复用同一指纹。
  CREATE UNIQUE INDEX IF NOT EXISTS log_incident_open ON log_incident(fingerprint) WHERE closedAt IS NULL;
  CREATE INDEX IF NOT EXISTS log_incident_open_rule ON log_incident(ruleId) WHERE closedAt IS NULL;
  CREATE INDEX IF NOT EXISTS log_incident_rule ON log_incident(ruleId, openedAt DESC);
  CREATE INDEX IF NOT EXISTS log_incident_time ON log_incident(openedAt DESC, id);

  CREATE TABLE IF NOT EXISTS log_incident_transition (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    incidentId TEXT NOT NULL,
    type TEXT NOT NULL,
    evalEndMs INTEGER NOT NULL,
    atMs INTEGER NOT NULL,
    value REAL,
    note TEXT,
    UNIQUE (incidentId, type, evalEndMs)
  ) STRICT;

  CREATE INDEX IF NOT EXISTS log_transition_incident ON log_incident_transition(incidentId, evalEndMs);

  CREATE TABLE IF NOT EXISTS log_notification_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    incidentId TEXT NOT NULL,
    channelId TEXT NOT NULL,
    event TEXT NOT NULL,
    payload TEXT NOT NULL,
    idempotencyKey TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL,
    attempts INTEGER NOT NULL,
    nextAttemptAt INTEGER NOT NULL,
    lastError TEXT,
    claimToken TEXT,
    createdAt INTEGER NOT NULL,
    sentAt INTEGER
  ) STRICT;

  CREATE INDEX IF NOT EXISTS log_outbox_pending ON log_notification_outbox(status, nextAttemptAt);
  CREATE INDEX IF NOT EXISTS log_outbox_incident ON log_notification_outbox(incidentId, status, id);

  CREATE TABLE IF NOT EXISTS log_rule_audit (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    atMs INTEGER NOT NULL,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    result TEXT NOT NULL,
    objectRef TEXT NOT NULL
  ) STRICT;

  CREATE INDEX IF NOT EXISTS log_rule_audit_time ON log_rule_audit(atMs DESC, seq DESC);

  CREATE TABLE IF NOT EXISTS log_rule_engine_lease (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    owner TEXT NOT NULL,
    leaseUntil INTEGER NOT NULL
  ) STRICT;
`;

export function openRuleDatabase(path: string): DatabaseSync {
  if (path !== ':memory:') ensureDiagnosisFile(path);
  const db = new DatabaseSync(path);
  try {
    db.exec(SCHEMA);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function ruleTransaction<T>(db: DatabaseSync, run: () => T): T {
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
