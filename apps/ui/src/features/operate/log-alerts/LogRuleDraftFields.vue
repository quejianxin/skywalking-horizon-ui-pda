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
import type { LogRuleMetric, LogRuleOperator, LogRuleRecovery, LogRuleSpec } from '@skywalking-horizon-ui/api-client';
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { METRIC_LABELS, OPERATORS, SEVERITIES } from './labels';
import {
  MAX_AGGREGATE_FIELD, MAX_AGGREGATE_UNIT, MAX_CONSECUTIVE, MAX_DESCRIPTION_LENGTH, MAX_ENVIRONMENT_LENGTH, MAX_MIN_SAMPLE, MAX_NAME_LENGTH,
  MAX_QUERY_LENGTH, MAX_REPEAT_MINUTES, WINDOW_FIELDS,
} from './ruleDraft';

const { t } = useI18n();
const props = defineProps<{
  sources: readonly { id: string; name: string }[];
  channels: readonly { id: string }[];
  disabled: boolean;
  spec: LogRuleSpec;
}>();
const emit = defineEmits<{ patch: [value: Partial<LogRuleSpec>] }>();
const groups = defineModel<string>('groups', { required: true });
const sourceMissing = computed(() => props.spec.sourceId && !props.sources.some(({ id }) => id === props.spec.sourceId));
const channelMissing = computed(() => props.spec.notification?.channelId
  && !props.channels.some(({ id }) => id === props.spec.notification?.channelId));
const isRatio = computed(() => props.spec.condition.metric === 'ratio');
const isPercentile = computed(() => props.spec.condition.metric === 'p95');

const text = (event: Event) => (event.target as HTMLInputElement).value;
const number = (event: Event) => (event.target as HTMLInputElement).valueAsNumber;

function update(patch: Partial<LogRuleSpec>): void {
  emit('patch', patch);
}

function condition(patch: Partial<LogRuleSpec['condition']>): void {
  update({ condition: { ...props.spec.condition, ...patch } });
}

function changeMetric(event: Event): void {
  const metric = text(event) as LogRuleMetric;
  const leavesRatio = props.spec.condition.metric === 'ratio' && metric !== 'ratio';
  condition({ metric, ...(leavesRatio ? { denominatorQuery: '' } : {}) });
}

function aggregate(name: 'field' | 'unit', value: string): void {
  condition({ aggregation: { field: '', unit: '', ...props.spec.condition.aggregation, [name]: value } });
}

function recovery(patch: Partial<LogRuleRecovery>): void {
  if (props.spec.recovery) update({ recovery: { ...props.spec.recovery, ...patch } });
}

function toggleRecovery(): void {
  const { op, value } = props.spec.condition;
  const inverse: Record<LogRuleOperator, LogRuleOperator> = { gt: 'lte', gte: 'lt', lt: 'gte', lte: 'gt' };
  update({ recovery: props.spec.recovery ? null : { op: inverse[op], value, consecutive: 1 } });
}

function chooseChannel(event: Event): void {
  const channelId = text(event);
  update({ notification: channelId ? { channelId, repeatMinutes: props.spec.notification?.repeatMinutes ?? 60 } : null });
}

function setRepeat(event: Event): void {
  if (props.spec.notification) update({ notification: { ...props.spec.notification, repeatMinutes: number(event) } });
}

function threshold(value: number): number | '' {
  return Number.isFinite(value) ? value : '';
}
</script>

