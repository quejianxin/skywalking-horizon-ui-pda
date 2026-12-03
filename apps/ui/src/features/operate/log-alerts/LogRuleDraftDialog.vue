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
import { ref, shallowRef } from 'vue';
import { useI18n } from 'vue-i18n';
import Modal from '@/components/primitives/Modal.vue';
import { bff } from '@/api/client';
import LogRuleDraftFields from './LogRuleDraftFields.vue';
import { draftRequest, validateDraft } from './ruleDraft';
import { useAlertAction } from './useAlertAction';

const { t } = useI18n();
const props = defineProps<{
  edit?: { id: string; expectedDraftHash: string };
  fromVersion?: number;
  initial: LogRuleSpec;
  sources: readonly { id: string; name: string }[];
  channels: readonly { id: string }[];
}>();
const emit = defineEmits<{ close: []; saved: [id: string] }>();
const spec = shallowRef(props.initial);
const groups = ref(props.initial.groupBy.join(', '));
const invalid = ref<string | null>(null);
const { busy, error, run } = useAlertAction();

function applyPatch(patch: Partial<LogRuleSpec>): void {
  spec.value = { ...spec.value, ...patch };
}

function save(): void {
  const groupBy = groups.value.split(/[,，]/).map((field) => field.trim()).filter(Boolean);
  const input = draftRequest({ ...spec.value, groupBy });
  invalid.value = validateDraft(input);
  if (invalid.value) return;
  const edit = props.edit;
  void run(() => edit ? bff.logRules.update(edit.id, input, edit.expectedDraftHash) : bff.logRules.create(input), (detail) => emit('saved', detail.summary.id));
}
</script>

<template>
  <Modal open :title="edit ? t('Edit draft') : t('New log rule')" width="min(760px, 95vw)" :dismissable="!busy" @close="emit('close')">
    <form class="log-alerts" @submit.prevent="save">
      <p v-if="fromVersion !== undefined" role="note">
        {{ t('Saving replaces the current draft with version {version}. The active rule does not change until you publish.', { version: fromVersion }) }}
      </p>
      <LogRuleDraftFields :spec="spec" v-model:groups="groups" @patch="applyPatch" :disabled="busy" :sources="sources" :channels="channels" />
      <p v-if="invalid || error" class="la-error" role="alert">{{ t(invalid || error || '') }}</p>
      <div class="la-row">
        <button type="submit" class="sw-btn is-primary" :disabled="busy">{{ t('Save draft') }}</button>
        <button type="button" class="sw-btn" :disabled="busy" @click="emit('close')">{{ t('Cancel') }}</button>
        <span v-if="busy" role="status">{{ t('Saving…') }}</span>
      </div>
    </form>
  </Modal>
</template>
