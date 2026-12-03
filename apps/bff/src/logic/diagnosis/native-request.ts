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

const MAX_LOOKUP_MS = 7 * 24 * 60 * 60 * 1_000;
const MAX_EPOCH_MS = 253_402_300_799_999;
export const traceIdSchema = z.string().regex(/^(?=.*[A-Za-z0-9])[A-Za-z0-9._:-]{1,128}$/);
export const epochMs = z.number().int().positive().max(MAX_EPOCH_MS);
const window = z.object({
  startMs: epochMs,
  endMs: epochMs,
  step: z.enum(['SECOND', 'MINUTE', 'HOUR', 'DAY']),
}).strict().refine(({ startMs, endMs }) => endMs > startMs && endMs - startMs <= MAX_LOOKUP_MS);
export const traceContextSchema = z.object({
  stage: z.enum(['default', 'cold']), window: window.nullable(),
}).strict().refine(({ stage, window: range }) => stage !== 'cold' || range !== null);
export const nativeDiagnosisSchema = z.object({ traceId: traceIdSchema, context: traceContextSchema }).strict();
