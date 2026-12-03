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
import type { EsLogFieldsResponse, EsLogQueryFilter } from '@skywalking-horizon-ui/api-client';
import Btn from '@/components/primitives/Btn.vue';

const props = defineProps<{ data?: EsLogFieldsResponse; pending: boolean; error: string; sourceId: string }>();
const filters = defineModel<EsLogQueryFilter[]>({ required: true });
const emit = defineEmits<{ load: [] }>();
const { t } = useI18n({ useScope: 'global' });
const field = ref('');
const op = ref<EsLogQueryFilter['op']>('eq');
const text = ref('');
const selected = computed(() => props.data?.fields.find(({ name }) => name === field.value));
const MAX_FILTERS = 10;
watch(() => props.sourceId, () => { field.value = ''; text.value = ''; });
watch(field, () => { op.value = selected.value?.aggregatable ? 'eq' : 'exists'; });

function open(event: Event): void {
  if ((event.target as HTMLDetailsElement).open) emit('load');
}

function valueForField(): string | number | boolean | undefined {
  if (!selected.value?.aggregatable || !text.value.trim()) return undefined;
  const type = selected.value.types[0];
  if (type === 'boolean') return text.value === 'true' ? true : text.value === 'false' ? false : undefined;
  if (type === 'keyword' || type === 'constant_keyword' || type === 'ip') return text.value;
  // 数字保持原样交给 ES 解释，避免 JavaScript 把长整型 ID 舍入成另一个 ID。
  return /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text.value) ? text.value : undefined;
}

const next = computed<EsLogQueryFilter | null>(() => {
  if (!selected.value || filters.value.length >= MAX_FILTERS) return null;
  if (op.value === 'exists') return { field: field.value, op: 'exists' };
  const value = valueForField();
  return value === undefined ? null : { field: field.value, op: op.value, value };
});

function add(): void {
  if (next.value) filters.value = [...filters.value, next.value];
}

function remove(index: number): void {
  filters.value = filters.value.filter((_value, i) => i !== index);
}
</script>

<template>
  <ul v-if="filters.length" class="chips">
    <li v-for="(condition, index) in filters" :key="index">
      <button type="button" :title="t('Remove condition')" :aria-label="t('Remove condition')" @click="remove(index)">
        {{ condition.field }} {{ condition.op === 'exists' ? t('Exists') : condition.op === 'eq' ? '=' : '≠' }}
        <template v-if="condition.op !== 'exists'">{{ condition.value }}</template> ×
      </button>
    </li>
  </ul>
  <details class="indexed" @toggle="open">
    <summary>{{ t('Indexed fields') }}</summary>
    <p v-if="pending" role="status">{{ t('Reading…') }}</p>
    <p v-else-if="error" class="error" role="alert">{{ error }}</p>
    <template v-else-if="data">
      <p v-if="data.truncated">{{ t('Field list is limited.') }}</p>
      <div class="controls">
        <select v-model="field" :aria-label="t('Indexed field')">
          <option value="" disabled>{{ t('Indexed field') }}</option>
          <option v-for="item in data.fields.filter((candidate) => candidate.searchable)" :key="item.name" :value="item.name">
            {{ item.name }} ({{ item.types.join(' / ') }})
          </option>
        </select>
        <select v-model="op" :disabled="!selected" :aria-label="t('Add condition')">
          <option value="eq" :disabled="!selected?.aggregatable">{{ t('Equals') }}</option>
          <option value="neq" :disabled="!selected?.aggregatable">{{ t('Does not equal') }}</option>
          <option value="exists">{{ t('Exists') }}</option>
        </select>
        <input v-if="op !== 'exists'" v-model="text" :disabled="!selected" :aria-label="t('Value')" maxlength="512" />
        <Btn size="sm" :disabled="!next" @click="add">{{ t('Add condition') }}</Btn>
      </div>
    </template>
  </details>
</template>

<style scoped>
.indexed { margin: 0 0 8px; padding: 6px 8px; border: 1px solid var(--sw-line); border-radius: 6px; background: var(--sw-bg-1); }
summary { cursor: pointer; }
summary, p { color: var(--sw-fg-2); font-size: var(--sw-fs-xs); }
.error { color: var(--sw-err); }
.controls, .chips { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
.controls { margin-top: 6px; }
.chips { margin: 0 0 6px; padding: 0; list-style: none; }
.chips button { cursor: pointer; overflow-wrap: anywhere; }
select, input, .chips button { color: var(--sw-fg-0); background: var(--sw-bg-2); border: 1px solid var(--sw-line-2); padding: 3px 5px; border-radius: 4px; max-width: 240px; }
</style>
