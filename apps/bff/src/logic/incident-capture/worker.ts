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

import type { EsRequestOptions } from '../../client/elasticsearch.js';
import type { LogSourceStore } from '../../logs/sources.js';
import type { LogRuleStore } from '../log-rules/rule-store.js';
import { readCaptureSnapshot } from './snapshot.js';
import type { CaptureJob, IncidentCaptureStore } from './store.js';

const TICK_MS = 5_000;
const MAX_PER_TICK = 4;

export interface CaptureWorkerDeps {
  store: IncidentCaptureStore;
  rules: LogRuleStore;
  sources: LogSourceStore;
  es?: EsRequestOptions;
  now?: () => number;
  isCaptureEnabled?: boolean;
  reportError: (stage: string, error: unknown) => void;
}

export class IncidentCaptureWorker {
  private readonly shutdown = new AbortController();
  private readonly now: () => number;
  private timer?: ReturnType<typeof setInterval>;
  private inFlight?: Promise<void>;

  constructor(private readonly deps: CaptureWorkerDeps) {
    this.now = deps.now ?? Date.now;
  }

  start(): void {
    if (this.timer || this.shutdown.signal.aborted) return;
    const tick = () => {
      if (this.inFlight) return;
      this.inFlight = this.runOnce().catch((error: unknown) => this.deps.reportError('scan', error))
        .finally(() => { this.inFlight = undefined; });
    };
    this.timer = setInterval(tick, TICK_MS);
    this.timer.unref();
    tick();
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    this.shutdown.abort();
    await this.inFlight;
  }

  async runOnce(): Promise<void> {
    const { store, reportError, isCaptureEnabled } = this.deps;
    if (this.shutdown.signal.aborted) return;
    if (isCaptureEnabled === false) {
      store.pause(this.now());
      return;
    }
    const skipped = store.scan(this.now());
    if (skipped > 0) reportError('capacity', new Error('现场保留已达容量上限'));
    for (let index = 0; index < MAX_PER_TICK && !this.shutdown.signal.aborted; index++) {
      const job = store.claim(this.now());
      if (!job) return;
      await this.capture(job);
    }
  }

  private async capture(job: CaptureJob): Promise<void> {
    const { store, rules, sources, es, reportError } = this.deps;
    const signal = this.shutdown.signal;
    try {
      const result = await readCaptureSnapshot(rules, sources, job, { ...es, signal });
      if (signal.aborted) store.release(job);
      else store.finish(job, result, this.now());
    } catch (error) {
      if (signal.aborted) { store.release(job); return; }
      reportError('snapshot', error);
      store.finish(job, { status: 'unavailable', reason: 'log_read_failed' }, this.now());
    }
  }
}
