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

import type { AgentDeliveryJob, AgentDeliverySelection, AgentDeliveryView } from '@skywalking-horizon-ui/api-client';
import type { BffClient } from '../client';

const BASE = '/api/admin/collection';
const DELIVERY = `${BASE}/agent-delivery`;
const ROLLOUTS = `${BASE}/rollouts`;

type SourceResult<T> = { state: 'available'; data: T } | { state: 'unconfigured' | 'unavailable'; data: null };
export interface CollectionStats {
  receivedBatchCount: number;
  receivedEventCount: number;
  failedEventCount: number;
  rejectedBatchCount: number;
  cleanedObjectCount: number;
}
export interface CollectionEvent {
  eventId: string;
  eventType: string;
  status: string;
  occurredAt: number;
}
export interface CollectionOverview {
  policyVersion: string | null;
  stats: SourceResult<CollectionStats>;
  events: SourceResult<{ items: CollectionEvent[]; limited: boolean }>;
}

export type RolloutStatus = 'rollout' | 'active' | 'rolled_back';
export type RolloutAction = 'confirm' | 'failure';
export interface RolloutSummary {
  id: string;
  targetVersion: string;
  status: RolloutStatus;
  createdAt: number;
  updatedAt: number;
}
export interface RolloutTarget {
  agentId: string;
  previousStableVersion: string | null;
  recordedStableVersion: string | null;
  observedAppliedVersion: string | null;
  manuallyConfirmed: boolean;
  failureCount: number;
  revision: number;
}
export interface RolloutDetail extends RolloutSummary {
  rollbackReason: { code: 'consecutive_failures'; agentId: string; failureCount: number } | null;
  targets: RolloutTarget[];
}
export interface RolloutList { items: RolloutSummary[]; nextBefore: number | null }
export interface RolloutCreate {
  targetVersion: string;
  targets: Array<{ agentId: string; previousStableVersion?: string }>;
}
export interface RolloutReport {
  action: RolloutAction;
  targetVersion: string;
  expectedRevision: number;
}

export class CollectionApi {
  constructor(private readonly bff: BffClient) {}

  overview(limit: number, signal?: AbortSignal): Promise<CollectionOverview> {
    return this.bff.request('GET', `${BASE}/overview?${new URLSearchParams({ limit: String(limit) })}`, undefined, undefined, signal);
  }

  list(before?: number, signal?: AbortSignal): Promise<RolloutList> {
    const path = before === undefined ? ROLLOUTS : `${ROLLOUTS}?${new URLSearchParams({ before: String(before) })}`;
    return this.bff.request('GET', path, undefined, undefined, signal);
  }

  readAgentDelivery(signal?: AbortSignal): Promise<AgentDeliveryView> {
    return this.bff.request('GET', DELIVERY, undefined, undefined, signal);
  }

  submitAgentDelivery(selection: AgentDeliverySelection): Promise<AgentDeliveryJob> {
    return this.bff.request('POST', DELIVERY, selection);
  }

  get(id: string, signal?: AbortSignal): Promise<RolloutDetail> {
    return this.bff.request('GET', `${ROLLOUTS}/${encodeURIComponent(id)}`, undefined, undefined, signal);
  }

  create(input: RolloutCreate): Promise<RolloutDetail> {
    return this.bff.request('POST', ROLLOUTS, input);
  }

  report(id: string, agentId: string, input: RolloutReport): Promise<RolloutDetail> {
    return this.bff.request('POST', `${ROLLOUTS}/${encodeURIComponent(id)}/agents/${encodeURIComponent(agentId)}`, input);
  }
}
