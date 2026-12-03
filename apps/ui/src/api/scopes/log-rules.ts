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
  IncidentCaptureResponse, LogIncidentDetail, LogIncidentPage, LogIncidentQuery, LogRuleBacktest, LogRuleBacktestRequest,
  LogRuleDetail, LogRuleDraftRequest, LogRuleEngineStatus, LogRuleEvaluationPage, LogRuleList,
  LogRulePublishRequest, LogRuleUpdateRequest, LogRuleVersion,
} from '@skywalking-horizon-ui/api-client';
import type { BffClient } from '../client';

const RULES = '/api/log-rules';
const INCIDENTS = '/api/log-incidents';

type PageQuery = { after?: string; limit?: number };

function querySuffix(query: Record<string, string | number | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params.set(key, String(value));
  }
  return params.size ? `?${params}` : '';
}

const rulePath = (id: string) => `${RULES}/${encodeURIComponent(id)}`;
const incidentPath = (id: string) => `${INCIDENTS}/${encodeURIComponent(id)}`;

export class LogRulesApi {
  constructor(private readonly bff: BffClient) {}

  list(signal?: AbortSignal): Promise<LogRuleList> {
    return this.bff.request('GET', RULES, undefined, undefined, signal);
  }

  read(id: string, signal?: AbortSignal): Promise<LogRuleDetail> {
    return this.bff.request('GET', rulePath(id), undefined, undefined, signal);
  }

  create(input: LogRuleDraftRequest): Promise<LogRuleDetail> {
    return this.bff.request('POST', RULES, input);
  }

  update(id: string, spec: LogRuleDraftRequest, expectedDraftHash: string): Promise<LogRuleDetail> {
    const input: LogRuleUpdateRequest = { spec, expectedDraftHash };
    return this.bff.request('PUT', rulePath(id), input);
  }

  remove(id: string, expectedDraftHash: string): Promise<void> {
    return this.bff.request('DELETE', rulePath(id), { expectedDraftHash });
  }

  publish(id: string, input: LogRulePublishRequest): Promise<LogRuleDetail> {
    return this.bff.request('POST', `${rulePath(id)}/publish`, input);
  }

  enable(id: string): Promise<LogRuleDetail> {
    return this.bff.request('POST', `${rulePath(id)}/enable`, {});
  }

  disable(id: string): Promise<LogRuleDetail> {
    return this.bff.request('POST', `${rulePath(id)}/disable`, {});
  }

  test(id: string, input: LogRuleBacktestRequest, signal?: AbortSignal): Promise<LogRuleBacktest> {
    return this.bff.request('POST', `${rulePath(id)}/test`, input, undefined, signal);
  }

  evaluations(id: string, query: PageQuery, signal?: AbortSignal): Promise<LogRuleEvaluationPage> {
    return this.bff.request('GET', `${rulePath(id)}/evaluations${querySuffix({ ...query })}`, undefined, undefined, signal);
  }

  versions(id: string, includeVersion?: number, signal?: AbortSignal): Promise<{ versions: LogRuleVersion[] }> {
    return this.bff.request('GET', `${rulePath(id)}/versions${querySuffix({ includeVersion })}`, undefined, undefined, signal);
  }

  channels(signal?: AbortSignal): Promise<LogRuleEngineStatus> {
    return this.bff.request('GET', `${RULES}/channels`, undefined, undefined, signal);
  }

  listIncidents(query: LogIncidentQuery & PageQuery, signal?: AbortSignal): Promise<LogIncidentPage> {
    return this.bff.request('GET', `${INCIDENTS}${querySuffix({ ...query })}`, undefined, undefined, signal);
  }

  incident(id: string, signal?: AbortSignal): Promise<LogIncidentDetail> {
    return this.bff.request('GET', incidentPath(id), undefined, undefined, signal);
  }

  capture(id: string, signal?: AbortSignal): Promise<IncidentCaptureResponse> {
    return this.bff.request('GET', `${incidentPath(id)}/capture`, undefined, undefined, signal);
  }

  ack(id: string, note: string): Promise<LogIncidentDetail> {
    return this.bff.request('POST', `${incidentPath(id)}/ack`, { note });
  }

  silence(id: string, untilMs: number): Promise<LogIncidentDetail> {
    return this.bff.request('POST', `${incidentPath(id)}/silence`, { untilMs });
  }
}
