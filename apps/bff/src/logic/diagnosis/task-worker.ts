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

import type { DiagnosisReport, DiagnosisTaskSummary } from '@skywalking-horizon-ui/api-client';
import type { DiagnosisTaskStore } from './task-store.js';

interface Work {
  task: DiagnosisTaskSummary;
  isAllowed: () => boolean;
  begin: () => boolean;
  run: (signal: AbortSignal) => Promise<DiagnosisReport>;
}

/** 未完成工作不持久化访问凭据。重启后由任务库标记为中断，而非代替已退出的用户重放。 */
export class DiagnosisTaskWorker {
  private readonly queue: Work[] = [];
  private readonly stop = new AbortController();
  private active: { id: string; controller: AbortController } | null = null;
  private draining: Promise<void> | null = null;

  constructor(private readonly store: DiagnosisTaskStore, private readonly onFailure: (error: unknown) => void) {}

  append(work: Work): void {
    this.queue.push(work);
    this.schedule();
  }

  /** 状态先在任务库提交；即使读取方不遵守取消信号，晚到结果也不能写回。 */
  cancel(id: string): void {
    const pending = this.queue.findIndex(({ task }) => task.id === id);
    if (pending >= 0) this.queue.splice(pending, 1);
    if (this.active?.id === id) this.active.controller.abort();
  }

  private schedule(): void {
    this.draining ??= new Promise<void>((resolve) => setImmediate(resolve))
      .then(() => this.drain()).catch(this.onFailure).finally(() => {
        this.draining = null;
        if (this.queue.length > 0) this.schedule();
      });
  }

  private async drain(): Promise<void> {
    for (let work = this.queue.shift(); work; work = this.queue.shift()) {
      try { await this.execute(work); }
      catch (error) { this.onFailure(error); }
    }
  }

  private async execute(work: Work): Promise<void> {
    const { task, isAllowed } = work;
    if (this.stop.signal.aborted || !isAllowed()) {
      this.store.finish(task, null, 'interrupted');
      return;
    }
    if (!this.store.start(task)) return;
    const controller = new AbortController();
    this.active = { id: task.id, controller };
    try {
      await this.runStarted(work, AbortSignal.any([this.stop.signal, controller.signal]));
    } finally {
      this.active = null;
    }
  }

  private async runStarted({ task, isAllowed, begin, run }: Work, signal: AbortSignal): Promise<void> {
    let report: DiagnosisReport;
    try {
      if (!begin()) {
        this.store.finish(task, null, 'quota-exhausted');
        return;
      }
      report = await run(signal);
    } catch (error) {
      if (!signal.aborted) this.onFailure(error);
      this.store.finish(task, null, signal.aborted ? 'interrupted' : 'worker-failure');
      return;
    }
    if (signal.aborted || !isAllowed()) this.store.finish(task, null, 'interrupted');
    else if (!report.log && report.trace?.coverage === 'unavailable') this.store.finish(task, report, 'trace-unavailable');
    else this.store.finish(task, report, null);
  }

  async close(): Promise<void> {
    this.stop.abort();
    while (this.draining) await this.draining;
    this.store.close();
  }
}
