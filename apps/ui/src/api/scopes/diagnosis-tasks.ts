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

import type {
  DiagnosisAuditEvent, DiagnosisAuditFilter, DiagnosisEventCheck, DiagnosisSqlCheck, DiagnosisFeedback, DiagnosisTask, DiagnosisTaskFilter,
  DiagnosisTaskInput, DiagnosisTaskSummary,
} from '@skywalking-horizon-ui/api-client';
import type { BffClient } from '../client';

const TASKS = '/api/diagnosis/tasks';

function queryOf(filter: object): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filter)) {
    if (value !== undefined && value !== '') params.set(key, String(value));
  }
  return params.size > 0 ? `?${params}` : '';
}

export class DiagnosisTasksApi {
  constructor(private readonly bff: BffClient) {}

  list(filter: DiagnosisTaskFilter, signal?: AbortSignal): Promise<{ tasks: DiagnosisTaskSummary[] }> {
    return this.bff.request('GET', `${TASKS}${queryOf(filter)}`, undefined, undefined, signal);
  }
  read(id: string, signal?: AbortSignal): Promise<DiagnosisTask> {
    return this.bff.request('GET', `${TASKS}/${encodeURIComponent(id)}`, undefined, undefined, signal);
  }
  follow(id: string): EventSource | null {
    return typeof EventSource === 'undefined' ? null : new EventSource(`${TASKS}/${encodeURIComponent(id)}/stream`);
  }
  cancel(id: string): Promise<DiagnosisTask> {
    return this.bff.request('POST', `${TASKS}/${encodeURIComponent(id)}/cancel`);
  }
  create(input: DiagnosisTaskInput): Promise<DiagnosisTaskSummary> {
    return this.bff.request('POST', TASKS, input);
  }
  feedback(id: string, value: DiagnosisFeedback): Promise<DiagnosisTask> {
    return this.bff.request('POST', `${TASKS}/${encodeURIComponent(id)}/feedback`, { value });
  }
  acknowledge(id: string, alertId: string): Promise<DiagnosisTask> {
    return this.bff.request('POST', `${TASKS}/${encodeURIComponent(id)}/alerts/${encodeURIComponent(alertId)}/ack`, {});
  }
  verifyEvent(id: string, eventId: string, signal?: AbortSignal): Promise<DiagnosisEventCheck> {
    return this.bff.request('GET', `${TASKS}/${encodeURIComponent(id)}/evidence/event${queryOf({ eventId })}`, undefined, undefined, signal);
  }
  verifySql(id: string, traceId: string, signal?: AbortSignal): Promise<DiagnosisSqlCheck> {
    return this.bff.request('GET', `${TASKS}/${encodeURIComponent(id)}/evidence/sql${queryOf({ traceId })}`, undefined, undefined, signal);
  }
  audit(filter: DiagnosisAuditFilter, signal?: AbortSignal): Promise<{ events: DiagnosisAuditEvent[] }> {
    return this.bff.request('GET', `/api/admin/diagnosis-audit${queryOf(filter)}`, undefined, undefined, signal);
  }
}
