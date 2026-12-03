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
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { bff, describeApiError } from '@/api/client';
import type { AllPolicyQuotas, FrozenDiagnosisRun, PolicyCatalog, PolicyOverview, PolicyQuota, PolicyTool } from '@/api/scopes/diagnosis-policy';
import { useAuthStore } from '@/state/auth';
import { POLICY_CIRCUIT_LABEL, POLICY_MODE_LABEL, POLICY_MODEL_LABEL, POLICY_STATUS_LABEL } from './DiagnosisPolicyLabels';
import DiagnosisPolicyRequests from './DiagnosisPolicyRequests.vue';
import DiagnosisPolicyTools from './DiagnosisPolicyTools.vue';

const auth = useAuthStore();
const { t, locale } = useI18n();
const canRead = computed(() => auth.hasVerb('diagnosis-policy:read'));
const canWrite = computed(() => auth.hasVerb('diagnosis-policy:write'));
const canApprove = computed(() => auth.hasVerb('diagnosis-policy:approve'));
const canReadTools = computed(() => canRead.value && auth.hasVerb('diagnosis-tools:read'));
const canRunTools = computed(() => canReadTools.value && auth.hasVerb('diagnosis-tools:run'));
const canReadRuns = computed(() => canRead.value && auth.hasVerb('diagnosis-task:read') && (
  auth.hasVerb('logs:read') || (auth.hasVerb('traces:read') && auth.hasVerb('diagnosis:read'))
));
const canReadAll = computed(() => canRead.value && auth.hasVerb('diagnosis-policy:quota-all') && auth.hasVerb('admin'));

const overview = ref<PolicyOverview | null>(null);
const quota = ref<PolicyQuota | null>(null);
const allQuotas = ref<AllPolicyQuotas | null>(null);
const runs = ref<FrozenDiagnosisRun[] | null>(null);
const catalog = ref<PolicyCatalog | null>(null);
const tools = ref<PolicyTool[] | null>(null);
const errors = ref<Record<string, string>>({});
const loading = ref(false);
let controller: AbortController | null = null;

async function loadPart<T>(key: string, request: (signal: AbortSignal) => Promise<T>, apply: (value: T) => void, signal: AbortSignal): Promise<void> {
  try {
    const value = await request(signal);
    if (!signal.aborted) apply(value);
  } catch (err) {
    if (!signal.aborted) errors.value = { ...errors.value, [key]: describeApiError(err) };
  }
}

async function refresh(): Promise<void> {
  controller?.abort();
  const next = new AbortController();
  controller = next;
  overview.value = null; quota.value = null; allQuotas.value = null; runs.value = null; catalog.value = null; tools.value = null;
  errors.value = {};
  loading.value = true;
  const jobs: Promise<void>[] = [];
  if (canRead.value) {
    jobs.push(loadPart('overview', (signal) => bff.diagnosisPolicy.overview(signal), (value) => { overview.value = value; }, next.signal));
    jobs.push(loadPart('quota', (signal) => bff.diagnosisPolicy.quota(signal), (value) => { quota.value = value; }, next.signal));
    jobs.push(loadPart('catalog', (signal) => bff.diagnosisPolicy.catalog(signal), (value) => { catalog.value = value; }, next.signal));
  }
  if (canReadRuns.value) jobs.push(loadPart('runs', (signal) => bff.diagnosisPolicy.runs(signal), (value) => { runs.value = value; }, next.signal));
  if (canReadAll.value) jobs.push(loadPart('quotaAll', (signal) => bff.diagnosisPolicy.quotaAll(signal), (value) => { allQuotas.value = value; }, next.signal));
  if (canReadTools.value) jobs.push(loadPart('tools', (signal) => bff.diagnosisPolicy.tools(signal), (value) => { tools.value = value; }, next.signal));
  await Promise.all(jobs);
  if (!next.signal.aborted) loading.value = false;
}

onMounted(() => void refresh());
onBeforeUnmount(() => controller?.abort());
</script>

