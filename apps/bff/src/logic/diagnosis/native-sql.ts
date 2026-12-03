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

import { DB_TYPE_TAG, isSqlDriver, SQL_TAG, type Fingerprint, type ObservedSpan } from './native-evidence.js';

const SAMPLE_LIMIT = 3;
const SQL_VERB = /^\s*(select|insert|update|delete|merge|replace|with)(?=[\s(]|$)/i;
const SQL_WITHHELD = 'SQL (withheld)';

export interface SqlAggregate {
  template: string;
  count: number;
  totalMs: number;
  minMs: number;
  maxMs: number;
  samples: { statement: string; durationMs: number; serviceCode: string }[];
}

interface SqlGroup {
  aggregate: SqlAggregate;
  refs: string[];
}

export function observedSql(observation: ObservedSpan): string | undefined {
  const sql = observation.tags.get(SQL_TAG);
  if (sql === undefined) return undefined;
  const type = observation.tags.get(DB_TYPE_TAG)?.trim().toLowerCase();
  return isSqlDriver(observation) || type === 'sql' || (type === undefined && SQL_VERB.test(sql)) ? sql : undefined;
}

export function groupSql(spans: readonly ObservedSpan[], fingerprint: Fingerprint): SqlGroup[] {
  const groups = new Map<string, SqlGroup>();
  for (const observation of spans) {
    const sql = observedSql(observation);
    if (sql === undefined) continue;
    // 仅使用精确相同的语句聚合；脱敏后的分类不会把不相关的 SQL 混成重复执行。
    const group = groups.get(sql);
    groups.set(sql, recordSql(observation, sql, fingerprint, group));
  }
  return [...groups.values()].sort((a, b) => b.aggregate.count - a.aggregate.count
    || b.aggregate.totalMs - a.aggregate.totalMs);
}

function recordSql({ durationMs, service, ref }: ObservedSpan, sql: string, fingerprint: Fingerprint, group?: SqlGroup): SqlGroup {
  const previous = group?.aggregate;
  const classification = previous?.samples[0]?.statement ?? (SQL_VERB.exec(sql)?.[1]?.toUpperCase() ?? SQL_WITHHELD);
  const template = previous?.template ?? `${classification} [${fingerprint('sql', sql)}]`;
  const samples = previous?.samples ?? [];
  const refs = group?.refs ?? [];
  return {
    aggregate: {
      template,
      count: (previous?.count ?? 0) + 1,
      totalMs: (previous?.totalMs ?? 0) + durationMs,
      minMs: Math.min(previous?.minMs ?? durationMs, durationMs),
      maxMs: Math.max(previous?.maxMs ?? 0, durationMs),
      samples: samples.length < SAMPLE_LIMIT ? [...samples, { statement: classification, durationMs, serviceCode: service }]
        : samples,
    },
    refs: refs.length < SAMPLE_LIMIT ? [...refs, ref] : refs,
  };
}
