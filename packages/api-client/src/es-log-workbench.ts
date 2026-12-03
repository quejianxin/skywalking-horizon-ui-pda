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

export type EsLogQueryMode = 'sls' | 'text';
export type EsLogQueryFilter = { field: string; op: 'eq' | 'neq'; value: string | number | boolean }
  | { field: string; op: 'exists' };

export interface EsLogQueryContext {
  sourceId: string;
  mode?: EsLogQueryMode;
  query?: string;
  filters?: EsLogQueryFilter[];
  startMs?: number;
  endMs?: number;
  windowMinutes?: number;
}

export interface EsLogSearchRequest extends EsLogQueryContext {
  /** 页码从 1 开始；PIT 续页必须同时带上上一页签发的游标。 */
  page?: number;
  pageSize?: number;
  sort?: 'asc' | 'desc';
  cursor?: string;
}

export interface EsLogSearchResponse {
  generatedAt: number;
  source: { id: string; name: string; index: string };
  window: { startMs: number; endMs: number };
  page: number;
  pageSize: number;
  hasNext: boolean;
  /** 仅 pit 提供稳定顺序；offset 每次读取独立快照。 */
  paginationMode: 'pit' | 'offset';
  nextCursor?: string;
  /** 命中总数；ES 可能只报告下界。 */
  total: number;
  /** 命中数不完整、使用了有界采样或到达分页上限。 */
  truncated: boolean;
  tookMs: number;
  reachable: boolean;
  error?: string;
  logs: EsLogRow[];
}

export interface EsLogField {
  name: string;
  types: string[];
  searchable: boolean;
  aggregatable: boolean;
}

export interface EsLogFieldsResponse {
  fields: EsLogField[];
  truncated: boolean;
}

export type EsLogAggregateRequest = EsLogQueryContext & { groupBy?: string };

export interface EsLogAggregateResponse {
  window: { startMs: number; endMs: number };
  intervalMs: number;
  histogram: { startMs: number; count: number }[];
  terms?: {
    field: string;
    buckets: { value: string | number | boolean; count: number }[];
    otherCount: number;
    countErrorUpperBound: number;
  };
  tookMs: number;
}

export interface EsLogPatternsResponse {
  patterns: { template: string; count: number }[];
  sampledRows: number;
  unclassifiedRows: number;
  isSampled: boolean;
}

export interface EsLogContextRequest {
  sourceId: string;
  index: string;
  id: string;
  timestamp: number;
  /** 未指定时只使用数据源配置的 Trace ID；不能定位则降级说明，不做宽查。 */
  field?: string;
}

export interface EsLogRow {
  diagnosisRef?: string;
  id: string;
  index: string | null;
  timestamp: number | null;
  message: string;
  level: string | null;
  service: string | null;
  traceId: string | null;
  fields: Record<string, unknown>;
}

export type EsLogContextResult = { status: 'missing' | 'unsupported' } | {
  status: 'ok';
  anchor: EsLogRow;
  before: EsLogRow[];
  after: EsLogRow[];
  hasMore: boolean;
  match: { kind: 'trace' | 'field'; field: string; radiusMs: number };
};

export interface SavedEsLogQuery {
  sourceId: string;
  mode: EsLogQueryMode;
  query: string;
  filters?: EsLogQueryFilter[];
  time: { kind: 'relative'; minutes: number } | { kind: 'absolute'; startMs: number; endMs: number };
  sort: 'asc' | 'desc';
  pageSize: number;
}

export interface SavedEsLogViewInput {
  name: string;
  query: SavedEsLogQuery;
}

export interface SavedEsLogView extends SavedEsLogViewInput {
  id: string;
  owner: string;
  visibility: 'private';
  createdAt: number;
}

export interface SavedEsLogViewList {
  writable: boolean;
  views: SavedEsLogView[];
}
