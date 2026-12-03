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

import type { LogRuleMetric, LogRuleSpec, LogRuleWindow } from '@skywalking-horizon-ui/api-client';

export const MAX_NAME_LENGTH = 120;
export const MAX_DESCRIPTION_LENGTH = 500;
export const MAX_ENVIRONMENT_LENGTH = 64;
export const MAX_QUERY_LENGTH = 2000;
export const MAX_GROUP_FIELDS = 3;
export const MAX_CONSECUTIVE = 20;
export const MAX_REPEAT_MINUTES = 1440;
export const MAX_MIN_SAMPLE = 1_000_000;
export const MAX_AGGREGATE_FIELD = 128;
export const MAX_AGGREGATE_UNIT = 20;
export const SOURCE_ID_PATTERN = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export const WINDOW_FIELDS = {
  sizeMinutes: { label: 'Window size (min)', min: 1, max: 1440 },
  everyMinutes: { label: 'Evaluation interval (min)', min: 1, max: 60 },
  latenessMinutes: { label: 'Late arrival allowance (min)', min: 0, max: 60 },
} as const satisfies Record<keyof LogRuleWindow, { label: string; min: number; max: number }>;

export function newDraft(sourceId = '', query = ''): LogRuleSpec {
  return {
    name: '', description: '', sourceId, environment: '', query,
    window: { sizeMinutes: 5, everyMinutes: 1, latenessMinutes: 1 },
    groupBy: [],
    condition: { metric: 'count', op: 'gt', value: 0, consecutive: 1, minSample: 1, denominatorQuery: '' },
    recovery: null, noData: 'unknown', severity: 'P3', notification: null,
  };
}

const GROUP_FIELD = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/;

function isBoundedInteger(value: number, min: number, max: number): boolean {
  return Number.isInteger(value) && value >= min && value <= max;
}

function isValidThreshold(value: number, metric: LogRuleMetric): boolean {
  return Number.isFinite(value) && (metric === 'p95' || value >= 0) && (metric !== 'ratio' || value <= 1);
}

function validWindows(window: LogRuleWindow): boolean {
  return isBoundedInteger(window.sizeMinutes, WINDOW_FIELDS.sizeMinutes.min, WINDOW_FIELDS.sizeMinutes.max)
    && isBoundedInteger(window.everyMinutes, WINDOW_FIELDS.everyMinutes.min, WINDOW_FIELDS.everyMinutes.max)
    && isBoundedInteger(window.latenessMinutes, WINDOW_FIELDS.latenessMinutes.min, WINDOW_FIELDS.latenessMinutes.max)
    && window.sizeMinutes >= window.everyMinutes && window.latenessMinutes <= window.sizeMinutes;
}

function validConditions(spec: LogRuleSpec): boolean {
  const { condition, recovery } = spec;
  const { metric, minSample } = condition;
  if (!isValidThreshold(condition.value, metric) || !isBoundedInteger(condition.consecutive, 1, MAX_CONSECUTIVE)) return false;
  if (metric !== 'count' && !isBoundedInteger(minSample, 0, MAX_MIN_SAMPLE)) return false;
  return recovery === null || (isValidThreshold(recovery.value, metric) && isBoundedInteger(recovery.consecutive, 1, MAX_CONSECUTIVE));
}

export function validateDraft(spec: LogRuleSpec): string | null {
  if (!spec.name.trim() || !spec.environment.trim() || !SOURCE_ID_PATTERN.test(spec.sourceId)) {
    return 'Enter a rule name and environment, and select a log source.';
  }
  if (!validWindows(spec.window)) {
    return 'The window must be at least as long as the evaluation interval and the late arrival allowance.';
  }
  const { aggregation, metric } = spec.condition;
  if (metric === 'p95' && (!aggregation || !GROUP_FIELD.test(aggregation.field.trim()) || !aggregation.unit.trim()
      || aggregation.unit.trim().length > MAX_AGGREGATE_UNIT || /\p{C}/u.test(aggregation.unit))) {
    return 'Enter a numeric field and its unit for P95.';
  }
  if (!validConditions(spec)) return 'Check the trigger and recovery thresholds and sample counts.';
  if (spec.groupBy.length > MAX_GROUP_FIELDS || spec.groupBy.some((field) => !GROUP_FIELD.test(field))
      || new Set(spec.groupBy).size !== spec.groupBy.length) {
    return 'Enter up to three unique group fields using letters, numbers, dots, underscores, or hyphens. Start each field with a letter or underscore.';
  }
  if (spec.notification && (!spec.notification.channelId || !isBoundedInteger(spec.notification.repeatMinutes, 1, MAX_REPEAT_MINUTES))) {
    return 'Select an available channel and enter a valid repeat interval.';
  }
  return null;
}

export function draftRequest(spec: LogRuleSpec): LogRuleSpec {
  const { aggregation, ...condition } = spec.condition;
  const selected = condition.metric === 'p95' && aggregation
    ? { ...condition, aggregation: { field: aggregation.field.trim(), unit: aggregation.unit.trim() } } : condition;
  return { ...spec, condition: selected, name: spec.name.trim(), environment: spec.environment.trim() };
}
