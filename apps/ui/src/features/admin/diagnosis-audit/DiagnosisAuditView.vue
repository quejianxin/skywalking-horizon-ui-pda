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
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type { DiagnosisAuditEvent } from '@skywalking-horizon-ui/api-client';
import { bff } from '@/api/client';
import { useAuthStore } from '@/state/auth';
import { timestampLabel } from '@/utils/formatters';

const { t } = useI18n();
const auth = useAuthStore();
const canRead = computed(() => auth.hasVerb('diagnosis-audit:read'));
const events = shallowRef<DiagnosisAuditEvent[]>([]);
const isLoading = ref(false);
const error = ref<string | null>(null);
const actor = ref('');
const action = ref('');
const result = ref('');
const from = ref('');
const to = ref('');
const results = { success: 'Success', denied: 'Denied', failed: 'Failed' } as const;
let controller: AbortController | undefined;

async function refresh(): Promise<void> {
  controller?.abort();
  events.value = [];
  error.value = null;
  isLoading.value = false;
  if (!canRead.value) return;
  const fromMs = from.value ? new Date(from.value).getTime() : undefined;
  const toMs = to.value ? new Date(to.value).getTime() : undefined;
  if ([fromMs, toMs].some((ms) => ms !== undefined && (!Number.isFinite(ms) || ms <= 0))
      || (fromMs !== undefined && toMs !== undefined && fromMs > toMs)) {
    error.value = 'Enter a valid time range.';
    return;
  }
  const current = new AbortController();
  controller = current;
  isLoading.value = true;
  try {
    const response = await bff.diagnosisTasks.audit({ fromMs, toMs, actor: actor.value.trim(), action: action.value.trim(), result: result.value }, current.signal);
    if (!current.signal.aborted) events.value = response.events;
  } catch {
    if (!current.signal.aborted) error.value = 'Could not read the diagnosis audit. Check the filters or retry.';
  } finally {
    if (controller === current) isLoading.value = false;
  }
}

watch([() => auth.user, canRead], refresh, { immediate: true, flush: 'sync' });
onBeforeUnmount(() => controller?.abort());
</script>

<template>
  <main class="diag-audit">
    <header><h1>{{ t('Diagnosis audit') }}</h1><p>{{ t('Review diagnosis, Elasticsearch datasource and collection governance activity.') }}</p></header>
    <form class="sw-card diag-audit__filters" @submit.prevent="refresh">
      <label>{{ t('From') }} <input v-model="from" class="sw-input" type="datetime-local" /></label>
      <label>{{ t('To') }} <input v-model="to" class="sw-input" type="datetime-local" /></label>
      <label>{{ t('Actor') }} <input v-model="actor" class="sw-input" maxlength="256" /></label>
      <label>{{ t('Action') }} <input v-model="action" class="sw-input" maxlength="128" /></label>
      <label>{{ t('Result') }} <select v-model="result" class="sw-input">
        <option value="">{{ t('All') }}</option>
        <option v-for="(label, value) in results" :key="value" :value="value">{{ t(label) }}</option>
      </select></label>
      <button type="submit" class="sw-btn" :disabled="!canRead">{{ t('Search') }}</button>
    </form>
    <p v-if="isLoading" role="status">{{ t('Reading data…') }}</p>
    <p v-else-if="error" role="alert" class="diag-audit__error">{{ t(error) }}</p>
    <p v-else-if="events.length === 0">{{ t('No audit records match these filters.') }}</p>
    <div v-else class="sw-card diag-audit__table">
      <table class="sw-table">
        <thead><tr><th>{{ t('Time') }}</th><th>{{ t('Actor') }}</th><th>{{ t('Action') }}</th><th>{{ t('Result') }}</th><th>{{ t('Object reference') }}</th></tr></thead>
        <tbody><tr v-for="(event, index) in events" :key="index">
          <td>{{ timestampLabel(event.atMs) }}</td><td>{{ event.actor }}</td><td><code>{{ event.action }}</code></td>
          <td>{{ t(results[event.result]) }}</td><td><code>{{ event.objectRef }}</code></td>
        </tr></tbody>
      </table>
      <p v-if="events.length === 100">{{ t('Only the most recent 100 matching records are shown.') }}</p>
    </div>
  </main>
</template>

<style scoped>
.diag-audit { display: grid; gap: 12px; }
.diag-audit h1, .diag-audit p { margin: 0; }
.diag-audit__filters { display: flex; flex-wrap: wrap; align-items: end; gap: 8px; padding: 12px; }
.diag-audit__filters label { display: grid; gap: 4px; }
.diag-audit__table { overflow-x: auto; }
.diag-audit__error { color: var(--sw-err); }
</style>
