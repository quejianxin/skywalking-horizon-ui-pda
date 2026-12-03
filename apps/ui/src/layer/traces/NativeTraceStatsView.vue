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
import type { NativeSpan } from '@skywalking-horizon-ui/api-client';
import Icon from '@/components/icons/Icon.vue';
import { componentIconOrNull } from '@/layer/service-map/useTopologyIcons';
import { buildServiceColors, fmtMs, serviceColorFrom } from '@/render/widgets/traceDetailShared';
import { useRevealHighlighted } from '@/render/widgets/useServiceFocus';
import { analyzeNativeTraceTiming, type TimingIssue } from './nativeTraceTiming';
import { groupNativeTraceStats, type StatSortKey } from './nativeTraceStats';

const { t } = useI18n({ useScope: 'global' });
const props = defineProps<{ spans: NativeSpan[]; focusService?: string | null }>();

const colors = computed(() => buildServiceColors(props.spans));
function serviceColor(service: string): string { return serviceColorFrom(colors.value, service); }
const tableEl = ref<HTMLTableElement | null>(null);
useRevealHighlighted(tableEl, () => props.focusService);

const sortKey = ref<StatSortKey>('inclusive');
const sortDirection = ref<'ascending' | 'descending'>('descending');
function toggleSort(key: StatSortKey): void {
  sortDirection.value = sortKey.value === key && sortDirection.value === 'descending' ? 'ascending' : 'descending';
  sortKey.value = key;
}

const timing = computed(() => analyzeNativeTraceTiming(props.spans));
const path = computed(() => timing.value.criticalPath);
const groups = computed(() => groupNativeTraceStats(timing.value.rows, path.value?.byIndex));
const hasAsync = computed(() => groups.value.some((row) => row.issues.includes('async')));
const stats = computed(() => {
  const key = sortKey.value;
  const direction = sortDirection.value === 'ascending' ? 1 : -1;
  return [...groups.value].sort((a, b) => {
    if (a[key] === null) return b[key] === null ? 0 : 1;
    if (b[key] === null) return -1;
    return (a[key] - b[key]) * direction;
  });
});

const columns = computed<readonly { key: StatSortKey; label: string }[]>(() => [
  { key: 'inclusive', label: t('Inclusive time') },
  { key: 'avg', label: t('Avg') },
  { key: 'max', label: t('Max') },
  { key: 'exclusive', label: t('Exclusive time') },
  { key: 'overlap', label: t('Parallel overlap') },
  { key: 'async', label: t('Async span time') },
  { key: 'critical', label: t('Critical path time') },
]);
const issues = computed<Record<TimingIssue, string>>(() => ({
  async: t('Cross-thread reference'),
  crossClock: t('Cross-process clock alignment unknown'),
  clockOrder: t('Raw cross-process clock order reversed'),
  invalidTime: t('Invalid or out-of-bounds time'),
  unresolvedParent: t('Unresolved Span relationship'),
}));

const expanded = ref<string | null>(null);
watch(() => props.spans, () => { expanded.value = null; });
function toggleGroup(key: string): void { expanded.value = expanded.value === key ? null : key; }
</script>

