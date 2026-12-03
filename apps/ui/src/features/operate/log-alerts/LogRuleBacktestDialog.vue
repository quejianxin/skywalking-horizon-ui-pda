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
import { computed, shallowRef, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import type { LogRuleBacktestRequest } from '@skywalking-horizon-ui/api-client';
import { bff } from '@/api/client';
import DateTimeField from '@/components/primitives/DateTimeField.vue';
import Modal from '@/components/primitives/Modal.vue';
import { useAuthStore } from '@/state/auth';
import { EXTERNAL_LOGS_READ, groupLabel, MINUTE_MS, RULE_WRITE, timestamp, WEEK_MS } from './labels';
import { useAlertRead } from './useAlertRead';

const props = defineProps<{ ruleId: string; version?: number }>();
const emit = defineEmits<{ close: [] }>();
const { t } = useI18n();
const auth = useAuthStore();
const HOUR_MS = 60 * MINUTE_MS;
const now = Date.now();
const from = ref(timestamp(now - HOUR_MS).slice(0, 16).replace(' ', 'T'));
const to = ref(timestamp(now).slice(0, 16).replace(' ', 'T'));
const submitted = shallowRef<LogRuleBacktestRequest | null>(null);
const invalid = ref(false);
const versionLabel = computed(() => props.version === undefined ? t('Saved draft') : t('Version {version}', { version: props.version }));
const { data, pending, error } = useAlertRead(() => {
  if (!auth.hasVerb(RULE_WRITE) || !auth.hasVerb(EXTERNAL_LOGS_READ) || !submitted.value) return null;
  const request = submitted.value;
  return (signal) => bff.logRules.test(props.ruleId, request, signal);
});

function submit(): void {
  const fromMs = Date.parse(from.value);
  const toMs = Date.parse(to.value);
  invalid.value = !Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs >= toMs || toMs - fromMs > WEEK_MS;
  submitted.value = invalid.value ? null : { fromMs, toMs, version: props.version };
}
</script>

<template>
  <Modal open :title="t('Backtest rule')" width="min(680px, 95vw)" @close="emit('close')">
    <div class="log-alerts">
      <p>{{ versionLabel }} · {{ t('Backtests use historical logs and do not send notifications.') }}</p>
      <form class="log-alerts" @submit.prevent="submit">
        <div class="la-fields">
          <div class="la-field"><span>{{ t('From (local time)') }}</span><DateTimeField v-model="from" :aria-label="t('From (local time)')" :invalid="invalid" /></div>
          <div class="la-field"><span>{{ t('To (local time)') }}</span><DateTimeField v-model="to" :aria-label="t('To (local time)')" :invalid="invalid" /></div>
        </div>
        <p v-if="invalid" role="alert" class="la-error">{{ t('Pick a start and end time in order, no more than seven days apart.') }}</p>
        <div class="la-row"><button type="submit" class="sw-btn is-primary" :disabled="pending">{{ t('Run backtest') }}</button></div>
      </form>
      <p v-if="pending" role="status">{{ t('Reading data…') }}</p>
      <p v-else-if="error" role="alert" class="la-error">{{ t(error) }}</p>
      <template v-else-if="data">
        <dl class="la-details">
          <div><dt>{{ t('From (local time)') }}</dt><dd>{{ timestamp(data.fromMs) }}</dd></div>
          <div><dt>{{ t('To (local time)') }}</dt><dd>{{ timestamp(data.toMs) }}</dd></div>
          <div><dt>{{ t('Evaluated windows') }}</dt><dd>{{ data.windows }}</dd></div>
          <div><dt>{{ t('Matching windows') }}</dt><dd>{{ data.matchedWindows }}</dd></div>
          <div><dt>{{ t('Estimated incidents') }}</dt><dd>{{ data.estimatedIncidents }}</dd></div>
          <div><dt>{{ t('Estimated notifications') }}</dt><dd>{{ data.estimatedNotifications }}</dd></div>
        </dl>
        <ul v-if="data.warnings.length" role="status"><li v-for="(warning, index) in data.warnings" :key="index">{{ warning }}</li></ul>
        <div v-if="data.samples.length" class="sw-card la-table">
          <table class="sw-table">
            <thead><tr><th>{{ t('Window end') }}</th><th>{{ t('Group') }}</th><th>{{ t('Value') }}</th><th>{{ t('Sample count') }}</th></tr></thead>
            <tbody><tr v-for="(sample, index) in data.samples" :key="index">
              <td>{{ timestamp(sample.evalEndMs) }}</td><td>{{ groupLabel(sample.groupLabels) || t('Ungrouped') }}</td>
              <td>{{ sample.value ?? '—' }}</td><td>{{ sample.sampleCount }}</td>
            </tr></tbody>
          </table>
        </div>
      </template>
    </div>
  </Modal>
</template>
