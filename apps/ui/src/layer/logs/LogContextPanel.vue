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
import { computed, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type { EsLogContextRequest, EsLogContextResult, EsLogField } from '@skywalking-horizon-ui/api-client';
import { bff } from '@/api/client';
import Btn from '@/components/primitives/Btn.vue';
import { useLatestLogRead } from './useLatestLogRead';

const props = defineProps<{ request: EsLogContextRequest; fields: EsLogField[] }>();
const emit = defineEmits<{ close: []; 'load-fields': [] }>();
const { t } = useI18n({ useScope: 'global' });
const field = ref('');
const panel = ref<HTMLElement | null>(null);
const keywords = computed(() => props.fields.filter(({ searchable, types }) => searchable && types.length === 1 &&
  (types[0] === 'keyword' || types[0] === 'constant_keyword')));
const { data, pending, error, read } = useLatestLogRead<EsLogContextResult>();

watch([() => props.request, field], () => {
  const request = { ...props.request, field: field.value || undefined };
  void read((signal) => bff.logSearch.context(request, signal));
}, { immediate: true, flush: 'sync' });
onMounted(() => panel.value?.focus());

const sections = computed(() => data.value?.status === 'ok' ? [
  { title: t('Earlier logs'), rows: data.value.before, empty: t('No earlier logs') },
  { title: t('Selected log'), rows: [data.value.anchor], empty: '' },
  { title: t('Later logs'), rows: data.value.after, empty: t('No later logs') },
] : []);
</script>

<template>
  <section ref="panel" class="context" tabindex="-1" :aria-label="t('Log context')" :aria-busy="pending">
    <header>
      <strong>{{ t('Log context') }}</strong>
      <label>{{ t('Context key') }}
        <select v-model="field" @focus="emit('load-fields')">
          <option value="">{{ t('Configured Trace ID') }}</option>
          <option v-for="keyword in keywords" :key="keyword.name" :value="keyword.name">{{ keyword.name }}</option>
        </select>
      </label>
      <Btn size="sm" @click="emit('close')">{{ t('Close') }}</Btn>
    </header>
    <p v-if="pending" role="status">{{ t('Reading…') }}</p>
    <p v-else-if="error" class="error" role="alert">{{ error }}</p>
    <p v-else-if="data?.status === 'missing'">{{ t('Selected log no longer exists in this datasource.') }}</p>
    <p v-else-if="data?.status === 'unsupported'">{{ t('No exact keyword value is available for this log.') }}</p>
    <template v-else-if="data?.status === 'ok'">
      <p>{{ t('Same index and exact {field} value, within {minutes} minutes before and after the selected log.', { field: data.match.field, minutes: data.match.radiusMs / 60_000 }) }}</p>
      <p v-if="data.hasMore">{{ t('More context exists than is displayed.') }}</p>
      <div v-for="{ title, rows, empty } in sections" :key="title" class="group">
        <h3>{{ title }}</h3>
        <p v-if="!rows.length">{{ empty }}</p>
        <ol v-else>
          <li v-for="row in rows" :key="row.id">
            <time v-if="row.timestamp !== null">{{ new Date(row.timestamp).toLocaleString() }}</time>
            <pre>{{ row.message }}</pre>
          </li>
        </ol>
      </div>
    </template>
  </section>
</template>

<style scoped>
.context { margin-bottom: 8px; border: 1px solid var(--sw-line); border-radius: 6px; background: var(--sw-bg-1); padding: 8px; }
header { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
strong, h3 { font-size: var(--sw-fs-base); }
h3 { margin: 5px 0; }
label, p, li { color: var(--sw-fg-2); font-size: var(--sw-fs-xs); }
select { max-width: 155px; color: var(--sw-fg-0); background: var(--sw-bg-2); border: 1px solid var(--sw-line-2); border-radius: 4px; }
.group { padding-top: 4px; border-top: 1px solid var(--sw-line); }
.group p { margin: 6px 0; }
.error { color: var(--sw-err); }
ol { padding: 0; margin: 4px 0; list-style: none; }
li { display: grid; grid-template-columns: minmax(90px, 150px) minmax(0, 1fr); gap: 6px; margin-bottom: 4px; }
pre { margin: 0; max-height: 8rem; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; font-family: var(--rr-font-mono); }
</style>
