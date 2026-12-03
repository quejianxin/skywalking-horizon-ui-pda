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
import type { LogRuleDetail } from '@skywalking-horizon-ui/api-client';
import { ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { bff } from '@/api/client';
import Modal from '@/components/primitives/Modal.vue';
import { MAX_NOTE_LENGTH } from './labels';
import { useAlertAction } from './useAlertAction';

const COPY = {
  publish: { title: 'Publish draft', body: 'Publishing starts evaluation of the saved draft and closes any open incidents from the previous version.' },
  enable: { title: 'Enable rule', body: 'Evaluation will resume using the current published version.' },
  disable: { title: 'Disable rule', body: 'Evaluation will stop. Existing incident history is kept.' },
  remove: { title: 'Delete rule', body: 'Permanently delete this rule and its evaluations? Rules with incident history cannot be deleted.' },
} as const;
const props = defineProps<{ detail: LogRuleDetail; command: keyof typeof COPY }>();
const emit = defineEmits<{ close: []; committed: []; removed: [] }>();
const { t } = useI18n();
const { error, busy, run } = useAlertAction();
const note = ref('');
const { draftHash, summary: { id } } = props.detail;

function submit(): void {
  if (props.command === 'remove') {
    void run(() => bff.logRules.remove(id, draftHash), () => emit('removed'));
    return;
  }
  const api = bff.logRules;
  const { command } = props;
  void run(() => command === 'publish'
    ? api.publish(id, { note: note.value.trim(), expectedDraftHash: draftHash })
    : api[command](id), () => emit('committed'));
}
</script>

<template>
  <Modal open :title="t(COPY[command].title)" :dismissable="!busy" @close="emit('close')">
    <form class="log-alerts" @submit.prevent="submit">
      <p>{{ t(COPY[command].body) }}</p>
      <label v-if="command === 'publish'" class="la-field">{{ t('Publication note (optional)') }}
        <textarea v-model="note" class="sw-input" :maxlength="MAX_NOTE_LENGTH" :disabled="busy" rows="2" />
      </label>
      <p v-if="error" role="alert" class="la-error">{{ t(error) }}</p>
      <div class="la-row">
        <button type="submit" class="sw-btn" :class="command === 'remove' ? 'is-danger' : 'is-primary'" :disabled="busy">
          {{ t(COPY[command].title) }}
        </button>
        <button type="button" class="sw-btn" :disabled="busy" @click="emit('close')">{{ t('Cancel') }}</button>
        <span v-if="busy" role="status">{{ t('Saving…') }}</span>
      </div>
    </form>
  </Modal>
</template>
