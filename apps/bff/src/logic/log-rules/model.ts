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
 * 外部日志规则的内容模型、窗口计算与事件状态机。
 *
 * 这里只做纯函数与校验：窗口按 UTC 对齐（`evalEnd` 落在 `every` 的整数倍
 * 再减去迟到量），状态机不触碰存储。评估器负责查 ES，存储层负责在一个
 * 事务里写入评估、事件、状态转换与通知 outbox。
 */

import { createHash } from 'node:crypto';
import { z } from 'zod';
import type {
  LogRuleDataQuality,
  LogRuleEvaluationStatus,
  LogRuleOperator,
  LogRuleRecovery,
  LogRuleSpec,
} from '@skywalking-horizon-ui/api-client';
import { LogQuerySyntaxError, parseLogQuery, toEsQuery } from '../../logs/query.js';

export const RULE_LIMITS = {
  nameChars: 120,
  descriptionChars: 500,
  environmentChars: 64,
  queryChars: 2000,
  groupFields: 3,
  fieldChars: 128,
  unitChars: 20,
  groupLabelChars: 256,
  groupsPerWindow: 2000,
  sizeMinutes: { min: 1, max: 1440 },
  everyMinutes: { min: 1, max: 60 },
  latenessMinutes: { min: 0, max: 60 },
  consecutive: { min: 1, max: 20 },
  minSample: { min: 0, max: 1_000_000 },
  repeatMinutes: { min: 1, max: 1440 },
  backtestDays: 7,
  backtestWindows: 288,
} as const;

const fieldName = z
  .string()
  .trim()
  .min(1)
  .max(RULE_LIMITS.fieldChars)
  .regex(/^[A-Za-z_][A-Za-z0-9_.-]*$/, '分组字段只能包含字母、数字和 . _ -，且不能以数字开头');

const operator = z.enum(['gt', 'gte', 'lt', 'lte']);
const integer = (min: number, max: number) => z.number().int().min(min).max(max);

const conditionSchema = z
  .object({
    metric: z.enum(['count', 'ratio', 'p95']),
    op: operator,
    value: z.number().finite(),
    consecutive: integer(RULE_LIMITS.consecutive.min, RULE_LIMITS.consecutive.max),
    minSample: integer(RULE_LIMITS.minSample.min, RULE_LIMITS.minSample.max),
    denominatorQuery: z.string().max(RULE_LIMITS.queryChars),
    aggregation: z.object({ field: fieldName,
      unit: z.string().trim().min(1).max(RULE_LIMITS.unitChars).regex(/^[^\p{C}]+$/u) }).strict().optional(),
  })
  .strict();

const recoverySchema = z
  .object({
    op: operator,
    value: z.number().finite(),
    consecutive: integer(RULE_LIMITS.consecutive.min, RULE_LIMITS.consecutive.max),
  })
  .strict();

