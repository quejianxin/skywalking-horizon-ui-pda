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

import type { CollectionEvent, IngestDiagnosisClient, IngestEvidencePage, IngestStats } from '../../client/ingest-diagnosis.js';
import { IngestDiagnosisUnavailable } from '../../client/ingest-diagnosis.js';

type SourceResult<T> = { state: 'available'; data: T } | { state: 'unconfigured' | 'unavailable'; data: null };
export interface CollectionOverview {
  policyVersion: string | null;
  stats: SourceResult<IngestStats>;
  events: SourceResult<{ items: CollectionEvent[]; limited: boolean }>;
}

const MAX_EVENT_PAGES = 10;
const EVENT_PAGE_BATCHES = 10;
const EVENT_QUERY_TIMEOUT_MS = 8_000;

export async function readCollectionOverview(
  ingest: IngestDiagnosisClient, limit: number, signal: AbortSignal,
): Promise<CollectionOverview> {
  const [stats, events] = await Promise.all([
    readSource(() => ingest.readStats(signal), signal),
    readSource(() => readRecent(ingest, limit, signal), signal),
  ]);
  return { policyVersion: ingest.policyVersion, stats, events };
}

async function readSource<T>(read: () => Promise<T>, clientSignal: AbortSignal): Promise<SourceResult<T>> {
  try {
    return { state: 'available', data: await read() };
  } catch (error) {
    clientSignal.throwIfAborted();
    if (error instanceof IngestDiagnosisUnavailable) return { state: error.reason, data: null };
    if (error instanceof DOMException && error.name === 'TimeoutError') return { state: 'unavailable', data: null };
    throw error;
  }
}

async function readRecent(ingest: IngestDiagnosisClient, limit: number, signal: AbortSignal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(EVENT_QUERY_TIMEOUT_MS)]);
  let cursor: string | undefined;
  let items: CollectionEvent[] = [];
  for (let pageIndex = 0; pageIndex < MAX_EVENT_PAGES; pageIndex += 1) {
    const page = await ingest.readEvidencePage({ limit: EVENT_PAGE_BATCHES, cursor }, deadline);
    items = [...items, ...pageEvents(page)].sort(newestFirst).slice(0, limit);
    if (finished(page, items, limit)) return { items, limited: false };
    if (page.nextCursor === cursor) throw new IngestDiagnosisUnavailable('unavailable');
    cursor = page.nextCursor ?? undefined;
  }
  return { items, limited: true };
}

function pageEvents(page: IngestEvidencePage): CollectionEvent[] {
  return page.items.flatMap((batch) => batch.events.map(({ eventId, eventType, status, occurredAt }) => ({
    eventId, eventType, status, occurredAt,
  })));
}

function newestFirst(left: CollectionEvent, right: CollectionEvent): number {
  return right.occurredAt - left.occurredAt;
}

function finished(page: IngestEvidencePage, items: CollectionEvent[], limit: number): boolean {
  if (page.nextCursor === null) return true;
  const lastBatch = page.items.at(-1);
  if (!lastBatch) throw new IngestDiagnosisUnavailable('unavailable');
  if (items.length < limit) return false;
  // Java 按批次的最新事件时间分页，而不是按全部事件逐条排序。
  const lastAnchor = lastBatch.events.length
    ? lastBatch.events.reduce((anchor, event) => Math.max(anchor, event.occurredAt), 0)
    : lastBatch.receivedAt;
  return lastAnchor <= items[limit - 1]!.occurredAt;
}