<template>
  <section class="diag-policy" :aria-label="t('Diagnosis policy governance')">
    <div class="diag-policy__bar">
      <h2>{{ t('Diagnosis policy governance') }}</h2>
      <button type="button" :disabled="loading" @click="refresh">{{ t('Refresh') }}</button>
    </div>
    <p class="diag-policy__muted">{{ t('Rules remain available when a verified model is unavailable. Policy approval does not test connectivity.') }}</p>
    <p v-if="loading" role="status">{{ t('Loading…') }}</p>
    <p v-if="!canRead" class="diag-policy__muted">{{ t('You do not have permission to view the diagnosis policy.') }}</p>
    <template v-if="canRead">
      <p v-if="errors.overview" role="alert" class="diag-policy__error">{{ t('Policy: {error}', { error: errors.overview }) }}</p>
      <section v-if="overview" class="diag-policy__section">
        <h3>{{ t('Current diagnosis policy') }}</h3>
        <div class="diag-policy__bar">
          <span class="diag-policy__tag">{{ t(POLICY_STATUS_LABEL[overview.current.status]) }}</span>
          <strong>{{ t(POLICY_MODE_LABEL[overview.current.mode]) }}</strong>
          <span>{{ t('Version {version}', { version: overview.current.version }) }}</span>
        </div>
        <p>{{ t(POLICY_MODEL_LABEL[overview.current.modelAvailability]) }}</p>
      </section>
      <DiagnosisPolicyRequests v-if="overview" :overview="overview" :can-write="canWrite" :can-approve="canApprove" @refresh="refresh" />
      <section class="diag-policy__section">
        <h3>{{ t('Your daily quota') }}</h3>
        <p v-if="errors.quota" role="alert" class="diag-policy__error">{{ errors.quota }}</p>
        <template v-if="quota">
          <p>{{ t('UTC day: {day}', { day: quota.day }) }}</p>
          <p>{{ t('Diagnosis runs: {used} / {limit}', { used: quota.runsUsed, limit: quota.runsPerDay }) }} · {{ t('Model calls: {used} / {limit}', { used: quota.modelCallsUsed, limit: quota.modelCallsPerDay }) }}</p>
          <p>{{ t('Model circuit: {state}', { state: t(POLICY_CIRCUIT_LABEL[quota.circuit.state]) }) }}<template v-if="quota.circuit.inFlight"> · {{ t('Call in progress') }}</template><template v-if="quota.circuit.retryAtMs"> · {{ t('Retry after {time}', { time: new Date(quota.circuit.retryAtMs).toLocaleString(locale) }) }}</template></p>
        </template>
      </section>
      <section class="diag-policy__section">
        <h3>{{ t('Diagnosis workflow and prompt') }}</h3>
        <p v-if="errors.catalog" role="alert" class="diag-policy__error">{{ errors.catalog }}</p>
        <template v-if="catalog">
          <p><code>{{ catalog.version }}</code></p>
          <h4>{{ t('Workflow') }}</h4><ol><li v-for="step in catalog.workflow" :key="step">{{ t(step) }}</li></ol>
          <h4>{{ t('Prompt constraints') }}</h4><ul><li v-for="line in catalog.prompt" :key="line">{{ t(line) }}</li></ul>
        </template>
      </section>
    </template>
    <section v-if="canReadRuns" class="diag-policy__section">
      <h3>{{ t('Your frozen diagnosis runs') }}</h3>
      <p v-if="errors.runs" role="alert" class="diag-policy__error">{{ errors.runs }}</p>
      <p v-else-if="runs && !runs.length" class="diag-policy__muted">{{ t('No frozen diagnosis runs.') }}</p>
      <ul v-else-if="runs" class="diag-policy__entries">
        <li v-for="run in runs" :key="run.runId"><code>{{ run.runId }}</code> · {{ t(POLICY_MODE_LABEL[run.mode]) }} · {{ t('Version {version}', { version: run.policyVersion }) }} · {{ new Date(run.frozenAtMs).toLocaleString(locale) }} · {{ run.startedAtMs === null ? t('Not started') : t('Started') }}</li>
      </ul>
    </section>
    <section v-if="canReadAll" class="diag-policy__section">
      <h3>{{ t('All daily quotas') }}</h3>
      <p v-if="errors.quotaAll" role="alert" class="diag-policy__error">{{ errors.quotaAll }}</p>
      <template v-if="allQuotas">
        <p>{{ t('UTC day: {day}', { day: allQuotas.day }) }} · {{ t('{scopes} scopes, {runs} runs, {calls} model calls', { scopes: allQuotas.totalScopes, runs: allQuotas.totalRuns, calls: allQuotas.totalModelCalls }) }}</p>
        <p v-if="allQuotas.totalScopes > allQuotas.scopes.length" class="diag-policy__muted">{{ t('Showing {shown} of {total} scopes.', { shown: allQuotas.scopes.length, total: allQuotas.totalScopes }) }}</p>
        <ul class="diag-policy__entries"><li v-for="scope in allQuotas.scopes" :key="scope.actor"><strong>{{ scope.actor }}</strong> · {{ t('Diagnosis runs: {used} / {limit}', { used: scope.runsUsed, limit: allQuotas.runsPerDay }) }} · {{ t('Model calls: {used} / {limit}', { used: scope.modelCallsUsed, limit: allQuotas.modelCallsPerDay }) }}</li></ul>
      </template>
    </section>
    <DiagnosisPolicyTools v-if="canReadTools" :tools="tools" :tool-loading="loading" :tool-error="errors.tools ?? null" :can-run="canRunTools" :can-evaluate="canRunTools" />
  </section>
</template>

<style scoped>
.diag-policy { margin-top: 20px; padding: 16px 18px; border: 1px solid var(--sw-line); border-radius: 8px; background: var(--sw-bg-1); color: var(--sw-fg-1); }
.diag-policy h2 { margin: 0; font-size: var(--sw-fs-lg); color: var(--sw-fg-0); }
.diag-policy :deep(.diag-policy__section) { margin-top: 16px; padding-top: 12px; border-top: 1px solid var(--sw-line); }
.diag-policy :deep(h3) { margin: 0 0 8px; font-size: var(--sw-fs-base); color: var(--sw-fg-0); }
.diag-policy :deep(h4) { margin: 10px 0 4px; }
.diag-policy :deep(p) { margin: 6px 0; }
.diag-policy :deep(.diag-policy__bar), .diag-policy :deep(.diag-policy__form) { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.diag-policy :deep(.diag-policy__form) { margin: 8px 0; }
.diag-policy :deep(.diag-policy__entries) { list-style: none; padding: 0; margin: 8px 0; }
.diag-policy :deep(.diag-policy__entries > li) { padding: 8px 0; border-bottom: 1px solid var(--sw-line); }
.diag-policy :deep(.diag-policy__muted) { color: var(--sw-fg-3); }
.diag-policy :deep(.diag-policy__error) { color: var(--sw-err); }
.diag-policy :deep(.diag-policy__success) { color: var(--sw-ok); }
.diag-policy :deep(.diag-policy__tag) { padding: 2px 6px; border: 1px solid var(--sw-line-2); border-radius: 4px; }
.diag-policy :deep(button), .diag-policy :deep(select) { padding: 5px 8px; border: 1px solid var(--sw-line-2); border-radius: 5px; background: var(--sw-bg-2); color: var(--sw-fg-0); }
.diag-policy :deep(button:disabled) { opacity: .5; }
</style>
