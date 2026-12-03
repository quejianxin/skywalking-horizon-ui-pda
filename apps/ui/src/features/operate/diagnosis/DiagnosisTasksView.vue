<!--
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
 -->
<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import type { DiagnosisTaskFilter, DiagnosisTaskStatus, DiagnosisTaskSummary } from '@skywalking-horizon-ui/api-client';
import { BffApiError, bff } from '@/api/client';
import { useAuthStore } from '@/state/auth';
import { timestampLabel } from '@/utils/formatters';
import DiagnosisTaskDetail from './DiagnosisTaskDetail.vue';
import DiagnosisInvestigationForm from './DiagnosisInvestigationForm.vue';

const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const auth = useAuthStore();
const canReadOap = computed(() => auth.hasVerb('logs:read') && auth.hasVerb('cluster:read'));
const canReadExternal = computed(() => auth.hasVerb('logs:read') && auth.hasVerb('external-logs:read'));
const permission = computed(() => [auth.hasVerb('diagnosis-task:read'), auth.hasVerb('logs:read'),
  auth.hasVerb('traces:read'), auth.hasVerb('diagnosis:read'), canReadOap.value, canReadExternal.value,
  auth.hasVerb('incident:read') && auth.hasVerb('log-rule:read')] as const);
const canInvestigate = computed(() => permission.value[0] && auth.hasVerb('diagnosis-task:write')
  && (canReadOap.value || canReadExternal.value));
const showInvestigation = ref(false);
const rows = shallowRef<DiagnosisTaskSummary[]>([]);
const selected = ref<string | null>(null);
const isLoading = ref(false);
const error = ref<string | null>(null);
const traceId = ref('');
const status = ref<DiagnosisTaskStatus | ''>('');
const from = ref('');
const to = ref('');
const modes = {
  log: 'Log only', trace: 'Trace only', joint: 'Log and Trace', investigation: 'Log investigation',
} as const;
const statuses = { queued: 'Queued', running: 'Running', completed: 'Completed', failed: 'Failed', canceled: 'Canceled' } as const;
let controller: AbortController | undefined;

function filter(): DiagnosisTaskFilter {
  const fromMs = from.value ? new Date(from.value).getTime() : undefined;
  const toMs = to.value ? new Date(to.value).getTime() : undefined;
  if ((fromMs !== undefined && !Number.isFinite(fromMs)) || (toMs !== undefined && !Number.isFinite(toMs))
    || (fromMs !== undefined && toMs !== undefined && fromMs > toMs)) throw new Error('invalid-time-range');
  return { traceId: traceId.value.trim() || undefined, status: status.value || undefined, fromMs, toMs };
}

async function refresh(): Promise<void> {
  controller?.abort();
  const current = new AbortController();
  controller = current;
  rows.value = [];
  error.value = null;
  isLoading.value = permission.value[0];
  if (!isLoading.value) return;
  try {
    const result = await bff.diagnosisTasks.list(filter(), current.signal);
    if (!current.signal.aborted) rows.value = result.tasks;
  } catch (cause) {
    if (!current.signal.aborted) error.value = cause instanceof BffApiError && cause.status === 404
      ? 'Diagnosis task storage is not configured.' : 'Could not read diagnosis tasks. Check the filters or retry.';
  } finally {
    if (controller === current) isLoading.value = false;
  }
}

watch([() => auth.user, permission], () => {
  selected.value = null;
  void refresh();
}, { immediate: true, flush: 'sync' });
watch(canInvestigate, (allowed) => {
  if (!allowed) showInvestigation.value = false;
});
watch(() => route.query.task, (id) => {
  selected.value = typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id) && permission.value[0]
    ? id : null;
}, { immediate: true });
onBeforeUnmount(() => controller?.abort());

function onInvestigationCreated(id: string): void {
  showInvestigation.value = false;
  void router.replace({ query: { ...route.query, task: id } });
  void refresh();
}
</script>

