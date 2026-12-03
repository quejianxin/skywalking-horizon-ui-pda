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

import type { NativeSpan } from '@skywalking-horizon-ui/api-client';
import { GraphqlError, graphqlPost, type GraphqlOptions } from './graphql.js';

const QUERY_TRACE_DETAIL = /* GraphQL */ `
  query QueryTrace($traceId: ID!, $duration: Duration) {
    trace: queryTrace(traceId: $traceId, duration: $duration) {
      spans {
        traceId
        segmentId
        spanId
        parentSpanId
        refs { traceId parentSegmentId parentSpanId type }
        serviceCode
        serviceInstanceName
        startTime
        endTime
        endpointName
        type
        peer
        component
        isError
        layer
        tags { key value }
        logs { time data { key value } }
        attachedEvents {
          startTime { seconds nanos }
          event
          endTime { seconds nanos }
          tags { key value }
          summary { key value }
        }
      }
    }
  }
`;

export interface NativeTraceDuration {
  start: string;
  end: string;
  step: 'MINUTE' | 'HOUR' | 'DAY';
  coldStage?: true;
}

/** 仅通过原生协议按实际 Trace ID 查询；存储阶段由调用方明确指定。 */
export async function readNativeTraceSpans(
  opts: GraphqlOptions,
  traceId: string,
  duration?: NativeTraceDuration,
): Promise<NativeSpan[]> {
  const env = await graphqlPost<{ trace: { spans: NativeSpan[] } | null }>(
    opts, QUERY_TRACE_DETAIL, { traceId, ...(duration ? { duration } : {}) },
  );
  if (env.trace === null) return [];
  if (!Array.isArray(env.trace?.spans) || env.trace.spans.some((span) => !span || typeof span !== 'object')) {
    throw new GraphqlError(200, 'OAP 原生 Trace 响应缺少有效的 Span 列表');
  }
  return env.trace.spans;
}
