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
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { METRIC_LABELS, OPERATORS } from './labels';
import { WINDOW_FIELDS } from './ruleDraft';

const { t } = useI18n();
const props = defineProps<{ spec: LogRuleSpec; sourceName?: string; compareTo?: LogRuleSpec; activeSourceName?: string }>();
type SpecField = { label: string; value: string | number; identity?: string };
const specifics = computed(() => displayFields(props.spec, props.sourceName));
const changes = computed(() => {
  if (!props.compareTo) return [];
  const active = new Map(displayFields(props.compareTo, props.activeSourceName).map((field) => [field.label, field]));
  const selected = new Map(specifics.value.map((field) => [field.label, field]));
  return [...new Set([...selected.keys(), ...active.keys()])].flatMap((label) => {
    const before = active.get(label);
    const after = selected.get(label);
    if (before?.value === after?.value && before?.identity === after?.identity) return [];
    return [{ label, before: before?.identity ?? before?.value ?? '—', after: after?.identity ?? after?.value ?? '—' }];
  });
});

function displayFields(spec: LogRuleSpec, sourceName?: string): SpecField[] {
  const { condition, recovery, notification, window } = spec;
  return [
    { label: 'Rule name', value: spec.name },
    { label: 'Log source', value: sourceName ?? spec.sourceId, identity: spec.sourceId },
    { label: 'Environment', value: spec.environment },
    { label: 'Severity', value: spec.severity },
    { label: 'Group fields', value: spec.groupBy.join(', ') || t('Ungrouped') },
    ...Object.entries(WINDOW_FIELDS).map(([key, { label }]) => ({ label, value: window[key as keyof typeof window] })),
    { label: 'Trigger condition', value: `${t(METRIC_LABELS[condition.metric])} ${OPERATORS[condition.op]} ${condition.value}` },
    { label: 'Consecutive windows', value: condition.consecutive },
    ...(condition.metric === 'ratio' ? [
      { label: 'Minimum denominator sample', value: condition.minSample },
      { label: 'Denominator query (SLS syntax)', value: condition.denominatorQuery || t('All logs in the window') },
    ] : []),
    ...(condition.aggregation ? [
      { label: 'Numeric field', value: condition.aggregation.field },
      { label: 'Unit', value: condition.aggregation.unit },
      { label: 'Minimum numeric samples', value: condition.minSample },
    ] : []),
    { label: 'Empty window', value: t(spec.noData === 'alert' ? 'Treat as a match' : 'Unknown') },
    { label: 'Recovery condition', value: recovery ? `${OPERATORS[recovery.op]} ${recovery.value} · ${t('{count} consecutive windows', { count: recovery.consecutive })}` : t('Default recovery condition') },
    { label: 'Notification channel', value: notification?.channelId ?? t('No notifications') },
    ...(notification ? [{ label: 'Repeat interval (min)', value: notification.repeatMinutes }] : []),
    { label: 'Description', value: spec.description || '—' },
    { label: 'Log query (SLS syntax)', value: spec.query || t('All logs in the window') },
  ];
}
</script>

<template>
  <dl class="la-details">
    <div v-for="item in specifics" :key="item.label"><dt>{{ t(item.label) }}</dt><dd>{{ item.value }}</dd></div>
  </dl>
  <details v-if="compareTo" class="la-table">
    <summary>{{ t('Compare with active version') }}</summary>
    <p v-if="changes.length === 0">{{ t('No rule differences') }}</p>
    <table v-else class="sw-table">
      <thead><tr><th scope="col">{{ t('Field') }}</th><th scope="col">{{ t('Active rule') }}</th><th scope="col">{{ t('Selected rule version') }}</th></tr></thead>
      <tbody>
        <tr v-for="change in changes" :key="change.label">
          <th scope="row">{{ t(change.label) }}</th><td><code>{{ change.before }}</code></td><td><code>{{ change.after }}</code></td>
        </tr>
      </tbody>
    </table>
  </details>
</template>
