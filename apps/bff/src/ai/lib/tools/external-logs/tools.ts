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

import { tool, type StructuredToolInterface } from '@langchain/core/tools';
import { z } from 'zod';
import { MAX_LOG_SOURCES, LogSourceConfigurationError, LogSourceNotFoundError } from '../../../../logs/sources.js';
import type { ToolContext } from '../../tool-context.js';
import { aggregateEvidence, compareEvidence, searchEvidence } from './evidence.js';
import { createExternalLogRunner, EXTERNAL_LOG_LIMITS, resolveSource, type ExternalLogSourceReader } from './runtime.js';

const TOOL_NAMES = {
  discover: 'discover_es_sources',
  search: 'search_external_logs',
  aggregate: 'aggregate_external_logs',
  compare: 'compare_log_windows',
} as const;

export function isExternalLogTool(name: string): boolean {
  return Object.values(TOOL_NAMES).some((toolName) => toolName === name);
}

const sourceIdSchema = z.string().uuid();
const epochMs = z.number().int().positive().safe();
const READ_SCHEMA = z.object({
  sourceId: sourceIdSchema.describe('Exact ID returned by discover_es_sources.'),
  sourceRevision: z.number().int().min(-1).safe().describe('Exact sourceRevision from discovery; do not guess it.'),
  startMs: epochMs.describe('Inclusive start in UTC epoch milliseconds.'),
  endMs: epochMs.describe('Exclusive end in UTC epoch milliseconds, at most 24 hours after startMs.'),
  text: z.string().trim().min(1).max(EXTERNAL_LOG_LIMITS.queryChars).regex(/^[^\p{C}]+$/u).optional()
    .describe('Optional plain full-text query against configured message fields. No field predicates, regex, or ES DSL.'),
}).strict();

const COMPARE_SCHEMA = READ_SCHEMA.extend({
  baselineStartMs: epochMs.describe('Inclusive start of an equally long, earlier baseline window.'),
  baselineEndMs: epochMs.describe('Exclusive baseline end, at or before startMs.'),
});

function discoverSources(store: ExternalLogSourceReader) {
  const sources = store.list().slice(0, MAX_LOG_SOURCES).flatMap(({ id }) => {
    if (!sourceIdSchema.safeParse(id).success) return [];
    const binding = { sourceId: id, sourceRevision: store.revisionOf(id) };
    try {
      const record = resolveSource(store, binding);
      return [{ ...binding, supportsText: record.messageFields.length > 0, maxRows: Math.min(record.maxRows, EXTERNAL_LOG_LIMITS.rows) }];
    } catch (error) {
      if (error instanceof LogSourceNotFoundError || error instanceof LogSourceConfigurationError) return [];
      throw error;
    }
  });
  return { status: 'ok' as const, sources, maxWindowMs: EXTERNAL_LOG_LIMITS.windowMs };
}

export function externalLogTools(ctx: ToolContext): StructuredToolInterface[] {
  const run = createExternalLogRunner(ctx.externalLogs);
  return [
    tool(() => run(TOOL_NAMES.discover, ({ store }) => discoverSources(store)), {
      name: TOOL_NAMES.discover,
      description: 'Discover IDs and revisions of administrator-configured Elasticsearch log sources, without credentials or mappings. Requires global logs:read and explicit external-logs:read. Use only a source the operator selected; do not guess or query across sources.',
      schema: z.object({}).strict(),
    }),
    tool((input) => run(TOOL_NAMES.search, ({ store, signal, queryId }) =>
      searchEvidence(resolveSource(store, input), input, { signal, queryId, fetch: ctx.fetch }), input), {
      name: TOOL_NAMES.search,
      description: 'Read one bounded recent slice in a selected Elasticsearch source and explicit time window (up to 24 hours). Returns timestamps, canonical severities and local signal categories, not raw logs. Partial evidence or a signal is not a root-cause finding.',
      schema: READ_SCHEMA,
    }),
    tool((input) => run(TOOL_NAMES.aggregate, ({ store, signal, queryId }) =>
      aggregateEvidence(resolveSource(store, input), input, { signal, queryId, fetch: ctx.fetch }), input), {
      name: TOOL_NAMES.aggregate,
      description: 'Count matching Elasticsearch logs in a bounded time histogram for one selected source. No arbitrary grouping fields or raw labels. Empty buckets mean no matches only when status is ok; unavailable, unknown and cancelled are not zero.',
      schema: READ_SCHEMA,
    }),
    tool((input) => run(TOOL_NAMES.compare, ({ store, signal, queryId }) =>
      compareEvidence(resolveSource(store, input), input, { signal, queryId, fetch: ctx.fetch }), input), {
      name: TOOL_NAMES.compare,
      description: 'Compare exact matching document counts for two earlier/current non-overlapping equal-duration windows in one selected Elasticsearch source. Uses the same optional plain text on both windows and returns count evidence, not raw logs or a root cause.',
      schema: COMPARE_SCHEMA,
    }),
  ];
}

