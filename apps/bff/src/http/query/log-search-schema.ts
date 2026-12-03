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

import { z } from 'zod';
import { MAX_WINDOW_MS } from '../../logic/log-search/search.js';
import { ES_LOG_FIELD_PATTERN } from '../../logic/log-search/query-context.js';
import { LIMITS } from '../../logs/query.js';
import { MAX_LOG_CURSOR_LENGTH } from '../../logic/log-search/pagination.js';
import { MAX_LOG_PAGE_SIZE } from '../../logs/types.js';

const field = z.string().regex(ES_LOG_FIELD_PATTERN);
const sourceId = z.string().uuid();
const timestamp = z.number().int().min(0).max(8_640_000_000_000_000 - MAX_WINDOW_MS);
const windowMinutes = z.number().int().min(1).max(MAX_WINDOW_MS / 60_000);
const pageSize = z.number().int().min(1).max(MAX_LOG_PAGE_SIZE);
const mode = z.enum(['sls', 'text']);
const sort = z.enum(['asc', 'desc']);
const query = z.string().max(LIMITS.queryChars);
const filterValue = z.union([z.string().min(1).max(512), z.number().finite(), z.boolean()]);
const filters = z.array(z.union([
  z.object({ field, op: z.enum(['eq', 'neq']), value: filterValue }).strict(),
  z.object({ field, op: z.literal('exists') }).strict(),
])).max(10);

export const queryContextSchema = z.object({
  sourceId, mode: mode.optional(), query: query.optional(), filters: filters.optional(),
  startMs: timestamp.optional(), endMs: timestamp.optional(), windowMinutes: windowMinutes.optional(),
}).strict();

export const searchBody = queryContextSchema.extend({
  page: z.number().int().min(1).optional(),
  pageSize: pageSize.optional(),
  sort: sort.optional(),
  cursor: z.string().min(1).max(MAX_LOG_CURSOR_LENGTH).optional(),
});
export const fieldsQuery = z.object({ sourceId }).strict();
export const aggregateBody = queryContextSchema.extend({ groupBy: field.optional() });
export const contextBody = z.object({
  sourceId, field: field.optional(), timestamp,
  index: z.string().regex(/^[A-Za-z0-9_.-]{1,255}$/),
  id: z.string().min(1).max(512).regex(/^[^\p{Cc}\p{Cs}]+$/u),
}).strict();

const absolute = z.object({ kind: z.literal('absolute'), startMs: timestamp, endMs: timestamp }).strict().refine(
  ({ startMs, endMs }) => endMs > startMs && endMs - startMs <= MAX_WINDOW_MS, '保存查询的绝对时间范围必须大于 0 且不超过 7 天',
);

export const savedViewBody = z.object({
  name: z.string().trim().min(1).max(100).regex(/^[^\p{Cc}\p{Cs}]+$/u),
  query: z.object({
    sourceId, mode, query, sort, pageSize, filters: filters.optional(),
    time: z.union([absolute, z.object({ kind: z.literal('relative'), minutes: windowMinutes }).strict()]),
  }).strict(),
}).strict();
export const savedViewParams = z.object({ id: z.string().uuid() }).strict();
