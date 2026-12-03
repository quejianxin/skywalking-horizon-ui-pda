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

import type { DiagnosisSqlCheck, NativeSpan } from '@skywalking-horizon-ui/api-client';
import { MAX_ANALYZED_SPANS, observeSpans, SQL_TAG } from './native-evidence.js';
import { observedSql } from './native-sql.js';

const MAX_REFS = 100;
const PARAMETER_TAG = /^(?:db|sql)\.(?:bind|params?|parameters?|args|query\.parameter)(?:[._-]|$)/i;
const POSSIBLE_VALUE = /['"`0-9]|--|\/\*|\$/;

/** 核验的是 Horizon 投影；不能凭观测到的标签断言源库或 Agent 没有存储参数。 */
export function inspectSqlProjection(traceId: string, spans: readonly NativeSpan[]): DiagnosisSqlCheck {
  const { observations, hasDiscardedSpans } = observeSpans(traceId, spans);
  const candidates = observations.flatMap((observation) => {
    const statement = observedSql(observation);
    const tags = Array.isArray(observation.span.tags) ? observation.span.tags : [];
    const hasParameterTag = tags.some((tag) => tag && PARAMETER_TAG.test(tag.key));
    const hasSqlTag = tags.some((tag) => tag?.key === SQL_TAG);
    if (!statement && !hasParameterTag && !hasSqlTag) return [];
    return [{ ref: observation.ref, hasStatement: Boolean(statement),
      mayContainValue: hasParameterTag || (statement !== undefined && POSSIBLE_VALUE.test(statement)) }];
  });
  const sqlSpanCount = candidates.filter(({ hasStatement }) => hasStatement).length;
  const limited = spans.length > MAX_ANALYZED_SPANS || hasDiscardedSpans || sqlSpanCount !== candidates.length;
  return {
    status: limited ? 'limited' : sqlSpanCount ? 'projection-verified' : 'missing',
    sqlSpanCount,
    possibleRawValueSpanCount: candidates.filter(({ mayContainValue }) => mayContainValue).length,
    spanRefs: candidates.slice(0, MAX_REFS).map(({ ref }) => ref),
  };
}
