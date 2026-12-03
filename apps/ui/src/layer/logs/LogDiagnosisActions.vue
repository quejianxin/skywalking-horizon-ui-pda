<!--
 * Licensed to the Apache Software Foundation (ASF) under one or more
 * contributor license agreements.  See the NOTICE file distributed with
 * this work for additional information regarding copyright ownership.
 * The ASF licenses this file to You under the Apache License, Version 2.0
 * (the "License"); you may not use this file except in compliance with
 * the License.  You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 -->
<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useAuthStore } from '@/state/auth';
import DiagnosisTaskSubmit from '@/layer/DiagnosisTaskSubmit.vue';

const props = defineProps<{ reference?: string; traceId?: string | null }>();
const auth = useAuthStore();
const { t } = useI18n();
const isLogAiRequested = ref(false);
const analysis = computed(() => isLogAiRequested.value ? 'log-ai' as const : undefined);
watch(() => props.reference, () => { isLogAiRequested.value = false; }, { flush: 'sync' });
const canSubmit = computed(() => Boolean(props.reference) && auth.hasVerb('logs:read')
  && auth.hasVerb('diagnosis-task:read') && auth.hasVerb('diagnosis-task:write'));
const canJoin = computed(() => Boolean(props.traceId) && auth.hasVerb('traces:read') && auth.hasVerb('diagnosis:read'));
</script>

<template>
  <div v-if="reference && canSubmit" class="log-diagnosis-actions">
    <label :title="t('Only candidate check IDs are sent to an approved model; no raw logs or Trace IDs.')">
      <input v-model="isLogAiRequested" type="checkbox" /> {{ t('Use AI for log analysis') }}
    </label>
    <DiagnosisTaskSubmit :key="`log:${reference}`" :selection="{ mode: 'log', logRef: reference, analysis }" />
    <DiagnosisTaskSubmit v-if="canJoin" :key="`joint:${reference}`" :selection="{ mode: 'joint', logRef: reference, analysis }" />
  </div>
</template>

<style scoped>
.log-diagnosis-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; padding: 6px 0; }
</style>
