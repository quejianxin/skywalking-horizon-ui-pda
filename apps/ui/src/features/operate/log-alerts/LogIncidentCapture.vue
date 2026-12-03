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
import type { IncidentCaptureReadout } from '@skywalking-horizon-ui/api-client';
import { bff } from '@/api/client';
import { timestamp } from './labels';
import { useAlertRead } from './useAlertRead';

const props = defineProps<{ id: string }>();
const { t } = useI18n();
const { data, pending, error, reload } = useAlertRead(() => {
  const { id } = props;
  return (signal) => bff.logRules.capture(id, signal);
});

function state(readout: IncidentCaptureReadout | null): string {
  if (readout === null) return t('Waiting for capture');
  if (readout.status === 'unavailable') return t('Could not retain evidence from the log source.');
  if (readout.status === 'skipped') {
    return t(readout.reason === 'rule_inactive' ? 'The rule version is no longer active.' : 'The log source configuration changed.');
  }
  return readout.relation === 'gte'
    ? t('At least {count} matching logs', { count: readout.matches })
    : t('Matching logs: {count}', { count: readout.matches });
}
</script>

<template>
  <section class="log-alerts sw-card la-panel la-capture" :aria-label="t('Incident evidence capture')">
    <header class="la-row la-between">
      <h2>{{ t('Incident evidence capture') }}</h2>
      <button type="button" class="sw-btn" :disabled="pending" @click="reload">{{ t('Refresh') }}</button>
    </header>
    <p v-if="pending" role="status">{{ t('Reading data…') }}</p>
    <p v-else-if="error" role="alert" class="la-error">{{ t(error) }}</p>
    <template v-else-if="data">
      <p v-if="!data.enabled" class="la-muted">{{ t('New evidence capture is disabled.') }}</p>
      <p v-if="!data.capture" class="la-muted">{{ t('No retained evidence is available for this incident.') }}</p>
      <template v-else>
        <dl class="la-details">
          <div><dt>{{ t('Last evaluation') }}</dt><dd>{{ timestamp(data.capture.trigger.evalEndMs) }}</dd></div>
          <div><dt>{{ t('Value') }}</dt><dd>{{ data.capture.trigger.value ?? '—' }}</dd></div>
          <div><dt>{{ t('Sample count') }}</dt><dd>{{ data.capture.trigger.sampleCount ?? '—' }}</dd></div>
          <div><dt>{{ t('Evidence expires at') }}</dt><dd>{{ timestamp(data.capture.expiresAtMs) }}</dd></div>
        </dl>
        <div v-for="window in data.capture.windows" :key="window.phase" class="la-capture__window">
          <h3>{{ t(window.phase === 'pre' ? 'Before the incident' : 'After the incident') }}</h3>
          <p>{{ t('From {start} until {end}, excluding the end', { start: timestamp(window.startMs), end: timestamp(window.endMs) }) }}</p>
          <p>{{ state(window.readout) }}</p>
          <p v-if="!window.readout" class="la-muted">{{ t('Eligible at {time}', { time: timestamp(window.dueAtMs) }) }}</p>
          <p v-else class="la-muted">{{ t('Recorded at {time}', { time: timestamp(window.capturedAtMs) }) }}</p>
          <details v-if="window.readout?.status === 'saved' && window.readout.samples.length">
            <summary>{{ t('Sample fingerprints') }}</summary>
            <p class="la-muted">{{ t('Fingerprints are not log IDs. Log text is not retained.') }}</p>
            <ul><li v-for="sample in window.readout.samples" :key="sample.fingerprint">
              <code>{{ sample.fingerprint }}</code> · {{ timestamp(sample.atMs) }}
            </li></ul>
          </details>
        </div>
        <p class="la-muted">{{ t('Profiling was not started: this rule has no verified OAP target.') }}</p>
      </template>
    </template>
  </section>
</template>

<style scoped>
.la-capture__window { display: grid; gap: 4px; }
.la-capture__window h3, .la-capture__window p { margin: 0; }
.la-capture__window code { overflow-wrap: anywhere; }
</style>
