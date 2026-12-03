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

import type { EsLogField, EsLogFieldsResponse } from '@skywalking-horizon-ui/api-client';
import { EsHttpError, esFieldCaps } from '../../client/elasticsearch.js';
import type { LogSourceRecord } from '../../logs/types.js';
import { ES_LOG_FIELD_PATTERN } from './query-context.js';
import { runtimeOf, type LogSearchDeps } from './search.js';

const MAX_DISPLAY_FIELDS = 200;
const TERM_TYPES = new Set([
  'keyword', 'constant_keyword', 'boolean', 'ip', 'byte', 'short', 'integer', 'long', 'unsigned_long',
  'half_float', 'float', 'double', 'scaled_float',
]);

export function objectOf(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function parseField(name: string, raw: unknown): EsLogField {
  const mappings = Object.entries(objectOf(raw) ?? {});
  const flags = mappings.map(([, value]) => objectOf(value));
  if (!flags.length || flags.some((flag) => typeof flag?.searchable !== 'boolean' || typeof flag?.aggregatable !== 'boolean')) {
    throw new EsHttpError(200, 'Elasticsearch 返回了无效的字段能力');
  }
  const types = mappings.map(([type]) => type).sort();
  const search = flags.every((flag) => flag?.searchable === true);
  const aggregate = flags.every((flag) => flag?.aggregatable === true);
  return { name, types, searchable: search, aggregatable: aggregate && types.length === 1 && TERM_TYPES.has(types[0]!) };
}

export async function readFieldCaps(
  record: LogSourceRecord, deps: LogSearchDeps, fields: readonly string[] = ['*'],
): Promise<EsLogField[]> {
  const raw = await esFieldCaps(runtimeOf(record), fields, deps);
  const body = objectOf(raw);
  const capabilities = objectOf(body?.fields);
  if (!capabilities || (Array.isArray(body?.failures) && body.failures.length > 0)) {
    throw new EsHttpError(200, 'Elasticsearch 未返回完整的字段能力');
  }
  return Object.entries(capabilities)
    .filter(([name]) => !name.startsWith('_') && ES_LOG_FIELD_PATTERN.test(name))
    .map(([name, field]) => parseField(name, field));
}

export async function runLogFields(record: LogSourceRecord, deps: LogSearchDeps): Promise<EsLogFieldsResponse> {
  const fields = await readFieldCaps(record, deps);
  const ranked = fields.toSorted((a, b) => Number(b.aggregatable) - Number(a.aggregatable) || a.name.localeCompare(b.name));
  return { fields: ranked.slice(0, MAX_DISPLAY_FIELDS), truncated: ranked.length > MAX_DISPLAY_FIELDS };
}
