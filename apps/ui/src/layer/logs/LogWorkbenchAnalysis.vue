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
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type { EsLogAggregateResponse, EsLogField, EsLogPatternsResponse, EsLogQueryContext } from '@skywalking-horizon-ui/api-client';
import { bff } from '@/api/client';
import TimeChart from '@/components/charts/TimeChart.vue';
import Btn from '@/components/primitives/Btn.vue';
import { useLatestLogRead } from './useLatestLogRead';

const props = defineProps<{ context: EsLogQueryContext; fields: EsLogField[] }>();
const emit = defineEmits<{ 'load-fields': [] }>();
const { t, locale } = useI18n({ useScope: 'global' });
const groupBy = ref('');
const stats = useLatestLogRead<EsLogAggregateResponse>();
const patterns = useLatestLogRead<EsLogPatternsResponse>();
const { data: aggregate, pending: statsLoading, error: statsError } = stats;
const { data: sample, pending: patternsLoading, error: patternsError } = patterns;

watch(() => props.context, (context, previous) => {
  if (context.sourceId !== previous.sourceId) groupBy.value = '';
  stats.clear();
  patterns.clear();
}, { flush: 'sync' });
watch(groupBy, stats.clear);

function loadStats(): void {
  const request = { ...props.context, groupBy: groupBy.value || undefined };
  void stats.read((signal) => bff.logSearch.aggregate(request, signal));
}

function loadPatterns(): void {
  void patterns.read((signal) => bff.logSearch.patterns(props.context, signal));
}

const points = computed(() => {
  const data = aggregate.value;
  if (!data?.histogram.length) return [];
  const { histogram, intervalMs, window } = data;
  const counts = new Map(histogram.map(({ startMs, count }) => [startMs, count]));
  const first = Math.floor(window.startMs / intervalMs) * intervalMs;
  const formatter = new Intl.DateTimeFormat(locale.value, {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const length = Math.ceil((window.endMs - first) / intervalMs);
  return Array.from({ length }, (_, index) => {
    const startMs = first + index * intervalMs;
    return { startMs, label: formatter.format(Math.max(startMs, window.startMs)), count: counts.get(startMs) ?? 0 };
  });
});
</script>

<template>
  <div class="analysis">
    <section :aria-label="t('Statistics')" :aria-busy="statsLoading">
      <div class="tools">
        <strong>{{ t('Statistics') }}</strong>
        <label>
          {{ t('Group by') }}
          <select v-model="groupBy" @focus="emit('load-fields')">
            <option value="">{{ t('No grouping') }}</option>
            <option v-for="field in fields.filter((item) => item.aggregatable)" :key="field.name" :value="field.name">
              {{ field.name }}
            </option>
          </select>
        </label>
        <Btn size="sm" :disabled="statsLoading" @click="loadStats">{{ t('Load statistics') }}</Btn>
      </div>
      <p v-if="statsLoading" role="status">{{ t('Reading…') }}</p>
      <p v-else-if="statsError" class="error" role="alert">{{ statsError }}</p>
      <template v-else-if="aggregate">
        <p v-if="points.length === 0">{{ t('No matching logs in this window.') }}</p>
        <template v-else>
          <h3>{{ t('Log volume') }}</h3>
          <TimeChart
            :series="[{ label: t('Log volume'), data: points.map((point) => point.count) }]"
            :x-labels="points.map((point) => point.label)"
            :height="164"
            format="int"
          />
          <details>
            <summary>{{ t('Log volume') }}</summary>
            <table>
              <thead><tr><th scope="col">{{ t('Bucket start') }}</th><th scope="col">{{ t('Count') }}</th></tr></thead>
              <tbody><tr v-for="point in points" :key="point.startMs"><td>{{ point.label }}</td><td>{{ point.count }}</td></tr></tbody>
            </table>
          </details>
        </template>
        <template v-if="aggregate.terms">
          <table>
            <thead><tr><th scope="col">{{ aggregate.terms.field }}</th><th scope="col">{{ t('Count') }}</th></tr></thead>
            <tbody>
              <tr v-for="bucket in aggregate.terms.buckets" :key="String(bucket.value)"><td>{{ bucket.value }}</td><td>{{ bucket.count }}</td></tr>
            </tbody>
          </table>
          <p>{{ t('Other bucket count: {count}', { count: aggregate.terms.otherCount }) }}</p>
          <p v-if="aggregate.terms.countErrorUpperBound > 0">
            {{ t('Bucket count error up to {count}', { count: aggregate.terms.countErrorUpperBound }) }}
          </p>
        </template>
      </template>
    </section>
    <section :aria-label="t('Patterns')" :aria-busy="patternsLoading">
      <div class="tools">
        <strong>{{ t('Patterns') }}</strong>
        <Btn size="sm" :disabled="patternsLoading" @click="loadPatterns">{{ t('Load patterns') }}</Btn>
      </div>
      <p v-if="patternsLoading" role="status">{{ t('Reading…') }}</p>
      <p v-else-if="patternsError" class="error" role="alert">{{ patternsError }}</p>
      <template v-else-if="sample">
        <p>{{ t('Sampled {count} rows; {omitted} are not shown in the displayed patterns.', { count: sample.sampledRows, omitted: sample.unclassifiedRows }) }}</p>
        <p v-if="sample.isSampled">{{ t('This is a bounded sample, not all matching logs.') }}</p>
        <p v-if="sample.patterns.length === 0">{{ t('No patterns in the sampled logs.') }}</p>
        <table v-else>
          <thead><tr><th scope="col">{{ t('Patterns') }}</th><th scope="col">{{ t('Count') }}</th></tr></thead>
          <tbody><tr v-for="pattern in sample.patterns" :key="pattern.template"><td>{{ pattern.template }}</td><td>{{ pattern.count }}</td></tr></tbody>
        </table>
      </template>
    </section>
  </div>
</template>

<style scoped>
.analysis { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 405px), 1fr)); gap: 10px; margin-bottom: 10px; }
section { min-width: 0; padding: 8px; border: 1px solid var(--sw-line); border-radius: 6px; background: var(--sw-bg-1); }
.tools { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
strong, h3 { font-size: var(--sw-fs-base); }
label, p, summary, table { color: var(--sw-fg-2); font-size: var(--sw-fs-xs); }
label { display: flex; align-items: center; gap: 5px; }
select { max-width: 155px; color: var(--sw-fg-0); background: var(--sw-bg-2); border: 1px solid var(--sw-line-2); border-radius: 4px; }
.error { color: var(--sw-err); }
table { border-collapse: collapse; width: 100%; margin-top: 6px; table-layout: fixed; }
th, td { padding: 4px; text-align: left; border-bottom: 1px solid var(--sw-line); overflow-wrap: anywhere; }
th:last-child, td:last-child { text-align: right; width: 5rem; font-variant-numeric: tabular-nums; }
</style>
