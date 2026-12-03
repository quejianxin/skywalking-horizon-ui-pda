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

import type { DiagnosisEventCheck, NativeTraceReadContext } from '@skywalking-horizon-ui/api-client';
import type { IngestDiagnosisClient } from '../../client/ingest-diagnosis.js';

const PAGE_SIZE = 50;
const MAX_PAGES = 5;
const SCAN_TIMEOUT_MS = 5_000;

export interface EventCheckScope {
  traceId: string;
  window: NonNullable<NativeTraceReadContext['window']>;
  eventId: string;
}

export async function verifyIngestEvent(
  ingest: Pick<IngestDiagnosisClient, 'readEvidencePage'>, scope: EventCheckScope, signal: AbortSignal,
): Promise<DiagnosisEventCheck> {
  if (scope.traceId.length > 64) return { status: 'incomplete' };
  const budget = AbortSignal.timeout(SCAN_TIMEOUT_MS);
  const scanSignal = AbortSignal.any([signal, budget]);
  const { traceId, eventId, window } = scope;
  let cursor: string | undefined;
  let isOutsideWindow = false;
  try {
    for (let index = 0; index < MAX_PAGES; index += 1) {
      // 接入的时间过滤按批次最新事件排序，不等于逐事件过滤；范围在读取投影后逐条确认。
      const page = await ingest.readEvidencePage({ traceId, limit: PAGE_SIZE, cursor }, scanSignal);
      const matching = page.items.flatMap(({ events }) => events)
        .filter((item) => item.eventId.toLowerCase() === eventId && item.traceId === traceId);
      const event = matching.find((item) => item.occurredAt >= window.startMs && item.occurredAt <= window.endMs);
      isOutsideWindow ||= matching.length > 0;
      if (event) return { status: 'verified', occurredAt: event.occurredAt, eventType: event.eventType, eventStatus: event.status };
      if (!page.nextCursor) return { status: isOutsideWindow ? 'outside-window' : 'not-in-scope' };
      if (page.nextCursor === cursor) return { status: 'incomplete' };
      cursor = page.nextCursor;
    }
    return { status: 'incomplete' };
  } catch (error) {
    if (signal.aborted) throw error;
    return { status: budget.aborted ? 'incomplete' : 'unavailable' };
  }
}
