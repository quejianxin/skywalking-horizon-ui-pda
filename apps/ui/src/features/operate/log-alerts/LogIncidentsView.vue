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
import type { LogIncidentQuery } from '@skywalking-horizon-ui/api-client';
import { computed, ref, shallowRef, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute } from 'vue-router';
import { bff } from '@/api/client';
import { useAuthStore } from '@/state/auth';
import DateTimeField from '@/components/primitives/DateTimeField.vue';
import { groupLabel, INCIDENT_READ, QUALITY_LABELS, RULE_READ, SEVERITIES, STATUS_LABELS, timestamp } from './labels';
import { SOURCE_ID_PATTERN } from './ruleDraft';
import { useAlertCursor, useAlertRead } from './useAlertRead';
import LogIncidentDetail from './LogIncidentDetail.vue';
import './log-alerts.css';

type IncidentFilters = Pick<LogIncidentQuery, 'status' | 'severity' | 'fromMs' | 'toMs'>;
const { t } = useI18n();
const auth = useAuthStore();
const route = useRoute();
const canRead = computed(() => auth.hasVerb(INCIDENT_READ));
const canReadRules = computed(() => auth.hasVerb(RULE_READ));
const selected = computed(() => typeof route.params.id === 'string' ? route.params.id : '');
const ruleId = computed(() => typeof route.query.ruleId === 'string' && SOURCE_ID_PATTERN.test(route.query.ruleId) ? route.query.ruleId : undefined);
const status = ref<NonNullable<LogIncidentQuery['status']>>('open');
const severity = ref<LogIncidentQuery['severity'] | ''>('');
const from = ref('');
const to = ref('');
const filters = shallowRef<IncidentFilters>({ status: 'open' });
const invalid = ref(false);
const { after, next, previous, reset } = useAlertCursor();
watch(ruleId, reset, { flush: 'sync' });
const { data, error, pending, reload } = useAlertRead(() => {
  if (!canRead.value || selected.value) return null;
  const query = { ...filters.value, ruleId: ruleId.value, after: after.value };
  return (signal) => bff.logRules.listIncidents(query, signal);
});

function apply(): void {
  const fromMs = from.value ? Date.parse(from.value) : undefined;
  const toMs = to.value ? Date.parse(to.value) : undefined;
  invalid.value = Number.isNaN(fromMs) || Number.isNaN(toMs) || (fromMs !== undefined && toMs !== undefined && fromMs > toMs);
  if (invalid.value) return;
  reset();
  filters.value = { status: status.value, severity: severity.value || undefined, fromMs, toMs };
}
</script>

<template>
  <main class="log-alerts">
    <header class="la-row la-between">
      <div><h1>{{ t('Log incidents') }}</h1><p class="la-muted">{{ t('Investigate incidents raised by external log rules.') }}</p></div>
      <div class="la-row">
        <RouterLink v-if="canRead && selected" :to="{ name: 'log-incidents', params: { id: '' }, query: route.query }">{{ t('Back to log incidents') }}</RouterLink>
        <RouterLink v-if="canReadRules" :to="{ name: 'log-rules', params: { id: '' } }">{{ t('Log rules') }}</RouterLink>
      </div>
    </header>
    <p v-if="!canRead" role="alert" class="la-error">{{ t('You do not have permission to read log incidents.') }}</p>
    <LogIncidentDetail v-else-if="selected" :key="selected" :id="selected" />
    <template v-else>
      <form class="log-alerts sw-card la-panel" @submit.prevent="apply">
        <div class="la-fields">
          <label>{{ t('Status') }}
            <select v-model="status" name="status" class="sw-input">
              <option value="open">{{ t('Open') }}</option><option value="closed">{{ t('Closed') }}</option><option value="all">{{ t('All') }}</option>
            </select>
          </label>
          <label>{{ t('Severity') }}
            <select v-model="severity" class="sw-input" name="severity">
              <option value="">{{ t('All') }}</option><option v-for="item in SEVERITIES" :key="item">{{ item }}</option>
            </select>
          </label>
          <div class="la-field"><span>{{ t('Opened after (local time)') }}</span><DateTimeField v-model="from" :aria-label="t('Opened after (local time)')" :invalid="invalid" /></div>
          <div class="la-field"><span>{{ t('Opened before (local time)') }}</span><DateTimeField v-model="to" :aria-label="t('Opened before (local time)')" :invalid="invalid" /></div>
        </div>
        <p v-if="invalid" class="la-error" role="alert">{{ t('Enter a valid incident time range.') }}</p>
        <div class="la-row la-between">
          <div class="la-row">
            <button type="submit" class="sw-btn is-primary">{{ t('Apply filters') }}</button>
            <button type="button" class="sw-btn" :disabled="pending" @click="reload">{{ t('Refresh') }}</button>
          </div>
          <div v-if="ruleId" class="la-row">{{ t('Filtered by rule') }} <code>{{ ruleId }}</code>
            <RouterLink :to="{ name: 'log-incidents', query: {} }">{{ t('Clear rule filter') }}</RouterLink>
          </div>
        </div>
      </form>
      <p v-if="pending" role="status">{{ t('Reading data…') }}</p>
      <p v-else-if="error" role="alert" class="la-error">{{ t(error) }}</p>
      <p v-else-if="data?.incidents.length === 0" class="la-muted">{{ t('No log incidents match these filters.') }}</p>
      <div v-else-if="data" class="sw-card la-table">
        <table class="sw-table">
          <thead><tr>
            <th>{{ t('Rule name') }}</th><th>{{ t('Environment') }}</th><th>{{ t('Group') }}</th><th>{{ t('Severity') }}</th>
            <th>{{ t('Status') }}</th><th>{{ t('Opened at') }}</th><th>{{ t('Data quality') }}</th><th>{{ t('Notifications') }}</th>
          </tr></thead>
          <tbody><tr v-for="row in data.incidents" :key="row.id">
            <td><RouterLink :to="{ name: 'log-incidents', params: { id: row.id }, query: route.query }">{{ row.ruleName }}</RouterLink></td>
            <td>{{ row.environment }}</td><td>{{ groupLabel(row.groupLabels) || t('Ungrouped') }}</td><td>{{ row.severity }}</td>
            <td>{{ t(STATUS_LABELS[row.status]) }}</td><td>{{ timestamp(row.openedAt) }}</td><td>{{ t(QUALITY_LABELS[row.dataQuality]) }}</td>
            <td>{{ row.ack ? t('Acknowledged') : row.silenceUntilMs && row.silenceUntilMs > Date.now() ? t('Silenced until {time}', { time: timestamp(row.silenceUntilMs) }) : '—' }}</td>
          </tr></tbody>
        </table>
      </div>
      <div v-if="after || data?.nextCursor" class="la-row">
        <button type="button" class="sw-btn" :disabled="!after || pending" @click="previous">{{ t('Previous') }}</button>
        <button type="button" class="sw-btn" :disabled="!data?.nextCursor || pending" @click="data?.nextCursor && next(data.nextCursor)">{{ t('Next') }}</button>
      </div>
    </template>
  </main>
</template>
