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

import { computed, ref, watch, type Ref } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import type { LogIncidentQuery } from '@skywalking-horizon-ui/api-client';
import { bff, describeApiError } from '@/api/client';

const PAGE_SIZE = 10;

interface Options {
  enabled: Readonly<Ref<boolean>>;
  startTime: Readonly<Ref<number>>;
  endTime: Readonly<Ref<number>>;
  refreshRevision: Readonly<Ref<number>>;
}

export function useExternalAlarmIncidents({ enabled, startTime, endTime, refreshRevision }: Options) {
  const status = ref<NonNullable<LogIncidentQuery['status']>>('all');
  const cursors = ref<readonly (string | undefined)[]>([undefined]);
  const page = computed(() => cursors.value.length);

  // 游标只对生成它的时间窗与状态筛选有效，切换时不能带到新的请求。
  watch([status, startTime, endTime, refreshRevision], () => {
    cursors.value = [undefined];
  }, { flush: 'sync' });

  const query = useQuery({
    enabled,
    queryKey: computed(() => ['alarms/external-incidents', {
      status: status.value,
      fromMs: startTime.value,
      toMs: endTime.value,
      limit: PAGE_SIZE,
      after: cursors.value.at(-1),
    } satisfies LogIncidentQuery, refreshRevision.value] as const),
    queryFn: ({ queryKey: [, filters], signal }) => bff.logRules.listIncidents(filters, signal),
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
  const nextCursor = computed(() => query.data.value?.nextCursor);

  function next(): void {
    const cursor = nextCursor.value;
    if (cursor && cursor !== cursors.value.at(-1) && !query.isFetching.value && !query.isError.value) {
      cursors.value = [...cursors.value, cursor];
    }
  }

  function previous(): void {
    if (page.value > 1) cursors.value = cursors.value.slice(0, -1);
  }

  return {
    status,
    page,
    incidents: computed(() => query.isError.value ? [] : query.data.value?.incidents ?? []),
    hasNext: computed(() => !!nextCursor.value && nextCursor.value !== cursors.value.at(-1) && !query.isError.value),
    isFetching: query.isFetching,
    isPending: query.isPending,
    error: computed(() => query.isError.value ? describeApiError(query.error.value) : null),
    next,
    previous,
  };
}

export type ExternalAlarmIncidentsState = ReturnType<typeof useExternalAlarmIncidents>;
