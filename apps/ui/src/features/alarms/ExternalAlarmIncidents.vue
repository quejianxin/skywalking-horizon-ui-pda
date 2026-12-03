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
import { useI18n } from 'vue-i18n';
import type { LogIncident, LogRuleDataQuality } from '@skywalking-horizon-ui/api-client';
import type { ExternalAlarmIncidentsState } from './useExternalAlarmIncidents';

const STATUS_LABELS: Record<LogIncident['status'], string> = {
  PENDING: 'Pending', FIRING: 'Firing', RECOVERY_OBSERVATION: 'Recovery observation',
  RECOVERED: 'Recovered', CLEARED: 'Cleared before firing', MIGRATED: 'Closed by rule version change',
};
const QUALITY_LABELS: Record<LogRuleDataQuality, string> = {
  complete: 'Complete', partial: 'Partial', unknown: 'Unknown',
};

const { model } = defineProps<{ model: ExternalAlarmIncidentsState }>();
const { t, locale } = useI18n();
const { status, page, incidents, hasNext, isFetching, isPending, error, next, previous } = model;

function formatTime(ms: number): string {
  return new Date(ms).toLocaleString(locale.value);
}
</script>

<template>
  <section class="external-incidents" aria-labelledby="external-alarm-heading">
    <header class="external-incidents__head">
      <div>
        <h2 id="external-alarm-heading">{{ t('External log incidents') }}</h2>
        <p>{{ t('Time range filters when external incidents opened.') }}</p>
      </div>
      <label class="external-incidents__filter">
        {{ t('Status') }}
        <select v-model="status">
          <option value="all">{{ t('All') }}</option>
          <option value="open">{{ t('Open') }}</option>
          <option value="closed">{{ t('Closed') }}</option>
        </select>
      </label>
    </header>

    <p v-if="isPending" class="external-incidents__notice" role="status">{{ t('loading…') }}</p>
    <p v-else-if="error" class="external-incidents__notice external-incidents__notice--error" role="alert">
      {{ t('External log incidents could not be read: {err}', { err: error }) }}
    </p>
    <p v-else-if="!incidents.length" class="external-incidents__notice" role="status">
      {{ t('No external log incidents match this time range and status.') }}
    </p>
    <div v-else class="external-incidents__table" :aria-busy="isFetching">
      <table>
        <thead>
          <tr>
            <th scope="col">{{ t('Rule') }}</th>
            <th scope="col">{{ t('Environment and group') }}</th>
            <th scope="col">{{ t('Severity') }}</th>
            <th scope="col">{{ t('Status') }}</th>
            <th scope="col">{{ t('Opened at') }}</th>
            <th scope="col">{{ t('Last seen') }}</th>
            <th scope="col">{{ t('Last evaluated') }}</th>
            <th scope="col">{{ t('Data quality') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="incident in incidents" :key="incident.id">
            <td>
              <RouterLink :to="{ name: 'log-incidents', params: { id: incident.id } }">{{ incident.ruleName }}</RouterLink>
              <span class="external-incidents__meta">{{ t('Version {version}', { version: incident.ruleVersion }) }}</span>
            </td>
            <td>
              {{ incident.environment }}
              <span v-for="(value, field) in incident.groupLabels" :key="field" class="external-incidents__meta">
                {{ field }}: {{ value }}
              </span>
            </td>
            <td><span class="sw-badge">{{ incident.severity }}</span></td>
            <td>
              {{ t(STATUS_LABELS[incident.status]) }}
              <span v-if="incident.ack" class="external-incidents__meta">{{ t('Acknowledged') }}</span>
            </td>
            <td>{{ formatTime(incident.openedAt) }}</td>
            <td>{{ formatTime(incident.lastSeenAt) }}</td>
            <td>{{ formatTime(incident.lastEvalEndMs) }}</td>
            <td>{{ t(QUALITY_LABELS[incident.dataQuality]) }}</td>
          </tr>
        </tbody>
      </table>
    </div>

    <nav v-if="hasNext || page > 1" class="external-incidents__pager" :aria-label="t('External log incidents')">
      <button type="button" :disabled="page <= 1 || isFetching" @click="previous">{{ t('Previous') }}</button>
      <span aria-live="polite">{{ t('Page {n}', { n: page }) }}</span>
      <button type="button" :disabled="!hasNext || isFetching" @click="next">{{ t('Next') }}</button>
    </nav>
  </section>
</template>

<style scoped>
.external-incidents {
  display: grid;
  gap: 10px;
  min-width: 0;
  margin-bottom: 20px;
  padding: 12px;
  border: 1px solid var(--sw-line);
  border-radius: 8px;
  background: var(--sw-bg-1);
  color: var(--sw-fg-0);
  font-size: 12px;
}
.external-incidents__head {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 8px 16px;
}
.external-incidents__head h2 { margin: 0; font-size: 14px; font-weight: 600; }
.external-incidents__head p { margin: 4px 0 0; color: var(--sw-fg-2); }
.external-incidents__filter { display: inline-flex; align-items: center; gap: 8px; color: var(--sw-fg-1); }
.external-incidents select, .external-incidents button {
  background: var(--sw-bg-1);
  border: 1px solid var(--sw-line-2);
  border-radius: 4px;
  color: var(--sw-fg-0);
  padding: 4px 8px;
  font: inherit;
}
.external-incidents button:not(:disabled), .external-incidents select { cursor: pointer; }
.external-incidents button:disabled { opacity: 0.5; }
.external-incidents__table { overflow-x: auto; }
.external-incidents table { width: 100%; border-collapse: collapse; text-align: start; }
.external-incidents td, .external-incidents th { padding: 6px 8px; border-bottom: 1px solid var(--sw-line); vertical-align: top; }
.external-incidents th { text-align: start; color: var(--sw-fg-1); font-weight: 600; }
.external-incidents a { color: var(--sw-accent-2); overflow-wrap: anywhere; }
.external-incidents__meta { display: block; color: var(--sw-fg-2); margin-top: 2px; overflow-wrap: anywhere; }
.external-incidents__notice { margin: 0; padding: 12px 0; color: var(--sw-fg-2); }
.external-incidents__notice--error { color: var(--sw-err); }
.external-incidents__pager { display: flex; align-items: center; justify-content: center; gap: 12px; }
</style>
