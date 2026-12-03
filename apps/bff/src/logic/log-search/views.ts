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
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SavedEsLogView, SavedEsLogViewInput } from '@skywalking-horizon-ui/api-client';
import { ensureDiagnosisFile } from '../diagnosis/storage.js';
import { resolveQueryAst } from './query-context.js';

const MAX_VIEWS_PER_OWNER = 100;

const SCHEMA = `
  PRAGMA busy_timeout=3000;
  PRAGMA journal_mode=WAL;
  CREATE TABLE IF NOT EXISTS saved_log_view (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    name TEXT NOT NULL,
    query TEXT NOT NULL,
    ast TEXT NOT NULL,
    createdAt INTEGER NOT NULL,
    UNIQUE (owner, name)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS saved_log_view_owner ON saved_log_view(owner, createdAt DESC);
`;

export class LogViewLimitError extends Error {}

type LogViewRow = Omit<SavedEsLogView, 'query' | 'visibility'> & { query: string };

export class SavedLogViewStore {
  private readonly db: DatabaseSync;

  constructor(directory: string, private readonly now = Date.now) {
    const path = directory === ':memory:' ? directory : join(directory, 'saved-log-views.sqlite');
    if (path !== ':memory:') ensureDiagnosisFile(path);
    this.db = new DatabaseSync(path);
    try {
      this.db.exec(SCHEMA);
    } catch (error) {
      this.close();
      throw error;
    }
  }

  list(owner: string): SavedEsLogView[] {
    const rows = this.db.prepare('SELECT id, owner, name, query, createdAt FROM saved_log_view WHERE owner=? ORDER BY createdAt DESC,id').all(owner) as LogViewRow[];
    return rows.map((row) => ({ ...row, query: JSON.parse(row.query) as SavedEsLogView['query'], visibility: 'private' }));
  }

  create(owner: string, input: SavedEsLogViewInput): SavedEsLogView {
    const id = randomUUID();
    const createdAt = this.now();
    const { name, query } = input;
    const ast = resolveQueryAst(query);
    const result = this.db.prepare(`INSERT INTO saved_log_view(id,owner,name,query,ast,createdAt)
      SELECT ?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM saved_log_view WHERE owner=?) < ?
      ON CONFLICT(owner, name) DO NOTHING`)
      .run(id, owner, name, JSON.stringify(query), JSON.stringify({ expression: ast, filters: query.filters ?? [] }),
        createdAt, owner, MAX_VIEWS_PER_OWNER);
    if (result.changes === 0) throw new LogViewLimitError('同名查询已存在，或已达到个人保存查询上限');
    return { ...input, id, owner, visibility: 'private', createdAt };
  }

  remove(owner: string, id: string): boolean {
    return this.db.prepare('DELETE FROM saved_log_view WHERE owner=? AND id=?').run(owner, id).changes !== 0;
  }

  close(): void {
    this.db.close();
  }
}
