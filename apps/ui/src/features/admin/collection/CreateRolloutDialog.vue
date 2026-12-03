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
import type { RolloutCreate } from '@/api/scopes/collection';
import Btn from '@/components/primitives/Btn.vue';
import Modal from '@/components/primitives/Modal.vue';
import { MAX_ROLLOUT_TARGETS } from './useCollection';

const props = defineProps<{ working: boolean; error: string }>();
const emit = defineEmits<{ close: []; create: [input: RolloutCreate] }>();
const { t } = useI18n();
type TargetDraft = { key: number; agentId: string; previousStableVersion: string };
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const AGENT = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;
let nextKey = 0;
function newTarget(): TargetDraft {
  return { key: nextKey++, agentId: '', previousStableVersion: '' };
}
const targetVersion = ref('');
const rows = ref<TargetDraft[]>([newTarget()]);
const invalid = ref(false);

function update(target: TargetDraft, field: 'agentId' | 'previousStableVersion', event: Event): void {
  const value = (event.target as HTMLInputElement).value;
  rows.value = rows.value.map((row) => row.key === target.key ? { ...row, [field]: value } : row);
}

function submit(): void {
  if (props.working) return;
  const version = targetVersion.value.trim();
  const targets = rows.value.map(({ agentId, previousStableVersion }) => ({
    agentId: agentId.trim(), previousStableVersion: previousStableVersion.trim() || undefined,
  }));
  invalid.value = !VERSION.test(version) || new Set(targets.map(({ agentId }) => agentId)).size !== targets.length
    || targets.some((row) => !AGENT.test(row.agentId) || (row.previousStableVersion !== undefined && !VERSION.test(row.previousStableVersion)));
  if (!invalid.value) emit('create', { targetVersion: version, targets });
}
</script>

<template>
  <Modal open :title="t('Create release record')" width="720px" :dismissable="!working" @close="emit('close')">
    <form id="collection-create-form" class="collect-form" @submit.prevent="submit">
      <p>{{ t('This creates a Horizon record only. No configuration is sent to an Agent.') }}</p>
      <label>{{ t('Target version') }}<input v-model="targetVersion" required maxlength="64" :disabled="working" /></label>
      <p>{{ t('Leave the previous stable version blank to use the last recorded version, if known.') }}</p>
      <div v-for="row in rows" :key="row.key" class="collect-form__row">
        <label>{{ t('Agent ID') }}<input :value="row.agentId" required maxlength="128" :disabled="working" @input="update(row, 'agentId', $event)" /></label>
        <label>{{ t('Previous stable version') }}<input :value="row.previousStableVersion" maxlength="64" :disabled="working" @input="update(row, 'previousStableVersion', $event)" /></label>
        <Btn size="sm" :disabled="working || rows.length === 1" @click="rows = rows.filter((item) => item.key !== row.key)">{{ t('Remove') }}</Btn>
      </div>
      <Btn size="sm" :disabled="working || rows.length >= MAX_ROLLOUT_TARGETS" @click="rows = [...rows, newTarget()]">{{ t('Add target Agent') }}</Btn>
      <p v-if="invalid" role="alert">{{ t('Enter a valid version and unique Agent IDs.') }}</p>
      <p v-else-if="error" role="alert">{{ t(error) }}</p>
    </form>
    <template #footer>
      <Btn :disabled="working" @click="emit('close')">{{ t('Cancel') }}</Btn>
      <Btn kind="primary" type="submit" form="collection-create-form" :disabled="working">{{ t('Create release record') }}</Btn>
    </template>
  </Modal>
</template>

<style scoped>
.collect-form, .collect-form label { display: grid; gap: 8px; }
.collect-form { justify-items: start; }
.collect-form__row { display: flex; flex-wrap: wrap; align-items: end; gap: 8px; }
.collect-form p { margin: 0 0 4px; }
.collect-form input {
  min-width: 0;
  padding: 6px;
  background: var(--sw-bg-0);
  color: var(--sw-fg-0);
  border: 1px solid var(--sw-line-2);
  border-radius: var(--rr-radius-md);
  font-family: var(--sw-mono);
}
</style>