export const ruleSpecSchema = z
  .object({
    name: z.string().trim().min(1).max(RULE_LIMITS.nameChars),
    description: z.string().max(RULE_LIMITS.descriptionChars),
    sourceId: z.string().uuid(),
    environment: z.string().trim().min(1).max(RULE_LIMITS.environmentChars),
    query: z.string().max(RULE_LIMITS.queryChars),
    window: z
      .object({
        sizeMinutes: integer(RULE_LIMITS.sizeMinutes.min, RULE_LIMITS.sizeMinutes.max),
        everyMinutes: integer(RULE_LIMITS.everyMinutes.min, RULE_LIMITS.everyMinutes.max),
        latenessMinutes: integer(RULE_LIMITS.latenessMinutes.min, RULE_LIMITS.latenessMinutes.max),
      })
      .strict(),
    groupBy: z.array(fieldName).max(RULE_LIMITS.groupFields),
    condition: conditionSchema,
    recovery: recoverySchema.nullable(),
    noData: z.enum(['unknown', 'alert']),
    severity: z.enum(['P1', 'P2', 'P3', 'P4']),
    notification: z
      .object({
        channelId: z.string().trim().min(1).max(64),
        repeatMinutes: integer(RULE_LIMITS.repeatMinutes.min, RULE_LIMITS.repeatMinutes.max),
      })
      .strict()
      .nullable(),
  })
  .strict()
  .superRefine((spec, ctx) => {
    if (spec.window.sizeMinutes < spec.window.everyMinutes) {
      ctx.addIssue({ code: 'custom', path: ['window', 'sizeMinutes'], message: '窗口长度不能小于评估间隔' });
    }
    if (spec.window.latenessMinutes > spec.window.sizeMinutes) {
      ctx.addIssue({ code: 'custom', path: ['window', 'latenessMinutes'], message: '迟到容忍不能超过窗口长度' });
    }
    if (new Set(spec.groupBy).size !== spec.groupBy.length) {
      ctx.addIssue({ code: 'custom', path: ['groupBy'], message: '分组字段不能重复' });
    }
    const { condition, recovery } = spec;
    if (condition.metric === 'ratio' && (condition.value > 1 || (recovery?.value ?? 0) > 1)) {
      ctx.addIssue({ code: 'custom', path: ['condition', 'value'], message: '比例阈值必须在 0 到 1 之间' });
    }
    if (condition.metric !== 'p95' && Math.min(condition.value, recovery?.value ?? 0) < 0) {
      ctx.addIssue({ code: 'custom', path: ['condition', 'value'], message: '数量和比例阈值不能为负数' });
    }
    const needsAggregation = condition.metric === 'p95';
    if (needsAggregation !== Boolean(condition.aggregation)) {
      ctx.addIssue({ code: 'custom', path: ['condition', 'aggregation'], message: '仅 P95 条件需要数值字段及单位' });
    }
  });

export class LogRuleValidationError extends Error {
  readonly details: Array<{ path: string; message: string }>;
  constructor(message: string, details: Array<{ path: string; message: string }> = []) {
    super(message);
    this.name = 'LogRuleValidationError';
    this.details = details;
  }
}

/** 校验规则内容，并顺带确认查询表达式能被 ES 编译器接受。 */
export function parseRuleSpec(input: unknown): LogRuleSpec {
  const parsed = ruleSpecSchema.safeParse(input);
  if (!parsed.success) {
    throw new LogRuleValidationError(
      '日志规则内容不合法',
      parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
    );
  }
  assertCompilable(parsed.data.query, 'query');
  assertCompilable(parsed.data.condition.denominatorQuery, 'condition.denominatorQuery');
  return parsed.data;
}

