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
import { onBeforeUnmount, ref, shallowRef } from 'vue';
import { describeApiError } from '@/api/client';

/** 每轮开始都先撤下旧答案；即使传输忽略取消，已离开的轮次也不能写回。 */
export function useLatestLogRead<T>() {
  const data = shallowRef<T>();
  const pending = ref(false);
  const error = ref('');
  let current: AbortController | undefined;

  function clear(): void {
    current?.abort();
    current = undefined;
    data.value = undefined;
    pending.value = false;
    error.value = '';
  }

  async function read(load: (signal: AbortSignal) => Promise<T>): Promise<void> {
    clear();
    const controller = new AbortController();
    current = controller;
    pending.value = true;
    try {
      const result = await load(controller.signal);
      if (current === controller) data.value = result;
    } catch (err) {
      if (current === controller) error.value = describeApiError(err);
    } finally {
      if (current === controller) pending.value = false;
    }
  }

  onBeforeUnmount(clear);
  return { data, pending, error, read, clear };
}
