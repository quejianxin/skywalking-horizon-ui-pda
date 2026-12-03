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
  LogIncident, LogIncidentTransition, LogRuleDataQuality, LogRuleEvaluationStatus,
  LogRuleMetric, LogRuleOperator, LogRuleSeverity,
} from '@skywalking-horizon-ui/api-client';
import { timestampLabel } from '@/utils/formatters';

export const RULE_READ = 'log-rule:read';
export const RULE_WRITE = 'log-rule:write';
export const RULE_PUBLISH = 'log-rule:publish';
export const INCIDENT_READ = 'incident:read';
export const INCIDENT_ACK = 'incident:ack';
export const EXTERNAL_LOGS_READ = 'external-logs:read';
export const SEVERITIES: readonly LogRuleSeverity[] = ['P1', 'P2', 'P3', 'P4'];
export const METRIC_LABELS: Record<LogRuleMetric, string> = { count: 'Log count', ratio: 'Log ratio', p95: '95th percentile (P95)' };
export const OPERATORS: Record<LogRuleOperator, string> = { gt: '>', gte: '≥', lt: '<', lte: '≤' };
export const STATUS_LABELS: Record<LogIncident['status'] | LogRuleEvaluationStatus | LogIncidentTransition['type'], string> = {
  OK: 'OK',
  PENDING: 'Pending',
  FIRING: 'Firing',
  RECOVERY_OBSERVATION: 'Recovery observation',
  RECOVERED: 'Recovered',
  CLEARED: 'Cleared before firing',
  MIGRATED: 'Closed by rule version change',
  PENDING_CLEARED: 'Cleared before firing',
  VERSION_CHANGED: 'Rule version changed',
};
export const QUALITY_LABELS: Record<LogRuleDataQuality, string> = {
  complete: 'Complete', partial: 'Partial', unknown: 'Unknown',
};
export const MINUTE_MS = 60_000;
export const WEEK_MS = 7 * 24 * 60 * MINUTE_MS;
export const MAX_NOTE_LENGTH = 500;
export const timestamp = (value: number | null) => value === null ? '—' : timestampLabel(value);
export const groupLabel = (labels: Record<string, string>) =>
  Object.entries(labels).map(([field, value]) => `${field}=${value}`).join(', ');
