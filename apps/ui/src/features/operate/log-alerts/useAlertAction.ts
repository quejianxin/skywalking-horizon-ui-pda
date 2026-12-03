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

import { onScopeDispose, ref, watch } from 'vue';
import { useAuthStore } from '@/state/auth';
import { alertErrorKey } from './useAlertRead';

/** 写请求不中断，但导航或会话切换后不得再把写入结果推到新的页面。 */
export function useAlertAction() {
  const auth = useAuthStore();
  const busy = ref(false);
  const error = ref<string | null>(null);
  let generation = 0;
  watch(() => auth.user, () => {
    generation += 1;
    busy.value = false;
    error.value = null;
  }, { flush: 'sync' });
  onScopeDispose(() => { generation += 1; });

  async function run<T>(request: () => Promise<T>, committed: (result: T) => void): Promise<void> {
    if (busy.value) return;
    const current = generation;
    busy.value = true;
    error.value = null;
    try {
      const result = await request();
      if (current === generation) committed(result);
    } catch (cause) {
      if (current === generation) error.value = alertErrorKey(cause, 'Could not save changes.');
    } finally {
      if (current === generation) busy.value = false;
    }
  }

  return { busy, error, run };
}
