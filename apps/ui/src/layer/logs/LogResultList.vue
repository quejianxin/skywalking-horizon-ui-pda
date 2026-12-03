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
import { computed, shallowRef, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import Btn from '@/components/primitives/Btn.vue';
import type { EsLogRow } from '@/api/client';
import LogDetailPopout from '@/render/widgets/LogDetailPopout.vue';
import LogOpenModeToggle from '@/render/widgets/LogOpenModeToggle.vue';
import LogStreamPanel from '@/render/widgets/LogStreamPanel.vue';
import type { IndexedLogDisplayRow } from '@/render/widgets/logContent';
import LogDiagnosisActions from './LogDiagnosisActions.vue';

const props = defineProps<{ logs: EsLogRow[]; canReadTraces: boolean }>();
const emit = defineEmits<{ 'open-trace': [traceId: string, atMs: number | null]; 'open-context': [row: EsLogRow] }>();
const { t } = useI18n({ useScope: 'global' });

/** `_id` 可以在不同索引重复；索引元数据缺失时只保证本页的行键唯一。 */
function rowKey(row: EsLogRow, position: number): string {
  return JSON.stringify(row.index ? [row.index, row.id] : [null, row.id, position]);
}

const rows = computed<IndexedLogDisplayRow[]>(() => props.logs.map((row, position) => ({
  key: rowKey(row, position),
  timestamp: row.timestamp,
  level: row.level,
  serviceName: row.service,
  traceId: row.traceId,
  content: row.message,
  diagnosisRef: row.diagnosisRef,
  fields: Object.entries(row.fields).map(([key, value]) => ({
    key,
    value: typeof value === 'string' ? value : JSON.stringify(value),
  })),
})));

const selected = shallowRef<{ row: IndexedLogDisplayRow; key: string } | null>(null);
watch(rows, () => { selected.value = null; });
const selectableRows = computed(() => new Map(props.logs.map((row, position) => [rowKey(row, position), row])));
const contextRow = computed(() => {
  if (!selected.value) return null;
  const row = selectableRows.value.get(selected.value.key);
  return row?.index && row.timestamp !== null ? row : null;
});

function openContext(): void {
  if (!contextRow.value) return;
  emit('open-context', contextRow.value);
  selected.value = null;
}

function openTrace({ traceId, ts }: { traceId: string; ts: number | null }): void {
  if (props.canReadTraces) emit('open-trace', traceId, ts);
}
</script>

<template>
  <p v-if="rows.length === 0" class="lr-empty">{{ t('No logs match this query in the window.') }}</p>
  <template v-else>
    <div class="lr-toolbar"><LogOpenModeToggle /></div>
    <LogStreamPanel
      :rows="rows"
      :selected-key="selected?.key"
      :trace-links="canReadTraces"
      @open="selected = $event"
      @jump-trace="openTrace"
    >
      <template #actions="{ row }">
        <LogDiagnosisActions v-if="row.diagnosisRef" :reference="row.diagnosisRef" :trace-id="row.traceId" />
      </template>
    </LogStreamPanel>
    <LogDetailPopout
      :row="selected?.row ?? null"
      :trace-link="canReadTraces"
      @close="selected = null"
      @jump-trace="openTrace"
    >
      <template #actions="{ row }">
        <Btn v-if="contextRow" size="sm" @click="openContext">{{ t('Log context') }}</Btn>
        <LogDiagnosisActions v-if="row.diagnosisRef" :reference="row.diagnosisRef" :trace-id="row.traceId" />
      </template>
    </LogDetailPopout>
  </template>
</template>

<style scoped>
.lr-toolbar { display: flex; justify-content: flex-end; margin-bottom: 6px; }
.lr-empty { margin: 0; padding: 18px 14px; color: var(--sw-fg-2); font-size: var(--sw-fs-base); }
</style>
