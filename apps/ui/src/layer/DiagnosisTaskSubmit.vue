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
import { newRequestId } from '@/utils/request-id';
import { onBeforeUnmount, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type { DiagnosisTaskSelection } from '@skywalking-horizon-ui/api-client';
import { BffApiError, bff } from '@/api/client';

const props = defineProps<{ selection: Exclude<DiagnosisTaskSelection, { mode: 'investigation' | 'incident' }> }>();
const { t } = useI18n();
const labels = { log: 'Analyze log only', joint: 'Analyze log and Trace', trace: 'Submit Trace diagnosis' } as const;
const outcome = ref<{ id: string } | { error: string } | null>(null);
const busy = ref(false);
let requestId: string | undefined;
let generation = 0;

function reset(): void {
  generation++;
  requestId = undefined;
  busy.value = false;
  outcome.value = null;
}
watch(() => JSON.stringify(props.selection), reset, { flush: 'sync' });
onBeforeUnmount(reset);

function errorLabel(error: unknown): string {
  if (!(error instanceof BffApiError)) return 'Could not submit diagnosis.';
  if (error.status === 422) return 'This log reference expired or cannot be linked. Search again.';
  if (error.status === 429) return 'The diagnosis queue is full. Try again later.';
  if (error.status === 403) return 'You no longer have permission to submit diagnosis.';
  return 'Could not submit diagnosis.';
}

async function submit(): Promise<void> {
  if (busy.value) return;
  const current = generation;
  busy.value = true;
  outcome.value = null;
  try {
    requestId ??= newRequestId();
    const task = await bff.diagnosisTasks.create({ ...props.selection, requestId });
    if (current === generation) outcome.value = { id: task.id };
  } catch (error) {
    if (current === generation) outcome.value = { error: errorLabel(error) };
  } finally {
    if (current === generation) busy.value = false;
  }
}
</script>

<template>
  <div class="diagnosis-submit" @click.stop>
    <RouterLink v-if="outcome && 'id' in outcome" :to="{ name: 'diagnosis-tasks', query: { task: outcome.id } }">
      {{ t('Open diagnosis task') }}
    </RouterLink>
    <button v-else type="button" class="sw-btn small" :disabled="busy" @click="submit">
      {{ busy ? t('Submitting diagnosis…') : t(labels[selection.mode]) }}
    </button>
    <span v-if="outcome && 'error' in outcome" role="alert">{{ t(outcome.error) }}</span>
  </div>
</template>

<style scoped>
.diagnosis-submit { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.diagnosis-submit a { color: var(--sw-accent); }
.diagnosis-submit [role=alert] { color: var(--sw-err); }
</style>
