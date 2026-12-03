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

/**
 * 外部 Elasticsearch 日志规则、事件与通知的共享类型。
 *
 * 这些规则由 Horizon 自己的评估器定时执行，不写回 OAP 的告警存储；原生
 * 告警页面保持只读。规则只保存渠道 ID，Webhook 地址与签名密钥留在部署
 * 配置里，接口不会回显。
 */

export type LogRuleMetric = 'count' | 'ratio' | 'p95';
export type LogRuleOperator = 'gt' | 'gte' | 'lt' | 'lte';
export type LogRuleSeverity = 'P1' | 'P2' | 'P3' | 'P4';
export type LogRuleNoData = 'unknown' | 'alert';
export type LogRuleDataQuality = 'complete' | 'partial' | 'unknown';
export type LogRuleEvaluationStatus = 'OK' | 'PENDING' | 'FIRING' | 'RECOVERY_OBSERVATION' | 'RECOVERED';

/** 固定 UTC 窗口：窗口为 `[evalEnd - size, evalEnd)`。 */
export interface LogRuleWindow {
  sizeMinutes: number;
  everyMinutes: number;
  latenessMinutes: number;
}

export interface LogRuleCondition {
  metric: LogRuleMetric;
  op: LogRuleOperator;
  /** count 为条数；ratio 为 0–1；p95 使用原字段单位。 */
  value: number;
  consecutive: number;
  /** ratio 按分母文档数计；p95 按有效数值个数计。 */
  minSample: number;
  /** ratio 分母为空时使用窗口内全部日志。 */
  denominatorQuery: string;
  aggregation?: { field: string; unit: string };
}

export interface LogRuleRecovery {
  op: LogRuleOperator;
  value: number;
  consecutive: number;
}

export interface LogRuleNotification {
  channelId: string;
  repeatMinutes: number;
}

/** 一条规则的可编辑内容；发布后冻结为版本。 */
export interface LogRuleSpec {
  name: string;
  description: string;
  sourceId: string;
  environment: string;
  /** SLS 子集查询语法；空串表示只按时间窗匹配。 */
  query: string;
  window: LogRuleWindow;
  groupBy: string[];
  condition: LogRuleCondition;
  recovery: LogRuleRecovery | null;
  noData: LogRuleNoData;
  severity: LogRuleSeverity;
  notification: LogRuleNotification | null;
}

export interface LogRuleSummary {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  activeVersion: number | null;
  draftVersion: number | null;
  sourceId: string;
  environment: string;
  severity: LogRuleSeverity;
  updatedAt: number;
  updatedBy: string;
  /** 最近一次评估的窗口结束时间与状态；未评估时为 null。 */
  lastEvalEnd: number | null;
  lastStatus: LogRuleEvaluationStatus | null;
  lastDataQuality: LogRuleDataQuality | null;
  openIncidents: number;
}

export interface LogRuleDetail {
  summary: LogRuleSummary;
  /** 编辑器里的草稿；尚未发布时就是唯一版本。 */
  draft: LogRuleSpec;
  draftHash: string;
  /** 当前生效版本的内容；未发布时为 null。 */
  active: LogRuleSpec | null;
  disabledReason: string | null;
  /** 当前数据源与生效版本保存的绑定不一致，需要重新发布。 */
  sourceBindingChanged?: boolean;
}

export interface LogRuleEvaluation {
  ruleId: string;
  version: number;
  groupKey: string;
  groupLabels: Record<string, string>;
  evalEndMs: number;
  status: LogRuleEvaluationStatus;
  value: number | null;
  denominator: number | null;
  sampleCount: number;
  dataQuality: LogRuleDataQuality;
  note: string | null;
}

export interface LogRuleEvaluationPage {
  evaluations: LogRuleEvaluation[];
  nextBeforeEvalEnd: number | null;
  nextCursor: string | null;
}

export interface LogRuleAuditEvent {
  atMs: number;
  actor: string;
  action: string;
  result: 'success' | 'denied' | 'failed';
  objectRef: string;
}

export interface LogIncident {
  id: string;
  ruleId: string;
  ruleName: string;
  ruleVersion: number;
  fingerprint: string;
  environment: string;
  groupKey: string;
  groupLabels: Record<string, string>;
  /** `CLEARED` 表示命中在进入 FIRING 前的连续观察期内自行消失。 */
  status: Exclude<LogRuleEvaluationStatus, 'OK' | 'RECOVERED'> | 'RECOVERED' | 'CLEARED' | 'MIGRATED';
  severity: LogRuleSeverity;
  openedAt: number;
  lastSeenAt: number;
  closedAt: number | null;
  ack: { actor: string; atMs: number; note: string } | null;
  silenceUntilMs: number | null;
  value: number | null;
  sampleCount: number;
  dataQuality: LogRuleDataQuality;
  lastEvalEndMs: number;
}

export interface LogIncidentTransition {
  type: 'PENDING' | 'FIRING' | 'RECOVERY_OBSERVATION' | 'RECOVERED' | 'PENDING_CLEARED' | 'VERSION_CHANGED';
  evalEndMs: number;
  atMs: number;
  value: number | null;
  note: string | null;
}

export interface LogIncidentPage {
  incidents: LogIncident[];
  nextBeforeOpenedAt: number | null;
  nextCursor: string | null;
}

export interface LogIncidentDetail {
  incident: LogIncident;
  hasFired: boolean;
  transitions: LogIncidentTransition[];
  ruleUrl: string;
}

export interface LogRuleBacktestSample {
  evalEndMs: number;
  groupLabels: Record<string, string>;
  value: number | null;
  sampleCount: number;
}

export interface LogRuleBacktest {
  ruleId: string;
  version: number;
  fromMs: number;
  toMs: number;
  windows: number;
  matchedWindows: number;
  estimatedIncidents: number;
  estimatedNotifications: number;
  samples: LogRuleBacktestSample[];
  warnings: string[];
}

export interface LogRuleChannel {
  id: string;
}

export interface LogRuleEngineStatus {
  /** false = 未配置规则状态目录，整块只读。 */
  enabled: boolean;
  channels: LogRuleChannel[];
  sources: Array<{ id: string; name: string }>;
  engine: {
    running: boolean;
    lastTickAt: number | null;
    lastError: string | null;
    pendingNotifications: number;
    failedNotifications: number;
  };
}

export interface LogRuleList {
  writable: boolean;
  rules: LogRuleSummary[];
}

/** 创建草稿只需提供规则规格。 */
export type LogRuleDraftRequest = LogRuleSpec;

/** 更新草稿时携带打开编辑器时读取的草稿哈希。 */
export interface LogRuleUpdateRequest {
  spec: LogRuleSpec;
  expectedDraftHash: string;
}

export interface LogRulePublishRequest {
  note?: string;
  expectedDraftHash: string;
}

export interface LogRuleBacktestRequest {
  fromMs: number;
  toMs: number;
  version?: number;
}

export interface LogRuleVersion {
  version: number;
  spec: LogRuleSpec;
  hash: string;
  publishedBy: string;
  publishedAt: number;
  note: string;
}

export interface LogIncidentQuery {
  status?: 'open' | 'closed' | 'all';
  ruleId?: string;
  severity?: LogRuleSeverity;
  beforeOpenedAt?: number;
  after?: string;
  fromMs?: number;
  toMs?: number;
  limit?: number;
}
