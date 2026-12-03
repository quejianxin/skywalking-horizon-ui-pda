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
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import Modal from '@/components/primitives/Modal.vue';
import { bff } from '@/api/client';
import { MAX_NOTE_LENGTH, MINUTE_MS, WEEK_MS } from './labels';
import { useAlertAction } from './useAlertAction';

const props = defineProps<{ id: string; action: 'ack' | 'silence' }>();
const emit = defineEmits<{ close: []; changed: [] }>();
const { t } = useI18n();
const { error, busy, run } = useAlertAction();
const note = ref('');
const minutes = ref<number | string>(60);
const maxMinutes = WEEK_MS / MINUTE_MS;
const invalid = ref(false);
const title = computed(() => t(props.action === 'ack' ? 'Acknowledge incident' : 'Silence notifications'));

function submit(): void {
  const { id, action } = props;
  const committed = () => emit('changed');
  if (action === 'ack') {
    void run(() => bff.logRules.ack(id, note.value.trim()), committed);
    return;
  }
  const length = Number(minutes.value);
  invalid.value = !Number.isInteger(length) || length < 1 || length > maxMinutes;
  if (invalid.value) return;
  const untilMs = Date.now() + length * MINUTE_MS;
  void run(() => bff.logRules.silence(id, untilMs), committed);
}
</script>

<template>
  <Modal open :title="title" :dismissable="!busy" @close="emit('close')">
    <form class="log-alerts" @submit.prevent="submit">
      <p>{{ action === 'ack' ? t('Acknowledging suppresses further reminders. It does not close the incident.') : t('Silencing pauses notifications without changing the incident status.') }}</p>
      <label v-if="action === 'ack'" class="la-field">{{ t('Acknowledgment note (optional)') }}
        <textarea v-model="note" class="sw-input" name="note" :maxlength="MAX_NOTE_LENGTH" :disabled="busy" rows="3" />
      </label>
      <label v-else class="la-field">{{ t('Silence duration (min)') }}
        <input v-model.number="minutes" class="sw-input" name="minutes" type="number" min="1" :max="maxMinutes" :disabled="busy" required />
      </label>
      <p v-if="invalid" role="alert" class="la-error">{{ t('Enter a silence duration between one minute and seven days.') }}</p>
      <p v-else-if="error" role="alert" class="la-error">{{ t(error) }}</p>
      <div class="la-row">
        <button type="submit" class="sw-btn is-primary" :disabled="busy">{{ title }}</button>
        <button type="button" class="sw-btn" :disabled="busy" @click="emit('close')">{{ t('Cancel') }}</button>
        <span v-if="busy" role="status">{{ t('Saving…') }}</span>
      </div>
    </form>
  </Modal>
</template>
