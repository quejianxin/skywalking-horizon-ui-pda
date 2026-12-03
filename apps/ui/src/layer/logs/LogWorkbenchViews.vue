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
import { ref } from 'vue';
import { useI18n } from 'vue-i18n';
import type { SavedEsLogQuery, SavedEsLogViewList } from '@skywalking-horizon-ui/api-client';
import { bff, describeApiError } from '@/api/client';
import Btn from '@/components/primitives/Btn.vue';
import { useLatestLogRead } from './useLatestLogRead';

const props = defineProps<{ current: SavedEsLogQuery | null }>();
const emit = defineEmits<{ load: [query: SavedEsLogQuery] }>();
const { t } = useI18n({ useScope: 'global' });
const name = ref('');
const selectedId = ref('');
const writing = ref(false);
const writeError = ref('');
const { data: saved, pending, error, read, clear } = useLatestLogRead<SavedEsLogViewList>();

function open(event: Event): void {
  if ((event.target as HTMLDetailsElement).open) void read((signal) => bff.logSearch.views(signal));
  else clear();
}

async function write(operation: () => Promise<void>): Promise<void> {
  if (writing.value) return;
  writing.value = true;
  writeError.value = '';
  try {
    await operation();
  } catch (err) {
    writeError.value = describeApiError(err);
  } finally {
    writing.value = false;
  }
}

function save(): void {
  const query = props.current;
  const label = name.value.trim();
  if (!query || !label || !saved.value?.writable) return;
  void write(async () => {
    const view = await bff.logSearch.saveView({ name: label, query });
    if (saved.value) saved.value = { ...saved.value, views: [view, ...saved.value.views] };
    selectedId.value = view.id;
    name.value = '';
  });
}

function remove(): void {
  const id = selectedId.value;
  if (!id || !saved.value?.writable) return;
  void write(async () => {
    await bff.logSearch.deleteView(id);
    if (saved.value) saved.value = { ...saved.value, views: saved.value.views.filter((view) => view.id !== id) };
    selectedId.value = '';
  });
}

function load(): void {
  const view = saved.value?.views.find(({ id }) => id === selectedId.value);
  if (view) emit('load', view.query);
}
</script>

<template>
  <details class="saved" @toggle="open">
    <summary>{{ t('Saved queries') }}</summary>
    <p v-if="pending" role="status">{{ t('Reading…') }}</p>
    <p v-else-if="error" class="error" role="alert">{{ error }}</p>
    <p v-else-if="saved && !saved.writable">{{ t('Saved queries are unavailable on this server.') }}</p>
    <template v-else-if="saved">
      <div v-if="saved.views.length" class="controls">
        <select v-model="selectedId" :aria-label="t('Saved queries')">
          <option value="" disabled>{{ t('Saved queries') }}</option>
          <option v-for="view in saved.views" :key="view.id" :value="view.id">{{ view.name }}</option>
        </select>
        <Btn size="sm" :disabled="!selectedId || writing" @click="load">{{ t('Load') }}</Btn>
        <Btn size="sm" :disabled="!selectedId || writing" @click="remove">{{ t('Delete') }}</Btn>
      </div>
      <p v-else>{{ t('No saved queries yet.') }}</p>
      <form class="controls" @submit.prevent="save">
        <label>{{ t('Query name') }} <input v-model="name" maxlength="100" /></label>
        <Btn size="sm" type="submit" :disabled="!current || !name.trim() || writing">{{ t('Save query') }}</Btn>
      </form>
    </template>
    <p v-if="writeError" class="error" role="alert">{{ writeError }}</p>
  </details>
</template>

<style scoped>
.saved { margin: 0 0 10px; padding: 6px 8px; border: 1px solid var(--sw-line); border-radius: 6px; background: var(--sw-bg-1); }
summary { cursor: pointer; }
p, label, summary { color: var(--sw-fg-2); font-size: var(--sw-fs-xs); }
.error { color: var(--sw-err); }
.controls { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
select, input { color: var(--sw-fg-0); background: var(--sw-bg-2); border: 1px solid var(--sw-line-2); padding: 3px 5px; border-radius: 4px; max-width: 240px; }
</style>