<template>
  <div v-if="stats.length === 0" class="tr-empty">{{ t('no span data') }}</div>
  <section v-else class="native-trace-stats">
    <div class="timing-summary">
      <strong v-if="!path">{{ t('Critical path not proven from the returned spans.') }}</strong>
      <strong v-else-if="path.unresolvedMs > 0">
        {{ t('Observed critical path: {known} attributed, {unresolved} unresolved in overlapping branches.', {
          known: fmtMs(path.knownMs), unresolved: fmtMs(path.unresolvedMs),
        }) }}
      </strong>
      <strong v-else>{{ t('Observed critical path: {time}', { time: fmtMs(path.knownMs) }) }}</strong>
      <p>{{ t('Totals sum Span durations, not Trace latency. Avg and Max use inclusive time.') }}</p>
      <p>{{ t('Exclusive time subtracts the union of synchronous child intervals in the same segment; it is not CPU time.') }}</p>
      <p v-if="hasAsync">{{ t('Async span time is the observed duration of a Span with a cross-thread reference, not queue or wait time.') }}</p>
    </div>
    <div class="table-scroll">
      <table ref="tableEl" class="tr-table">
        <thead>
          <tr>
            <th scope="col">{{ t('Span name') }}</th>
            <th scope="col">{{ t('Service') }}</th>
            <th scope="col">{{ t('Components') }}</th>
            <th scope="col" class="num">{{ t('Count') }}</th>
            <th
              v-for="column in columns"
              :key="column.key"
              scope="col"
              class="num"
              :aria-sort="sortKey === column.key ? sortDirection : undefined"
            >
              <button class="table-button" :class="{ active: sortKey === column.key }" type="button" @click="toggleSort(column.key)">
                {{ column.label }}
                <span aria-hidden="true">{{ sortKey !== column.key ? '↕' : sortDirection === 'ascending' ? '↑' : '↓' }}</span>
              </button>
            </th>
          </tr>
        </thead>
        <tbody>
          <template v-for="row in stats" :key="row.key">
            <tr
              class="stat-group"
              :class="{ 'svc-hl': row.service === focusService }"
              :style="row.service === focusService ? { '--svc-hl': serviceColor(row.service) } : undefined"
            >
              <th scope="row" class="endpoint-col">
                <button class="table-button mono" type="button" :aria-expanded="expanded === row.key" :title="row.name" @click="toggleGroup(row.key)">
                  <span aria-hidden="true">{{ expanded === row.key ? '▾' : '▸' }}</span>
                  {{ row.name }}
                </button>
                <ul v-if="row.issues.length" class="timing-issues">
                  <li v-for="issue in row.issues" :key="issue">{{ issues[issue] }}</li>
                </ul>
              </th>
              <td class="mono" :style="{ color: serviceColor(row.service) }" :title="row.service">
                <span class="svc-swatch" :style="{ background: serviceColor(row.service) }" />{{ row.service }}
              </td>
              <td>
                <span v-if="row.components.length === 0" class="dim">—</span>
                <span v-else class="stat-comp-stack">
                  <span v-for="component in row.components" :key="component.name" class="stat-comp"
                    :title="t('{name} · {count}', { name: component.name, count: component.count })">
                    <img v-if="componentIconOrNull(component.name)" class="comp-icon" :src="componentIconOrNull(component.name) ?? ''" :alt="component.name" />
                    <Icon v-else name="svc" :size="16" />
                    <span class="mono dim">×{{ component.count }}</span>
                  </span>
                </span>
              </td>
              <td class="num mono">{{ row.spans.length }}</td>
              <td v-for="column in columns" :key="column.key" class="num mono">{{ fmtMs(row[column.key]) }}</td>
            </tr>
            <tr v-if="expanded === row.key" class="stat-details">
              <td :colspan="columns.length + 4">
                <table class="tr-table span-timings">
                  <thead>
                    <tr>
                      <th scope="col">{{ t('Segment ID') }}</th>
                      <th scope="col">{{ t('Span ID') }}</th>
                      <th scope="col" class="num">{{ t('Inclusive time') }}</th>
                      <th scope="col" class="num">{{ t('Exclusive time') }}</th>
                      <th scope="col" class="num">{{ t('Parallel overlap') }}</th>
                      <th scope="col" class="num">{{ t('Async span time') }}</th>
                      <th scope="col" class="num">{{ t('Critical path time') }}</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr v-for="entry in row.spans" :key="entry.position">
                      <td class="mono">
                        {{ entry.span.segmentId }}
                        <ul v-if="entry.issues.size" class="timing-issues">
                          <li v-for="issue in entry.issues" :key="issue">{{ issues[issue] }}</li>
                        </ul>
                      </td>
                      <td class="mono">{{ entry.span.spanId }}</td>
                      <td class="num mono">{{ fmtMs(entry.inclusiveMs) }}</td>
                      <td class="num mono">{{ fmtMs(entry.exclusiveMs) }}</td>
                      <td class="num mono">{{ fmtMs(entry.overlapMs) }}</td>
                      <td class="num mono">{{ fmtMs(entry.asyncMs) }}</td>
                      <td class="num mono">{{ fmtMs(entry.criticalMs) }}</td>
                    </tr>
                  </tbody>
                </table>
              </td>
            </tr>
          </template>
        </tbody>
      </table>
    </div>
  </section>
</template>

<style scoped>
.tr-empty { padding: 24px; text-align: center; color: var(--sw-fg-3); font-size: 11.5px; }
.timing-summary { padding: 8px 12px; font-size: 11.5px; color: var(--sw-fg-2); border-bottom: 1px solid var(--sw-line); }
.timing-summary strong { color: var(--sw-fg-0); }
.timing-summary p { margin: 4px 0 0; }
.timing-issues { display: flex; gap: 4px 8px; flex-wrap: wrap; margin: 4px 0 0; padding: 0; list-style: none; }
.timing-issues li { font: 10.5px var(--sw-sans); color: var(--sw-warn); }
.table-scroll { overflow-x: auto; }
.tr-table { width: 100%; border-collapse: collapse; font-size: 11.5px; }
.tr-table th, .tr-table td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--sw-line); white-space: nowrap; }
.tr-table thead th { color: var(--sw-fg-3); font-size: 9.5px; text-transform: uppercase; letter-spacing: 0.06em; }
.tr-table .num { text-align: right; }
.tr-table .endpoint-col { min-width: 10rem; white-space: normal; }
.endpoint-col .table-button { overflow-wrap: anywhere; }
.tr-table .svc-hl { background: color-mix(in srgb, var(--svc-hl) 18%, transparent); }
.tr-table .stat-details > td { padding: 0 8px 8px 20px; background: var(--sw-bg-1); }
.stat-group:hover { background: var(--sw-bg-2); }
.table-button { border: 0; padding: 0; background: none; color: inherit; font: inherit; text-align: inherit; text-transform: inherit; letter-spacing: inherit; cursor: pointer; }
.table-button:hover { color: var(--sw-fg-0); }
.table-button.active { color: var(--sw-accent); }
.table-button:focus-visible { outline: 1px solid var(--sw-accent); outline-offset: 2px; }
.mono { font-family: var(--sw-mono); }
.table-button.mono { font-family: var(--sw-mono); }
.dim { color: var(--sw-fg-3); }
.svc-swatch { display: inline-block; vertical-align: middle; width: 8px; height: 8px; border-radius: 2px; margin-right: 4px; }
.comp-icon { width: 16px; height: 16px; object-fit: contain; }
.stat-comp-stack, .stat-comp { display: inline-flex; align-items: center; }
.stat-comp-stack { gap: 8px; }
.stat-comp { gap: 3px; }
</style>
