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
import { bff } from '@/api/client';
import { groupLabel, QUALITY_LABELS, RULE_READ, STATUS_LABELS, timestamp } from './labels';
import { useAuthStore } from '@/state/auth';
import { useAlertCursor, useAlertRead } from './useAlertRead';

const { t } = useI18n();
const auth = useAuthStore();
const props = defineProps<{ ruleId: string }>();
const { after, next, previous } = useAlertCursor();
const { data, pending, error, reload } = useAlertRead(() => {
  if (!auth.hasVerb(RULE_READ)) return null;
  const { ruleId } = props;
  const cursor = after.value;
  return (signal) => bff.logRules.evaluations(ruleId, { after: cursor }, signal);
});
</script>

<template>
  <section class="log-alerts sw-card la-panel">
    <header class="la-row la-between">
      <h2>{{ t('Evaluation history') }}</h2>
      <div class="la-row">
        <button type="button" class="sw-btn" :disabled="!after || pending" @click="previous">{{ t('Previous') }}</button>
        <button type="button" class="sw-btn" :disabled="!data?.nextCursor || pending" @click="data?.nextCursor && next(data.nextCursor)">{{ t('Next') }}</button>
        <button type="button" class="sw-btn" :disabled="pending" @click="reload">{{ t('Refresh') }}</button>
      </div>
    </header>
    <p v-if="pending" role="status">{{ t('Reading data…') }}</p>
    <p v-else-if="error" class="la-error" role="alert">{{ t(error) }}</p>
    <p v-else-if="data?.evaluations.length === 0" class="la-muted">{{ t('No evaluations recorded.') }}</p>
    <div v-else-if="data" class="la-table">
      <table class="sw-table">
        <thead><tr>
          <th>{{ t('Window end') }}</th><th>{{ t('Version') }}</th><th>{{ t('Group') }}</th><th>{{ t('Status') }}</th>
          <th>{{ t('Value') }}</th><th>{{ t('Sample count') }}</th><th>{{ t('Denominator') }}</th><th>{{ t('Data quality') }}</th><th>{{ t('Note') }}</th>
        </tr></thead>
        <tbody>
          <tr v-for="row in data.evaluations" :key="`${row.version}/${row.evalEndMs}/${row.groupKey}`">
            <td>{{ timestamp(row.evalEndMs) }}</td><td>{{ row.version }}</td><td>{{ groupLabel(row.groupLabels) || t('Ungrouped') }}</td>
            <td>{{ t(STATUS_LABELS[row.status]) }}</td><td>{{ row.value ?? '—' }}</td><td>{{ row.sampleCount }}</td>
            <td>{{ row.denominator ?? '—' }}</td><td>{{ t(QUALITY_LABELS[row.dataQuality]) }}</td><td>{{ row.note || '—' }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>
