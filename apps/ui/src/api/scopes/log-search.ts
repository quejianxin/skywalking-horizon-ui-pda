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

/** Elasticsearch 日志检索：数据源下拉、SLS 子集语法检索、日志串到 OAP Trace。
 *
 * 与 `bff.adminLogSources` 分属两套权限——这里需要全局 `logs:read` 和明确的 `external-logs:read`，所以数据源
 * 列表只带 id、名称与索引，没有地址、凭据和字段映射。 */

import type {
  EsLogAggregateRequest, EsLogAggregateResponse, EsLogContextRequest, EsLogContextResult,
  EsLogFieldsResponse, EsLogPatternsResponse, EsLogQueryContext, EsLogSearchRequest, EsLogSearchResponse,
  SavedEsLogView, SavedEsLogViewInput, SavedEsLogViewList,
} from '@skywalking-horizon-ui/api-client';
import type { BffClient } from '../client';

export type { EsLogRow, EsLogSearchRequest, EsLogSearchResponse } from '@skywalking-horizon-ui/api-client';

export interface EsLogSourceSummary {
  id: string;
  name: string;
  index: string;
}

export interface EsLogSourceList {
  sources: EsLogSourceSummary[];
}

export type LogEntityKind = 'mq' | 'db' | 'rpc' | 'http';

/** 从关联 Trace 的 Span 汇总出的一个下游实体。 */
export interface LogEntity {
  kind: LogEntityKind;
  name: string;
  component: string;
  peer: string;
  spanCount: number;
  traceIds: string[];
}

export interface LinkedTraceSummary {
  traceId: string;
  startMs: number;
  durationMs: number;
  isError: boolean;
  services: string[];
  spanCount: number;
}

export interface EsLogTraceLinkRequest {
  rowTraceIds: Array<string | null>;
}

export interface EsLogTraceLinkResponse {
  traces: LinkedTraceSummary[];
  entities: Record<LogEntityKind, LogEntity[]>;
  linkedCount: number;
  unlinkedCount: number;
  missingTraceCount: number;
  failedTraceCount: number;
  skippedTraceCount: number;
}

export class LogSearchApi {
  constructor(private readonly bff: BffClient) {}

  sources(signal?: AbortSignal): Promise<EsLogSourceList> {
    return this.bff.request<EsLogSourceList>('GET', '/api/logs/sources', undefined, undefined, signal);
  }

  search(req: EsLogSearchRequest, signal?: AbortSignal): Promise<EsLogSearchResponse> {
    return this.bff.request<EsLogSearchResponse>('POST', '/api/logs/search', req, undefined, signal);
  }

  fields(sourceId: string, signal?: AbortSignal): Promise<EsLogFieldsResponse> {
    return this.bff.request('GET', `/api/logs/fields?sourceId=${encodeURIComponent(sourceId)}`, undefined, undefined, signal);
  }

  aggregate(req: EsLogAggregateRequest, signal?: AbortSignal): Promise<EsLogAggregateResponse> {
    return this.bff.request('POST', '/api/logs/aggregate', req, undefined, signal);
  }

  patterns(req: EsLogQueryContext, signal?: AbortSignal): Promise<EsLogPatternsResponse> {
    return this.bff.request('POST', '/api/logs/patterns', req, undefined, signal);
  }

  context(req: EsLogContextRequest, signal?: AbortSignal): Promise<EsLogContextResult> {
    return this.bff.request('POST', '/api/logs/context', req, undefined, signal);
  }

  views(signal?: AbortSignal): Promise<SavedEsLogViewList> {
    return this.bff.request('GET', '/api/logs/views', undefined, undefined, signal);
  }

  saveView(input: SavedEsLogViewInput): Promise<SavedEsLogView> {
    return this.bff.request('POST', '/api/logs/views', input);
  }

  deleteView(id: string): Promise<void> {
    return this.bff.request('DELETE', `/api/logs/views/${encodeURIComponent(id)}`);
  }

  traceLink(req: EsLogTraceLinkRequest, signal?: AbortSignal): Promise<EsLogTraceLinkResponse> {
    return this.bff.request<EsLogTraceLinkResponse>('POST', '/api/logs/trace-link', req, undefined, signal);
  }
}
