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

import { INVESTIGATION_PLAYBOOK_IDS, type InvestigationAssessment, type InvestigationPlaybookId } from '@skywalking-horizon-ui/api-client';
import { z } from 'zod';
import type { MappedRow } from './investigation-evidence.js';

const playbookIdSchema = z.enum(INVESTIGATION_PLAYBOOK_IDS);
export const investigationPlaybookSchema = z.union([playbookIdSchema,
  z.array(playbookIdSchema).min(1).max(INVESTIGATION_PLAYBOOK_IDS.length)
    .refine((ids) => new Set(ids).size === ids.length),
]);

export const PLAYBOOK_VERSION = 1;
const MAX_CITATIONS = 12;

export const INVESTIGATION_PLAYBOOKS = {
  'cosmic-login': {
    title: '苍穹登录与 Session', whenToUse: '登录失败、Session 创建即过期或网关认证异常。',
    body: '从故障窗口的登录日志与 Trace 入手；核对同一次 Session 的参数、有效超时及创建和过期时刻，再对照 Redis 和网关。缺任一项即保留未知；不要仅凭 Redis 报错确认根因。用相同登录路径复测。',
  },
  'cosmic-mq': {
    title: '苍穹 MQ', whenToUse: '帧解析错误、消费者注册失败或疑似堆积。',
    body: '核对同一队列、连接、实例和窗口中的帧错误、重连、消费者注册及实际消费状态；只把同时观测到的积压和零消费者作为支持证据，不把报错本身当作 broker 堆积。',
  },
  'cosmic-schedule': {
    title: '苍穹调度', whenToUse: '任务漏跑、延迟、重复执行或异常结束。',
    body: '按调度命名空间和执行 ID 检查计划时间、派发、开始、结束与重试；对照同一调度器的正常窗口，区分排队、时钟问题和执行失败。只有任务名不能证明是同一轮执行。',
  },
  'cosmic-botp': {
    title: '苍穹 BOTP', whenToUse: '单据转换失败、耗时或生成结果不一致。',
    body: '对照同账号、同实体下的源和目标单据以及转换规则版本；核验失败阶段和 Trace，重试记录不等于重复生成，业务关联不等于同步调用。',
  },
  'cosmic-orm': {
    title: '苍穹 ORM', whenToUse: 'ORM 读写慢、疑似 N+1 查询或锁等待。',
    body: '在同一业务操作的 Trace 中对照 SQL 指纹、次数、耗时和事务边界；用数据库等待指标反证，仅重复 SQL 或异常日志不能证明锁等待。不要读取或发送 SQL 参数。',
  },
  'cosmic-performance': {
    title: '苍穹性能', whenToUse: '业务操作整体变慢、资源饱和或延迟尖峰。',
    body: '按服务和端点对照相同口径窗口的吞吐与延迟；用 Trace 区分本地与下游耗时，不累加重叠 Span；没有采样证据就不推断具体热点方法。',
  },
  'cosmic-integration': {
    title: '苍穹集成', whenToUse: '外部接口失败、重试或异步状态没有推进。',
    body: '在同一命名空间内对照接收、发送、重试和回执的请求或消息标识；用网关或对端记录区分本地超时与远端拒绝，无回执不等于对端未处理。',
  },
} as const satisfies Record<InvestigationPlaybookId, { title: string; whenToUse: string; body: string }>;

type Observation = 'support' | 'contradict' | null;

export function loginObservation(field: (name: string) => unknown): Observation {
  const configured = numberField(field('svc_session_timeout'));
  const effective = numberField(field('session.effective_timeout'));
  const created = numberField(field('session.created_at'));
  const expires = numberField(field('session.expires_at'));
  if (configured === null || effective === null || created === null || expires === null) return null;
  if (created <= 0 || expires < created || configured < 0 || effective < 0) return null;
  if (configured === 0 && effective === 0 && expires === created) return 'support';
  return effective > 0 && expires > created ? 'contradict' : null;
}

export function mqObservation(field: (name: string) => unknown): Observation {
  const destination = field('messaging.destination.name');
  if (typeof destination !== 'string' || !destination.trim()) return null;
  const lag = numberField(field('messaging.consumer.lag'));
  const consumers = numberField(field('messaging.consumer.count'));
  if (lag === null || consumers === null || lag < 0 || consumers < 0) return null;
  if (lag > 0 && consumers === 0) return 'support';
  return lag === 0 && consumers > 0 ? 'contradict' : null;
}

function numberField(value: unknown): number | null {
  const parsed = typeof value === 'string' && /^\d{1,16}$/.test(value) ? Number(value) : value;
  return typeof parsed === 'number' && Number.isSafeInteger(parsed) ? parsed : null;
}

export function assessInvestigation(
  playbookId: InvestigationPlaybookId, evidence: readonly MappedRow[],
): InvestigationAssessment {
  const supportEvidenceIds = evidence.filter(({ observations }) => observations[playbookId] === 'support')
    .slice(0, MAX_CITATIONS).map(({ log }) => log.key);
  const contradictEvidenceIds = evidence.filter(({ observations }) => observations[playbookId] === 'contradict')
    .slice(0, MAX_CITATIONS).map(({ log }) => log.key);
  const status = supportEvidenceIds.length && !contradictEvidenceIds.length ? 'supported'
    : contradictEvidenceIds.length && !supportEvidenceIds.length ? 'contradicted' : 'inconclusive';
  return {
    playbookId, version: PLAYBOOK_VERSION, status, supportEvidenceIds, contradictEvidenceIds,
    nextCheck: INVESTIGATION_PLAYBOOKS[playbookId].body,
  };
}
