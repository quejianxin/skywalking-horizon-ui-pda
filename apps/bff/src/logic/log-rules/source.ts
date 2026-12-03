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

import { createHash } from 'node:crypto';
import type { LogRuleSpec } from '@skywalking-horizon-ui/api-client';
import { esFieldCaps, type EsRequestOptions } from '../../client/elasticsearch.js';
import { LogSourceConfigurationError, LogSourceNotFoundError, type LogSourceStore } from '../../logs/sources.js';
import type { LogSourceRecord } from '../../logs/types.js';
import { runtimeOf } from '../log-search/search.js';
import { LogRuleValidationError } from './model.js';

export interface RuleSource {
  record: LogSourceRecord;
  ref: string;
}

export function ruleSource(sources: LogSourceStore, id: string): RuleSource {
  try {
    const record = sources.runtime(id);
    const ref = createHash('sha256').update(JSON.stringify([
      sources.revisionOf(id), record.id, record.url, record.index, record.timeField, record.auth,
      record.username, record.tlsVerify, record.messageFields,
    ])).digest('hex');
    return { record, ref };
  } catch (error) {
    if (error instanceof LogSourceNotFoundError || error instanceof LogSourceConfigurationError) {
      throw new LogRuleValidationError('数据源不可用，请检查日志数据源配置');
    }
    throw error;
  }
}

const GROUP_TYPES = new Set(['keyword', 'constant_keyword', 'boolean', 'integer', 'long', 'short', 'byte', 'ip']);
const NUMERIC_TYPES = new Set(['integer', 'long', 'short', 'byte', 'half_float', 'float', 'double', 'scaled_float']);
function compatible(field: unknown, types: ReadonlySet<string>, capability: string): boolean {
  if (!field || typeof field !== 'object') return false;
  const entries = Object.entries(field);
  return entries.length === 1 && entries.every(([type, value]: [string, unknown]) => {
    if (!types.has(type) || !value || typeof value !== 'object') return false;
    const meta = value as Record<string, unknown>;
    return meta[capability] === true && meta[`non_${capability}_indices`] === undefined;
  });
}

export async function validateRuleSource(source: RuleSource, spec: LogRuleSpec, opts: EsRequestOptions = {}): Promise<void> {
  const { record } = source;
  const aggregateField = spec.condition.aggregation?.field;
  const names = [...new Set([record.timeField, ...spec.groupBy, ...(aggregateField ? [aggregateField] : [])])];
  const response = await esFieldCaps(runtimeOf(record), names, opts);
  if (!response || typeof response !== 'object' || !('fields' in response)
    || !response.fields || typeof response.fields !== 'object') {
    throw new LogRuleValidationError('数据源没有返回有效的字段能力');
  }
  const fields = response.fields as Record<string, unknown>;
  if (!compatible(fields?.[record.timeField], new Set(['date', 'date_nanos']), 'searchable')) {
    throw new LogRuleValidationError('数据源时间字段必须是可查询且类型一致的日期字段');
  }
  const incompatible = spec.groupBy.filter((field) => !compatible(fields?.[field], GROUP_TYPES, 'aggregatable'));
  if (incompatible.length > 0) {
    throw new LogRuleValidationError('规则分组字段必须可聚合且跨索引类型一致',
      incompatible.map((field) => ({ path: 'groupBy', message: field })));
  }
  if (aggregateField && !compatible(fields[aggregateField], NUMERIC_TYPES, 'aggregatable')) {
    throw new LogRuleValidationError('P95 字段必须是可聚合且跨索引类型一致的数值字段', [
      { path: 'condition.aggregation.field', message: aggregateField },
    ]);
  }
}
