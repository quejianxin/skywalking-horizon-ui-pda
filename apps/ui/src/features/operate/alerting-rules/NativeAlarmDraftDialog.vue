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
import { copyText } from '@/utils/clipboard';
import { buildNativeAlarmYaml, hasUnsupportedAlarmVariable, type NativeAlarmDraft } from './nativeAlarmDraft';

const props = defineProps<{ ruleIds: readonly string[] }>();
const emit = defineEmits<{ close: [] }>();
const { t } = useI18n();
const draft = ref<NativeAlarmDraft>({ ruleId: '', expression: '', period: '10', silence: '10', message: '' });
const copied = ref<boolean>();
const attempted = ref(false);
const conflict = computed(() => props.ruleIds.includes(draft.value.ruleId.trim()));
const badVariable = computed(() => hasUnsupportedAlarmVariable(draft.value.message));
const yaml = computed(() => buildNativeAlarmYaml(draft.value, props.ruleIds));
const updateField = (key: keyof NativeAlarmDraft, event: Event) => {
  draft.value = { ...draft.value, [key]: (event.target as HTMLInputElement | HTMLTextAreaElement).value };
  copied.value = undefined;
};

async function copyRule(): Promise<void> {
  attempted.value = true;
  if (!yaml.value) return;
  const value = yaml.value;
  const result = await copyText(value);
  if (yaml.value === value) copied.value = result;
}
</script>

<template>
  <Modal open :title="t('New native alert rule draft')" width="min(680px, 95vw)" @close="emit('close')">
    <form class="native-rule" @submit.prevent="copyRule">
      <i18n-t keypath="Paste the indented entry under rules in {file}. This draft does not publish or validate MQE on OAP." tag="p">
        <template #file><code>alarm-settings.yml</code></template>
      </i18n-t>
      <label>{{ t('Native rule ID (ends with _rule)') }}
        <input class="sw-input" :value="draft.ruleId" required maxlength="95" spellcheck="false" @input="updateField('ruleId', $event)" />
      </label>
      <label>{{ t('MQE expression') }}
        <textarea class="sw-input" :value="draft.expression" required maxlength="2000" rows="2" spellcheck="false" @input="updateField('expression', $event)" />
      </label>
      <div class="native-rule__row">
        <label>{{ t('Evaluation window (min)') }}
          <input class="sw-input" type="number" min="1" max="1440" required :value="draft.period" @input="updateField('period', $event)" />
        </label>
        <label>{{ t('Silence duration (min)') }}
          <input class="sw-input" type="number" min="0" max="1440" required :value="draft.silence" @input="updateField('silence', $event)" />
        </label>
      </div>
      <label>{{ t('Message') }}
        <textarea class="sw-input" :value="draft.message" required maxlength="2000" rows="2" @input="updateField('message', $event)" />
      </label>
      <p v-if="conflict" role="alert">{{ t('OAP already lists this rule ID.') }}</p>
      <i18n-t v-else-if="badVariable" keypath="In messages, OAP only supports {nameVar} and {idVar}." tag="p" role="alert">
        <template #nameVar><code v-pre>{name}</code></template>
        <template #idVar><code v-pre>{id}</code></template>
      </i18n-t>
      <p v-else-if="attempted && !yaml" role="alert">{{ t('Check the rule ID, expression, minutes and message.') }}</p>
      <label v-if="yaml">{{ t('YAML preview (not deployed)') }}
        <textarea class="sw-input native-rule__yaml" :value="yaml" rows="6" readonly spellcheck="false" />
      </label>
      <p v-if="copied === true" role="status">{{ t('Copied') }}</p>
      <p v-if="copied === false" role="alert">{{ t('Select and copy the YAML from the preview.') }}</p>
      <div class="native-rule__row">
        <button class="sw-btn is-primary" type="submit">{{ t('Copy YAML') }}</button>
        <button class="sw-btn" type="button" @click="emit('close')">{{ t('Close') }}</button>
      </div>
    </form>
  </Modal>
</template>

<style scoped>
.native-rule { display: grid; gap: 10px; }
.native-rule p { margin: 0; color: var(--sw-fg-2); }
.native-rule label { display: grid; gap: 4px; min-width: 0; }
.native-rule__row { display: flex; flex-wrap: wrap; gap: 12px; }
.native-rule__yaml { font-family: var(--sw-font-mono); }
</style>
