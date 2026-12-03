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
import type { LogRuleSpec } from '@skywalking-horizon-ui/api-client';
import { computed, ref, shallowRef, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import { bff } from '@/api/client';
import { useAuthStore } from '@/state/auth';
import { takeLogRulePrefill } from '@/state/logRulePrefill';
import { INCIDENT_READ, QUALITY_LABELS, RULE_READ, RULE_WRITE, STATUS_LABELS, timestamp } from './labels';
import { MAX_QUERY_LENGTH, newDraft, SOURCE_ID_PATTERN } from './ruleDraft';
import { useAlertRead } from './useAlertRead';
import LogRuleDetail from './LogRuleDetail.vue';
import LogRuleDraftDialog from './LogRuleDraftDialog.vue';
import LogRuleEngine from './LogRuleEngine.vue';
import './log-alerts.css';

const auth = useAuthStore();
const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const canRead = computed(() => auth.hasVerb(RULE_READ));
const canReadIncidents = computed(() => auth.hasVerb(INCIDENT_READ));
const selected = computed(() => typeof route.params.id === 'string' ? route.params.id : '');
const list = useAlertRead(() => canRead.value ? (signal) => bff.logRules.list(signal) : null);
const status = useAlertRead(() => canRead.value ? (signal) => bff.logRules.channels(signal) : null);
const writable = computed(() => list.data.value?.writable === true);
const canCreate = computed(() => writable.value && auth.hasVerb(RULE_WRITE));
const sourceNames = computed(() => new Map(status.data.value?.sources.map(({ id, name }) => [id, name])));
const draft = shallowRef<LogRuleSpec | null>(null);
const draftRevision = ref(0);
const requestNew = computed(() => route.query.new === '1' && !selected.value);

function openDraft(sourceId = '', query = ''): void {
  if (!canCreate.value) return;
  draft.value = newDraft(sourceId, query);
  draftRevision.value += 1;
}

watch([requestNew, canCreate, () => status.data.value, () => route.query.prefill], ([open, allowed, engine, id]) => {
  if (!open || !allowed || !engine?.sources.length || draft.value) return;
  const actor = auth.user?.username;
  const prefill = typeof id === 'string' && actor ? takeLogRulePrefill(id, actor) : undefined;
  const source = prefill?.sourceId ?? '';
  const sourceId = SOURCE_ID_PATTERN.test(source) && sourceNames.value.has(source) ? source : '';
  openDraft(sourceId, sourceId ? prefill?.query.slice(0, MAX_QUERY_LENGTH) : '');
}, { immediate: true });
watch([() => auth.user, selected], () => { draft.value = null; });

function closeDraft(): void {
  draft.value = null;
  if (requestNew.value) void router.replace({ name: 'log-rules', query: {} });
}

function refresh(): void {
  list.reload();
  status.reload();
}

function saved(id: string): void {
  draft.value = null;
  refresh();
  void router.replace({ name: 'log-rules', params: { id }, query: {} });
}

function removed(): void {
  refresh();
  void router.replace({ name: 'log-rules', params: { id: '' } });
}
</script>

<template>
  <main class="log-alerts">
    <header class="la-row la-between">
      <div><h1>{{ t('Log rules') }}</h1><p class="la-muted">{{ t('Evaluate external Elasticsearch logs without changing native OAP alarms.') }}</p></div>
      <div class="la-row">
        <RouterLink v-if="canRead && selected" :to="{ name: 'log-rules', params: { id: '' } }">{{ t('Back to log rules') }}</RouterLink>
        <RouterLink v-if="canReadIncidents" :to="{ name: 'log-incidents', params: { id: '' } }">{{ t('Log incidents') }}</RouterLink>
        <button v-if="canRead && !selected" type="button" class="sw-btn" :disabled="list.pending.value || status.pending.value" @click="refresh">{{ t('Refresh') }}</button>
        <button v-if="canCreate && !selected" type="button" class="sw-btn is-primary" :disabled="!status.data.value?.sources.length" @click="openDraft()">{{ t('New log rule') }}</button>
      </div>
    </header>
    <p v-if="!canRead" role="alert" class="la-error">{{ t('You do not have permission to read log rules.') }}</p>
    <template v-else>
      <p v-if="status.pending.value" role="status">{{ t('Reading evaluation engine status…') }}</p>
      <p v-else-if="status.error.value" role="alert" class="la-error">{{ t('Could not read evaluation engine status.') }}</p>
      <LogRuleEngine v-if="!selected && status.data.value" :status="status.data.value" />
      <p v-if="list.data.value && !writable" role="status" class="la-muted">{{ t('Log rule storage is not configured. Changes are unavailable.') }}</p>
      <p v-if="canCreate && status.data.value?.sources.length === 0" role="status" class="la-muted">
        {{ t('No external Elasticsearch log sources are configured.') }}
        <RouterLink v-if="auth.hasVerb('log-source:read')" :to="{ name: 'admin-log-sources' }">{{ t('Log sources') }}</RouterLink>
      </p>
      <p v-if="list.error.value" role="alert" class="la-error">{{ t('Could not read the log rule list.') }}</p>
      <LogRuleDetail v-if="selected" :key="selected" :rule-id="selected" :writable="writable" :status="status.data.value" @changed="refresh" @removed="removed" />
      <template v-else>
        <p v-if="list.pending.value" role="status">{{ t('Reading data…') }}</p>
        <p v-else-if="list.data.value?.rules.length === 0 && writable" class="la-muted">{{ t('No log rules yet.') }}</p>
        <div v-else-if="list.data.value?.rules.length" class="sw-card la-table">
          <table class="sw-table">
            <thead><tr>
              <th>{{ t('Rule name') }}</th><th>{{ t('Environment') }}</th><th>{{ t('Log source') }}</th><th>{{ t('Severity') }}</th>
              <th>{{ t('Active version') }}</th><th>{{ t('Draft version') }}</th><th>{{ t('Last evaluation') }}</th><th>{{ t('Open incidents') }}</th>
            </tr></thead>
            <tbody>
              <tr v-for="row in list.data.value.rules" :key="row.id">
                <td><RouterLink :to="{ name: 'log-rules', params: { id: row.id } }">{{ row.name }}</RouterLink></td>
                <td>{{ row.environment }}</td><td>{{ sourceNames.get(row.sourceId) ?? row.sourceId }}</td><td>{{ row.severity }}</td>
                <td>{{ row.activeVersion ?? '—' }} · {{ t(row.enabled ? 'Enabled' : 'Disabled') }}</td><td>{{ row.draftVersion ?? '—' }}</td>
                <td>
                  <template v-if="row.lastStatus">{{ t(STATUS_LABELS[row.lastStatus]) }} · {{ timestamp(row.lastEvalEnd) }}
                    <span v-if="row.lastDataQuality"> · {{ t(QUALITY_LABELS[row.lastDataQuality]) }}</span>
                  </template>
                  <span v-else>—</span>
                </td>
                <td>{{ row.openIncidents }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </template>
      <LogRuleDraftDialog v-if="draft && canCreate && !selected" :key="draftRevision" :initial="draft" :sources="status.data.value?.sources ?? []"
        :channels="status.data.value?.channels ?? []" @close="closeDraft" @saved="saved" />
    </template>
  </main>
</template>
