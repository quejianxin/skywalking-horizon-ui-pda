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

import type { EsLogPatternsResponse, EsLogQueryContext } from '@skywalking-horizon-ui/api-client';
import { EsHttpError } from '../../client/elasticsearch.js';
import type { LogSourceRecord } from '../../logs/types.js';
import { runLogSearch, type LogSearchDeps } from './search.js';

const MAX_SAMPLE = 200;
const MAX_PATTERNS = 20;
const MAX_MESSAGE_PREFIX = 2048;
const MAX_TEMPLATE = 256;
const STACK_FRAME = /^\s*at\s+([\w.$]+)\(/m;
const DYNAMIC_TOKENS = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\b0x[0-9a-f]+\b|\b[0-9a-f]{16,}\b|\d+(?:\.\d+)?/gi;

function patternOf(message: string): string {
  const prefix = message.trim().slice(0, MAX_MESSAGE_PREFIX);
  const line = (prefix.split(/\r?\n/, 1)[0] ?? '').replace(DYNAMIC_TOKENS, '<n>').replace(/\s+/g, ' ');
  const frame = STACK_FRAME.exec(prefix)?.[1]?.replace(DYNAMIC_TOKENS, '<n>');
  return frame ? `${line.slice(0, MAX_TEMPLATE)} · ${frame.slice(0, MAX_TEMPLATE)}` : line.slice(0, MAX_TEMPLATE);
}

export async function runLogPatterns(
  record: LogSourceRecord, query: EsLogQueryContext, deps: LogSearchDeps,
): Promise<EsLogPatternsResponse> {
  const response = await runLogSearch(record, { ...query, page: 1, pageSize: MAX_SAMPLE, sort: 'desc' }, deps);
  if (!response.reachable) throw new EsHttpError(0, response.error ?? 'Elasticsearch 不可达');
  const counts = new Map<string, number>();
  for (const { message } of response.logs) {
    const template = patternOf(message);
    if (template) counts.set(template, (counts.get(template) ?? 0) + 1);
  }
  const patterns = [...counts].map(([template, count]) => ({ template, count }))
    .sort((a, b) => b.count - a.count || a.template.localeCompare(b.template)).slice(0, MAX_PATTERNS);
  return {
    patterns,
    sampledRows: response.logs.length,
    unclassifiedRows: response.logs.length - patterns.reduce((sum, pattern) => sum + pattern.count, 0),
    isSampled: response.truncated || response.total > response.logs.length,
  };
}
