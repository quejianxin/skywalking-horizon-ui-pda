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
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LogInvestigationProgress } from '@skywalking-horizon-ui/api-client';
import { expect, it } from 'vitest';
import { CHECKPOINT_RETENTION_MS } from './task-database.js';
import { DiagnosisTaskStore, type TaskAccess } from './task-store.js';

const NOW = Date.UTC(2026, 11, 2, 12);
const ACTOR = 'operator';
const WINDOW = { startMs: NOW - 60_000, endMs: NOW };
const ACCESS: TaskAccess = { actor: ACTOR, modes: ['investigation'], canReadOapInvestigation: true };
const first: LogInvestigationProgress = {
  source: { kind: 'oap', stage: 'default' }, scopeRef: 'fixture', window: WINDOW, intent: ['timeout'],
  steps: [{ ...WINDOW, queryId: 'q1', capturedAt: NOW, reason: 'initial', query: {}, status: 'partial', total: null, evidence: [] }],
};

it('重启保留已提交的检查点，不重放旧会话的任务，且按序号和期限只读', () => {
  const dir = mkdtempSync(join(tmpdir(), 'horizon-diagnosis-checkpoint-'));
  const path = join(dir, 'tasks.sqlite');
  let store: DiagnosisTaskStore | undefined;
  let now = NOW;
  try {
    store = new DiagnosisTaskStore(path, () => now);
    const { task } = store.admit({ actor: ACTOR, mode: 'investigation', requestId: randomUUID(), requestHash: 'fixture',
      traceId: null, policyVersion: '0', rulesVersion: 'fixture', logSource: 'oap' });
    expect(store.start(task)).toBe(true);
    store.checkpoint(task, first);
    store.checkpoint(task, { ...first, steps: [...first.steps, { ...first.steps[0], queryId: 'q2', reason: 'check-symptom' }] });
    store.checkpoint(task, first);
    expect(store.read(ACCESS, task.id).checkpoint?.sequence).toBe(2);
    store.close();
    store = undefined;
    now += 100;
    store = new DiagnosisTaskStore(path, () => now);
    expect(store.read(ACCESS, task.id)).toMatchObject({ status: 'failed', failure: 'interrupted', report: null,
      checkpoint: { sequence: 2, investigation: { steps: [{ queryId: 'q1' }, { queryId: 'q2' }] } } });
    expect(() => store!.read({ ...ACCESS, canReadOapInvestigation: false }, task.id)).toThrow('not-found');
    expect(store.list(ACCESS, { status: 'queued' })).toEqual([]);
    now = NOW + CHECKPOINT_RETENTION_MS;
    expect(store.read(ACCESS, task.id).checkpoint).toBeUndefined();
  } finally {
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
