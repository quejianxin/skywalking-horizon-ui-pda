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

import { computed, ref, shallowRef, watch } from 'vue';
import { BffApiError } from '@/api/client';
import { useAuthStore } from '@/state/auth';

/** 会话、权限、筛选或游标变更时先清空旧数据，再读取。请求未遵守取消信号也不能写回旧结果。 */
export function useAlertRead<T>(source: () => ((signal: AbortSignal) => Promise<T>) | null) {
  const auth = useAuthStore();
  const revision = ref(0);
  const data = shallowRef<T | null>(null);
  const pending = ref(false);
  const error = ref<string | null>(null);

  watch([() => auth.user, source, revision], async ([, load], _, onCleanup) => {
    data.value = null;
    error.value = null;
    pending.value = load !== null;
    if (!load) return;
    const controller = new AbortController();
    onCleanup(() => controller.abort());
    try {
      const next = await load(controller.signal);
      if (!controller.signal.aborted) data.value = next;
    } catch (cause) {
      if (!controller.signal.aborted) error.value = alertErrorKey(cause, 'Could not read data.');
    } finally {
      if (!controller.signal.aborted) pending.value = false;
    }
  }, { immediate: true });

  return { data, pending, error, reload: () => { revision.value += 1; } };
}

export function useAlertCursor() {
  const stack = shallowRef<readonly string[]>([]);
  return {
    after: computed(() => stack.value.at(-1)),
    next: (cursor: string) => { stack.value = [...stack.value, cursor]; },
    previous: () => { stack.value = stack.value.slice(0, -1); },
    reset: () => { stack.value = []; },
  };
}

export function alertErrorKey(cause: unknown, fallback: string): string {
  if (!(cause instanceof BffApiError)) return fallback;
  switch (cause.status) {
    case 403: return 'You do not have permission to perform this action.';
    case 404: return 'The requested record is unavailable.';
    case 409: return 'The action conflicts with the current state. Refresh and try again.';
    default: return fallback;
  }
}
