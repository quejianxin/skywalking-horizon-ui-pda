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

import { closeSync, lstatSync, openSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const BUSY_TIMEOUT_MS = 3_000;
const PRIVATE_FILE_MODE = 0o600;
const GROUP_OR_OTHER_MODE = 0o077;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS collection_rollouts (
    id TEXT PRIMARY KEY,
    target_version TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('rollout', 'active', 'rolled_back')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    rollback_agent_id TEXT,
    rollback_failure_count INTEGER
  ) STRICT;
  CREATE TABLE IF NOT EXISTS collection_targets (
    rollout_id TEXT NOT NULL REFERENCES collection_rollouts(id),
    agent_id TEXT NOT NULL,
    previous_stable_version TEXT,
    manually_confirmed INTEGER NOT NULL DEFAULT 0 CHECK (manually_confirmed IN (0, 1)),
    failure_count INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (rollout_id, agent_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS collection_targets_by_agent ON collection_targets(agent_id);
  CREATE TABLE IF NOT EXISTS collection_stable (
    agent_id TEXT PRIMARY KEY,
    version TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS collection_audit (
    seq INTEGER PRIMARY KEY,
    at_ms INTEGER NOT NULL,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    object_ref TEXT NOT NULL,
    result TEXT NOT NULL CHECK (result IN ('success', 'denied', 'failed'))
  ) STRICT;
  CREATE INDEX IF NOT EXISTS collection_audit_by_time ON collection_audit(at_ms, seq);
`;

export function openCollectionDatabase(databasePath: string): DatabaseSync {
  if (!isAbsolute(databasePath) || resolve(databasePath) !== databasePath) {
    throw new Error('采集治理数据库必须位于规范的绝对路径');
  }
  ensurePrivateStorage(databasePath);
  const db = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    inTransaction(db, () => db.exec(SCHEMA));
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function ensurePrivateStorage(databasePath: string): void {
  const uid = process.getuid?.();
  const directory = lstatSync(dirname(databasePath));
  if (!directory.isDirectory() || directory.mode & GROUP_OR_OTHER_MODE
      || (uid !== undefined && directory.uid !== uid)) {
    throw new Error('采集治理数据库目录必须为当前运行用户所有且不向其他用户开放');
  }
  try {
    closeSync(openSync(databasePath, 'wx', PRIVATE_FILE_MODE));
  } catch (error) {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST')) throw error;
  }
  const file = lstatSync(databasePath);
  if (!file.isFile() || file.nlink !== 1 || file.mode & GROUP_OR_OTHER_MODE
      || (uid !== undefined && file.uid !== uid)) {
    throw new Error('采集治理数据库必须为当前运行用户所有的私有普通文件');
  }
}

export function inTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], '采集治理事务回滚失败');
    }
    throw error;
  }
}