<template>
  <main class="diag-tasks">
    <header><h1>{{ t('Diagnosis tasks') }}</h1><p>{{ t('Find your recent diagnosis runs and review their evidence.') }}</p></header>
    <section v-if="canInvestigate" class="sw-card diag-investigate">
      <div class="diag-investigate-head">
        <div>
          <h2>{{ t('Investigate logs') }}</h2>
          <p>{{ t('Describe a symptom or question. The investigation runs read-only queries in the chosen window and decides each next query from the evidence collected so far.') }}</p>
        </div>
        <button v-if="!showInvestigation" type="button" class="sw-btn is-primary" @click="showInvestigation = true">
          {{ t('New investigation') }}
        </button>
      </div>
      <DiagnosisInvestigationForm v-if="showInvestigation" :can-read-oap="canReadOap" :can-read-external="canReadExternal"
        @created="onInvestigationCreated" @cancel="showInvestigation = false" />
    </section>
    <form class="sw-card diag-task-filters" @submit.prevent="refresh">
      <label>{{ t('Trace ID') }}<input v-model="traceId" class="sw-input" maxlength="128" /></label>
      <label>{{ t('Status') }}
        <select v-model="status" class="sw-input">
          <option value="">{{ t('All') }}</option>
          <option v-for="(label, value) in statuses" :key="value" :value="value">{{ t(label) }}</option>
        </select>
      </label>
      <label>{{ t('From') }}<input v-model="from" class="sw-input" type="datetime-local" /></label>
      <label>{{ t('To') }}<input v-model="to" class="sw-input" type="datetime-local" /></label>
      <button type="submit" class="sw-btn">{{ t('Search') }}</button>
    </form>
    <p v-if="isLoading" role="status">{{ t('Reading data…') }}</p>
    <p v-else-if="error" role="alert" class="diag-task-error">{{ t(error) }}</p>
    <p v-else-if="rows.length === 0">{{ t('No diagnosis tasks match these filters.') }}</p>
    <div v-else class="sw-card diag-task-table">
      <table class="sw-table">
        <thead><tr><th>{{ t('Submitted at') }}</th><th>{{ t('Mode') }}</th><th>{{ t('Status') }}</th><th>{{ t('Trace ID') }}</th><th>{{ t('Actions') }}</th></tr></thead>
        <tbody>
          <tr v-for="row in rows" :key="row.id">
            <td>{{ timestampLabel(row.submittedAt) }}</td><td>{{ t(modes[row.mode]) }}</td><td>{{ t(statuses[row.status]) }}</td>
            <td><code>{{ row.traceId ?? '—' }}</code></td>
            <td><button type="button" class="sw-btn small" @click="selected = row.id">{{ t('View diagnosis report') }}</button></td>
          </tr>
        </tbody>
      </table>
      <p v-if="rows.length === 100">{{ t('Only the most recent 100 matching records are shown.') }}</p>
    </div>
    <DiagnosisTaskDetail v-if="selected" :key="selected" :id="selected" @close="selected = null" />
  </main>
</template>

<style scoped>
.diag-tasks { display: grid; gap: 12px; }
.diag-tasks h1, .diag-tasks p { margin: 0; }
.diag-investigate { display: grid; gap: 10px; padding: 12px; }
.diag-investigate-head { display: flex; flex-wrap: wrap; align-items: start; justify-content: space-between; gap: 10px; }
.diag-investigate-head h2 { margin: 0; font-size: 13px; }
.diag-investigate-head p { color: var(--sw-fg-2); max-width: 70ch; }
.diag-task-filters { display: flex; flex-wrap: wrap; align-items: end; gap: 8px; padding: 12px; }
.diag-task-filters label { display: grid; gap: 4px; max-width: 100%; }
.diag-task-table { overflow-x: auto; }
.diag-task-error { color: var(--sw-err); }
</style>
