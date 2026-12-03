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
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { bff } from '@/api/client';
import { useAuthStore } from '@/state/auth';
import Pill from '@/components/primitives/Pill.vue';
import { EXTERNAL_LOGS_READ, groupLabel, INCIDENT_ACK, INCIDENT_READ, QUALITY_LABELS, RULE_READ, STATUS_LABELS, timestamp } from './labels';
import { useAlertRead } from './useAlertRead';
import LogIncidentActionDialog from './LogIncidentActionDialog.vue';
import LogIncidentCapture from './LogIncidentCapture.vue';
import LogIncidentInvestigation from './LogIncidentInvestigation.vue';

const props = defineProps<{ id: string }>();
const { t } = useI18n();
const auth = useAuthStore();
const { data, pending, error, reload } = useAlertRead(() => {
  const { id } = props;
  return auth.hasVerb(INCIDENT_READ) ? (signal) => bff.logRules.incident(id, signal) : null;
});
const incident = computed(() => data.value?.incident);
const canAct = computed(() => incident.value?.closedAt === null && auth.hasVerb(INCIDENT_ACK));
const canReadRule = computed(() => auth.hasVerb(RULE_READ));
const canReadCapture = computed(() => auth.hasVerb('logs:read') && auth.hasVerb(EXTERNAL_LOGS_READ));
const canReadInvestigation = computed(() => canReadCapture.value && canReadRule.value && auth.hasVerb('diagnosis-task:read')
  && data.value?.hasFired === true);
const dialog = ref<'ack' | 'silence' | null>(null);

function refresh(): void {
  dialog.value = null;
  reload();
}
</script>

<template>
  <div class="log-alerts">
    <p v-if="pending" role="status">{{ t('Reading data…') }}</p>
    <p v-else-if="error" role="alert" class="la-error">{{ t(error) }}</p>
    <template v-else-if="incident && data">
      <section class="log-alerts sw-card la-panel">
        <header class="la-row la-between">
          <div class="la-row">
            <h2>{{ incident.ruleName }}</h2>
            <Pill>{{ incident.severity }}</Pill>
            <Pill :tone="incident.status === 'FIRING' ? 'err' : 'dim'">{{ t(STATUS_LABELS[incident.status]) }}</Pill>
          </div>
          <div class="la-row">
            <button v-if="canAct && !incident.ack" type="button" class="sw-btn" @click="dialog = 'ack'">{{ t('Acknowledge incident') }}</button>
            <button v-if="canAct" type="button" class="sw-btn" @click="dialog = 'silence'">{{ t('Silence notifications') }}</button>
            <button type="button" class="sw-btn" @click="refresh">{{ t('Refresh') }}</button>
          </div>
        </header>
        <dl class="la-details">
          <div><dt>{{ t('Environment') }}</dt><dd>{{ incident.environment }}</dd></div>
          <div><dt>{{ t('Group') }}</dt><dd>{{ groupLabel(incident.groupLabels) || t('Ungrouped') }}</dd></div>
          <div><dt>{{ t('Rule version') }}</dt><dd>
            <RouterLink v-if="canReadRule" :to="{ name: 'log-rules', params: { id: incident.ruleId }, query: { version: incident.ruleVersion } }">
              {{ t('Version {version}', { version: incident.ruleVersion }) }}
            </RouterLink>
            <span v-else>{{ incident.ruleVersion }}</span>
          </dd></div>
          <div><dt>{{ t('Opened at') }}</dt><dd>{{ timestamp(incident.openedAt) }}</dd></div>
          <div><dt>{{ t('Last seen') }}</dt><dd>{{ timestamp(incident.lastSeenAt) }}</dd></div>
          <div><dt>{{ t('Closed at') }}</dt><dd>{{ timestamp(incident.closedAt) }}</dd></div>
          <div><dt>{{ t('Last evaluation') }}</dt><dd>{{ timestamp(incident.lastEvalEndMs) }}</dd></div>
          <div><dt>{{ t('Value') }}</dt><dd>{{ incident.value ?? '—' }}</dd></div>
          <div><dt>{{ t('Sample count') }}</dt><dd>{{ incident.sampleCount }}</dd></div>
          <div><dt>{{ t('Data quality') }}</dt><dd>{{ t(QUALITY_LABELS[incident.dataQuality]) }}</dd></div>
          <div><dt>{{ t('Silence expiry') }}</dt><dd>{{ timestamp(incident.silenceUntilMs) }}</dd></div>
          <div><dt>{{ t('Acknowledged by') }}</dt><dd>{{ incident.ack ? `${incident.ack.actor} · ${timestamp(incident.ack.atMs)}` : '—' }}</dd></div>
          <div v-if="incident.ack?.note"><dt>{{ t('Acknowledgment note') }}</dt><dd>{{ incident.ack.note }}</dd></div>
        </dl>
      </section>
      <section class="log-alerts sw-card la-panel">
        <h2>{{ t('Incident timeline') }}</h2>
        <p v-if="!data.transitions.length" class="la-muted">{{ t('No incident transitions recorded.') }}</p>
        <div v-else class="la-table">
          <table class="sw-table">
            <thead><tr><th>{{ t('Time') }}</th><th>{{ t('Status change') }}</th><th>{{ t('Value') }}</th><th>{{ t('Note') }}</th></tr></thead>
            <tbody><tr v-for="(entry, index) in data.transitions" :key="index">
              <td>{{ timestamp(entry.atMs) }}</td><td>{{ t(STATUS_LABELS[entry.type]) }}</td>
              <td>{{ entry.value ?? '—' }}</td><td>{{ entry.note || '—' }}</td>
            </tr></tbody>
          </table>
        </div>
      </section>
      <LogIncidentCapture v-if="canReadCapture" :id="id" />
      <LogIncidentInvestigation v-if="canReadInvestigation" :id="id" />
      <LogIncidentActionDialog v-if="canAct && dialog" :id="id" :action="dialog" @close="dialog = null" @changed="refresh" />
    </template>
    <button v-if="error" type="button" class="sw-btn" @click="refresh">{{ t('Retry') }}</button>
  </div>
</template>