<template>
  <fieldset class="la-fields" :disabled="disabled">
    <label>{{ t('Rule name') }}
      <input class="sw-input" name="name" :value="spec.name" :maxlength="MAX_NAME_LENGTH" required @input="update({ name: text($event) })" />
    </label>
    <label>{{ t('Log source') }}
      <select class="sw-input" name="source" :value="spec.sourceId" required @change="update({ sourceId: text($event) })">
        <option value="" disabled>{{ t('Select a log source') }}</option>
        <option v-if="sourceMissing" :value="spec.sourceId" disabled>{{ spec.sourceId }} · {{ t('Unavailable') }}</option>
        <option v-for="source in sources" :key="source.id" :value="source.id">{{ source.name }}</option>
      </select>
    </label>
    <label>{{ t('Environment') }}
      <input class="sw-input" name="environment" :value="spec.environment" :maxlength="MAX_ENVIRONMENT_LENGTH" required @input="update({ environment: text($event) })" />
    </label>
    <label>{{ t('Severity') }}
      <select class="sw-input" :value="spec.severity" @change="update({ severity: text($event) as LogRuleSpec['severity'] })">
        <option v-for="severity in SEVERITIES" :key="severity">{{ severity }}</option>
      </select>
    </label>
    <label class="la-wide">{{ t('Description') }}
      <textarea class="sw-input" :value="spec.description" :maxlength="MAX_DESCRIPTION_LENGTH" rows="2" @input="update({ description: text($event) })" />
    </label>
    <label class="la-wide">{{ t('Log query (SLS syntax)') }}
      <textarea class="sw-input" name="query" :value="spec.query" :maxlength="MAX_QUERY_LENGTH" rows="2" @input="update({ query: text($event) })" />
      <small class="la-muted">{{ t('Leave the query empty to count all logs in the window.') }}</small>
    </label>
    <label class="la-wide">{{ t('Group fields (comma-separated)') }}
      <input v-model="groups" class="sw-input" name="groupBy" />
    </label>
    <h3 class="la-wide">{{ t('Evaluation window') }}</h3>
    <label v-for="(field, key) in WINDOW_FIELDS" :key="key">{{ t(field.label) }}
      <input class="sw-input" type="number" required :min="field.min" :max="field.max" :value="threshold(spec.window[key])"
        @input="update({ window: { ...spec.window, [key]: number($event) } })" />
    </label>
    <h3 class="la-wide">{{ t('Trigger condition') }}</h3>
    <label>{{ t('Metric') }}
      <select class="sw-input" name="metric" :value="spec.condition.metric" @change="changeMetric">
        <option v-for="(label, metric) in METRIC_LABELS" :key="metric" :value="metric">{{ t(label) }}</option>
      </select>
    </label>
    <template v-if="isPercentile">
      <label>{{ t('Numeric field') }}
        <input class="sw-input" name="aggregationField" :value="spec.condition.aggregation?.field" :maxlength="MAX_AGGREGATE_FIELD"
          required @input="aggregate('field', text($event))" />
      </label>
      <label>{{ t('Unit') }}
        <input class="sw-input" name="aggregationUnit" :value="spec.condition.aggregation?.unit" :maxlength="MAX_AGGREGATE_UNIT"
          required @input="aggregate('unit', text($event))" />
      </label>
    </template>
    <label>{{ t('Operator') }}
      <select class="sw-input" :value="spec.condition.op" @change="condition({ op: text($event) as LogRuleOperator })">
        <option v-for="(symbol, op) in OPERATORS" :key="op" :value="op">{{ symbol }}</option>
      </select>
    </label>
    <label>{{ isRatio ? t('Threshold (0–1)') : t('Threshold') }}
      <input class="sw-input" type="number" name="threshold" step="any" :min="isPercentile ? undefined : 0" :max="isRatio ? 1 : undefined" required
        :value="threshold(spec.condition.value)" @input="condition({ value: number($event) })" />
    </label>
    <label>{{ t('Consecutive windows') }}
      <input class="sw-input" type="number" min="1" :max="MAX_CONSECUTIVE" required :value="threshold(spec.condition.consecutive)"
        @input="condition({ consecutive: number($event) })" />
    </label>
    <label v-if="isRatio || isPercentile">{{ isRatio ? t('Minimum denominator sample') : t('Minimum numeric samples') }}
      <input class="sw-input" type="number" name="minSample" min="0" :max="MAX_MIN_SAMPLE" required :value="threshold(spec.condition.minSample)"
        @input="condition({ minSample: number($event) })" />
    </label>
    <label v-if="isRatio" class="la-wide">{{ t('Denominator query (SLS syntax)') }}
      <textarea class="sw-input" name="denominatorQuery" :value="spec.condition.denominatorQuery" :maxlength="MAX_QUERY_LENGTH"
        rows="2" @input="condition({ denominatorQuery: text($event) })" />
    </label>
    <label>{{ t('Empty window') }}
      <select class="sw-input" :value="spec.noData" @change="update({ noData: text($event) as LogRuleSpec['noData'] })">
        <option value="unknown">{{ t('Unknown') }}</option>
        <option value="alert">{{ t('Treat as a match') }}</option>
      </select>
    </label>
    <h3 class="la-wide">{{ t('Recovery condition') }}</h3>
    <label class="la-wide la-row">
      <input type="checkbox" :checked="spec.recovery !== null" @change="toggleRecovery" />{{ t('Use a custom recovery condition') }}
    </label>
    <template v-if="spec.recovery">
      <label>{{ t('Operator') }}
        <select class="sw-input" :value="spec.recovery.op" @change="recovery({ op: text($event) as LogRuleOperator })">
          <option v-for="(symbol, op) in OPERATORS" :key="op" :value="op">{{ symbol }}</option>
        </select>
      </label>
      <label>{{ isRatio ? t('Threshold (0–1)') : t('Threshold') }}
        <input class="sw-input" type="number" step="any" :min="isPercentile ? undefined : 0" :max="isRatio ? 1 : undefined" required
          :value="threshold(spec.recovery.value)" @input="recovery({ value: number($event) })" />
      </label>
      <label>{{ t('Consecutive windows') }}
        <input class="sw-input" type="number" min="1" :max="MAX_CONSECUTIVE" required :value="threshold(spec.recovery.consecutive)"
          @input="recovery({ consecutive: number($event) })" />
      </label>
    </template>
    <h3 class="la-wide">{{ t('Notifications') }}</h3>
    <label>{{ t('Notification channel') }}
      <select class="sw-input" name="channel" :value="spec.notification?.channelId ?? ''" @change="chooseChannel">
        <option value="">{{ t('No notifications') }}</option>
        <option v-if="channelMissing" :value="spec.notification?.channelId" disabled>
          {{ spec.notification?.channelId }} · {{ t('Unavailable') }}
        </option>
        <option v-for="channel in channels" :key="channel.id">{{ channel.id }}</option>
      </select>
    </label>
    <label v-if="spec.notification">{{ t('Repeat interval (min)') }}
      <input class="sw-input" type="number" min="1" :max="MAX_REPEAT_MINUTES" required
        :value="threshold(spec.notification.repeatMinutes)" @input="setRepeat" />
    </label>
  </fieldset>
</template>
