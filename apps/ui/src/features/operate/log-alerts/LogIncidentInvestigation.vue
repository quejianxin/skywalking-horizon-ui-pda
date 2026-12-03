<!--
  Licensed to the Apache Software Foundation (ASF) under one or more
  contributor license agreements.  See the NOTICE file distributed with
  this work for additional information regarding copyright ownership.
  The ASF licenses this file to You under the Apache License, Version 2.0
  (the "License"); you may not use this file except in compliance with
  the License.  You may obtain a copy of the License at

      http://www.apache.org/licenses/LICENSE-2.0

  Unless required by applicable law or agreed to in writing, software
  distributed under the License is distributed on an "AS IS" BASIS,
  WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
  See the License for the specific language governing permissions and
  limitations under the License.
-->
<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { bff } from '@/api/client';
import { useAuthStore } from '@/state/auth';
import { newRequestId } from '@/utils/request-id';
import { alertErrorKey, useAlertRead } from './useAlertRead';

const props = defineProps<{ id: string }>();
const { t } = useI18n();
const auth = useAuthStore();
const canWrite = computed(() => auth.hasVerb('diagnosis-task:write'));
const { data, pending, error, reload } = useAlertRead(() => {
  const id = props.id;
  return (signal) => bff.diagnosisTasks.list({ incidentId: id, limit: 1 }, signal);
});
const QUESTION_LIMIT = 500;
const question = ref('');
const isOpen = ref(false);
const busy = ref(false);
const failure = ref<string | null>(null);
let retry: { question: string; requestId: string } | undefined;
let generation = 0;

function close(): void {
  generation++;
  question.value = '';
  isOpen.value = false;
  busy.value = false;
  failure.value = null;
  retry = undefined;
}
watch([() => props.id, () => auth.user, canWrite], close, { flush: 'sync' });
onBeforeUnmount(close);

async function submit(): Promise<void> {
  const text = question.value.trim();
  if (!canWrite.value || !text || busy.value) return;
  const current = generation;
  if (retry?.question !== text) retry = { question: text, requestId: newRequestId() };
  busy.value = true;
  failure.value = null;
  try {
    await bff.diagnosisTasks.create({ mode: 'incident', incidentId: props.id, ...retry });
    if (current !== generation) return;
    close();
    reload();
  } catch (cause) {
    if (current === generation) failure.value = alertErrorKey(cause, 'Could not start the investigation.');
  } finally {
    if (current === generation) busy.value = false;
  }
}
</script>

<template>
  <section class="log-alerts sw-card la-panel">
    <h2>{{ t('Diagnosis tasks') }}</h2>
    <p v-if="pending" role="status">{{ t('Reading data…') }}</p>
    <p v-else-if="error" role="alert" class="la-error">{{ t(error) }}</p>
    <RouterLink v-if="data?.tasks[0]" :to="{ name: 'diagnosis-tasks', query: { task: data.tasks[0].id } }">
      {{ t('Open diagnosis task') }}
    </RouterLink>
    <button v-if="canWrite && !isOpen" type="button" class="sw-btn" @click="isOpen = true">{{ t('New investigation') }}</button>
    <form v-if="canWrite && isOpen" class="la-fields" @submit.prevent="submit">
      <label>{{ t('Describe what you want to find out.') }}
        <textarea v-model="question" name="question" class="sw-input" rows="3" :maxlength="QUESTION_LIMIT" required :disabled="busy" />
      </label>
      <div class="la-row">
        <button type="submit" class="sw-btn is-primary" :disabled="busy || !question.trim()">{{ t('Start investigation') }}</button>
        <button type="button" class="sw-btn" :disabled="busy" @click="close">{{ t('Cancel') }}</button>
      </div>
      <p v-if="busy" role="status">{{ t('Submitting diagnosis…') }}</p>
      <p v-if="failure" role="alert" class="la-error">{{ t(failure) }}</p>
    </form>
  </section>
</template>