function assertCompilable(text: string, path: string): void {
  if (text.trim() === '') return;
  try {
    const node = parseLogQuery(text);
    if (node) toEsQuery(node, []);
  } catch (error) {
    if (error instanceof LogQuerySyntaxError) {
      throw new LogRuleValidationError('查询表达式不合法', [{ path, message: error.message }]);
    }
    throw error;
  }
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** 版本内容指纹：同内容不同格式的 JSON 得到同一个哈希。 */
export function specHash(spec: LogRuleSpec): string {
  return createHash('sha256').update(stableStringify(spec), 'utf8').digest('hex');
}

export function compareValue(value: number, op: LogRuleOperator, threshold: number): boolean {
  switch (op) {
    case 'gt':
      return value > threshold;
    case 'gte':
      return value >= threshold;
    case 'lt':
      return value < threshold;
    case 'lte':
      return value <= threshold;
    default: {
      const exhaustive: never = op;
      return exhaustive;
    }
  }
}

export function invertOperator(op: LogRuleOperator): LogRuleOperator {
  switch (op) {
    case 'gt':
      return 'lte';
    case 'gte':
      return 'lt';
    case 'lt':
      return 'gte';
    case 'lte':
      return 'gt';
    default: {
      const exhaustive: never = op;
      return exhaustive;
    }
  }
}

/** 未配置恢复条件时，命中条件不成立即视为一次恢复观察。 */
export function effectiveRecovery(spec: LogRuleSpec): LogRuleRecovery {
  return spec.recovery ?? {
    op: invertOperator(spec.condition.op),
    value: spec.condition.value,
    consecutive: 1,
  };
}

export function sizeMs(spec: LogRuleSpec): number {
  return spec.window.sizeMinutes * 60_000;
}

export function everyMs(spec: LogRuleSpec): number {
  return spec.window.everyMinutes * 60_000;
}

/** 最新一个已完成且越过迟到容忍的窗口结束时间（UTC 对齐）。 */
export function latestWindowEnd(nowMs: number, spec: LogRuleSpec): number {
  const every = everyMs(spec);
  const lateness = spec.window.latenessMinutes * 60_000;
  return Math.floor(nowMs / every) * every - lateness;
}

export function windowRange(spec: LogRuleSpec, evalEndMs: number): { startMs: number; endMs: number } {
  return { startMs: evalEndMs - sizeMs(spec), endMs: evalEndMs };
}

/** 分组键是 `[field, value]` 对的稳定 JSON；空分组是 `[]`。 */
export function groupKeyOf(groupBy: readonly string[], labels: Record<string, string>): string {
  return JSON.stringify(groupBy.map((field) => [field, Object.hasOwn(labels, field) ? labels[field] : null]));
}

/** 事件指纹只含规则、环境与分组；不含版本，版本迁移由发布流程显式处理。 */
export function incidentFingerprint(ruleId: string, environment: string, groupKey: string): string {
  return createHash('sha256').update(`${ruleId}\u0000${environment}\u0000${groupKey}`, 'utf8').digest('hex');
}

export interface GroupObservation {
  population: number;
  sampleCount: number;
  metricValue?: number | null;
  dataQuality: LogRuleDataQuality;
}

export interface ConditionOutcome {
  value: number | null;
  conditionMet: boolean | null;
  recoveryMet: boolean | null;
  note: string | null;
}

/**
 * 判定一个分组在一个窗口里是否命中，以及是否满足恢复条件。
 * `null` 表示数据不足或数据质量不够，调用方不得据此改变状态——尤其不能
 * 把 ES 故障或分片部分失败解释成恢复。
 */
export function evaluateCondition(spec: LogRuleSpec, obs: GroupObservation): ConditionOutcome {
  if (obs.dataQuality !== 'complete') {
    return { value: null, conditionMet: null, recoveryMet: null, note: '数据质量不足，保持原状态' };
  }
  if (obs.population === 0) {
    const alert = spec.noData === 'alert';
    return { value: null, conditionMet: alert ? true : null, recoveryMet: alert ? false : null, note: '窗口内没有数据' };
  }
  const { metric, minSample, op } = spec.condition;
  if (metric === 'ratio' && obs.population < minSample) {
    return { value: null, conditionMet: null, recoveryMet: null, note: '分母样本不足' };
  }
  const value = metric === 'p95' ? obs.metricValue ?? null : metric === 'ratio' ? obs.sampleCount / obs.population : obs.sampleCount;
  if (value === null || (metric === 'p95' && obs.sampleCount < minSample)) {
    return { value: null, conditionMet: null, recoveryMet: null, note: '数值样本不足，无法判断 P95' };
  }
  const recovery = effectiveRecovery(spec);
  return {
    value,
    conditionMet: compareValue(value, op, spec.condition.value),
    recoveryMet: compareValue(value, recovery.op, recovery.value),
    note: null,
  };
}

export type OpenIncidentStatus = Exclude<LogRuleEvaluationStatus, 'RECOVERED'>;
export type TransitionType =
  | 'PENDING'
  | 'FIRING'
  | 'RECOVERY_OBSERVATION'
  | 'RECOVERED'
  | 'PENDING_CLEARED'
  | 'VERSION_CHANGED';

export interface StateBefore {
  status: OpenIncidentStatus;
  pendingHits: number;
  recoveryHits: number;
}

export interface StateDecision {
  /** `RECOVERED` 表示关闭事件；其余是事件的开放状态。 */
  status: OpenIncidentStatus | 'RECOVERED';
  pendingHits: number;
  recoveryHits: number;
  transition: TransitionType | null;
  /** 需要发送的通知类型；`null` 表示只更新事件。 */
  notify: 'firing' | 'recovery' | null;
  note: string | null;
}

const IDLE: StateBefore = { status: 'OK', pendingHits: 0, recoveryHits: 0 };

/**
 * 事件状态机：OK → PENDING → FIRING → RECOVERY_OBSERVATION → RECOVERED。
 * 数据质量不足（`conditionMet === null`）时原样返回，不产生转换。
 */
export function advanceState(
  spec: LogRuleSpec,
  before: StateBefore,
  conditionMet: boolean | null,
  recoveryMet: boolean | null,
): StateDecision {
  const unchanged = (note: string | null): StateDecision => ({
    status: before.status,
    pendingHits: before.pendingHits,
    recoveryHits: before.recoveryHits,
    transition: null,
    notify: null,
    note,
  });
  if (conditionMet === null) return { ...unchanged('数据不足，保持原状态'), pendingHits: 0, recoveryHits: 0 };
  const recovery = effectiveRecovery(spec);
  if (conditionMet) return firing(spec, before);
  switch (before.status) {
    case 'OK':
      return unchanged(null);
    case 'PENDING':
      return { status: 'OK', pendingHits: 0, recoveryHits: 0, transition: 'PENDING_CLEARED', notify: null, note: null };
    case 'FIRING':
      return recovering(before, recoveryMet === true, recovery.consecutive);
    case 'RECOVERY_OBSERVATION':
      return recovering(before, recoveryMet === true, recovery.consecutive);
    default: {
      const exhaustive: never = before.status;
      return unchanged(exhaustive);
    }
  }
}

function firing(spec: LogRuleSpec, before: StateBefore): StateDecision {
  if (before.status === 'FIRING') {
    return { status: 'FIRING', pendingHits: before.pendingHits, recoveryHits: 0, transition: null, notify: null, note: null };
  }
  if (before.status === 'RECOVERY_OBSERVATION') {
    return { status: 'FIRING', pendingHits: before.pendingHits, recoveryHits: 0, transition: 'FIRING', notify: null, note: '恢复观察期间再次命中' };
  }
  const hits = before.pendingHits + 1;
  if (hits >= spec.condition.consecutive) {
    return { status: 'FIRING', pendingHits: hits, recoveryHits: 0, transition: 'FIRING', notify: 'firing', note: null };
  }
  return { status: 'PENDING', pendingHits: hits, recoveryHits: 0, transition: before.status === 'OK' ? 'PENDING' : null, notify: null, note: null };
}

function recovering(before: StateBefore, recoveryMet: boolean, required: number): StateDecision {
  if (!recoveryMet) {
    return before.status === 'RECOVERY_OBSERVATION'
      ? { status: 'FIRING', pendingHits: before.pendingHits, recoveryHits: 0, transition: 'FIRING', notify: null, note: '恢复条件不再满足' }
      : { status: 'FIRING', pendingHits: before.pendingHits, recoveryHits: 0, transition: null, notify: null, note: null };
  }
  const hits = before.recoveryHits + 1;
  if (hits >= required) {
    return { status: 'RECOVERED', pendingHits: 0, recoveryHits: 0, transition: 'RECOVERED', notify: 'recovery', note: null };
  }
  return { status: 'RECOVERY_OBSERVATION', pendingHits: before.pendingHits, recoveryHits: hits, transition: before.status === 'FIRING' ? 'RECOVERY_OBSERVATION' : null, notify: null, note: null };
}

export function idleState(): StateBefore {
  return { ...IDLE };
}

