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
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type { DiagnosisEventCheck, DiagnosisSqlCheck } from '@skywalking-horizon-ui/api-client';
import { bff } from '@/api/client';
import { useAuthStore } from '@/state/auth';
import { timestampLabel } from '@/utils/formatters';

const props = defineProps<{ taskId: string; traceId: string; hasEventContext: boolean }>();
const { t } = useI18n();
const auth = useAuthStore();
const canCheckEvent = computed(() => auth.hasVerb('collection:read'));
const eventId = ref('');
const event = ref<DiagnosisEventCheck | null>(null);
const sql = ref<DiagnosisSqlCheck | null>(null);
const pending = ref<'event' | 'sql' | null>(null);
const error = ref<string | null>(null);
const eventLabels = {
  'verified': 'The event belongs to this Trace within the task time range.',
  'outside-window': 'An event with this Trace ID was observed outside the task time range.',
  'not-in-scope': 'No matching event was returned within the authorized range.',
  'incomplete': 'The evidence scan did not complete; event existence is unknown.',
  'unavailable': 'The evidence intake service could not be read.',
} as const;
const sqlLabels = {
  'projection-verified': 'The SQL projection omits statement text and parameters.',
  'limited': 'The SQL projection omits raw values, but some source Spans could not be verified.',
  'missing': 'No SQL statement evidence was observed for this Trace.',
} as const;
let controller: AbortController | undefined;

function clearChecks(): void {
  controller?.abort();
  controller = undefined;
  event.value = null;
  sql.value = null;
  pending.value = null;
  error.value = null;
}

async function verify(kind: 'event' | 'sql'): Promise<void> {
  if (pending.value || (kind === 'event' && (!canCheckEvent.value || !props.hasEventContext))) return;
  clearChecks();
  const current = new AbortController();
  controller = current;
  pending.value = kind;
  try {
    if (kind === 'event') {
      const result = await bff.diagnosisTasks.verifyEvent(props.taskId, eventId.value.trim(), current.signal);
      if (!current.signal.aborted) event.value = result;
    } else {
      const result = await bff.diagnosisTasks.verifySql(props.taskId, props.traceId, current.signal);
      if (!current.signal.aborted) sql.value = result;
    }
  } catch {
    if (!current.signal.aborted) error.value = 'Could not check evidence. Confirm the identifier, permissions and available task evidence.';
  } finally {
    if (controller === current) pending.value = null;
  }
}

watch([() => auth.user, canCheckEvent, () => props.taskId], clearChecks, { flush: 'sync' });
onBeforeUnmount(clearChecks);
</script>

<template>
  <section class="sw-card diag-checks">
    <h3>{{ t('Evidence checks') }}</h3>
    <form v-if="canCheckEvent && hasEventContext" class="diag-checks__row" @submit.prevent="verify('event')">
      <label>{{ t('Event ID') }} <input v-model="eventId" class="sw-input" required maxlength="36" :disabled="!!pending" /></label>
      <button type="submit" class="sw-btn small" :disabled="!!pending">{{ t('Check event ownership') }}</button>
    </form>
    <p v-else-if="canCheckEvent">{{ t('Event checks require a matching Trace and a recorded time range.') }}</p>
    <p v-if="event">
      {{ t(eventLabels[event.status]) }}<template v-if="event.status === 'verified'"> · {{ event.eventType }} · {{ event.eventStatus }} · {{ timestampLabel(event.occurredAt) }}</template>
    </p>
    <div class="diag-checks__row">
      <code>{{ traceId }}</code>
      <button type="button" class="sw-btn small" :disabled="!!pending" @click="verify('sql')">{{ t('Check SQL redaction') }}</button>
    </div>
    <template v-if="sql">
      <p>{{ t(sqlLabels[sql.status]) }}</p>
      <p>{{ t('SQL Spans inspected: {total}; possible raw values in source tags: {suspect}.', { total: sql.sqlSpanCount, suspect: sql.possibleRawValueSpanCount }) }}</p>
      <p>{{ t('This check does not certify redaction in OAP or in the Agent.') }}</p>
      <p v-if="sql.spanRefs.length"><code>{{ sql.spanRefs.join(', ') }}</code></p>
    </template>
    <p v-if="pending" role="status">{{ t('Reading data…') }}</p>
    <p v-if="error" role="alert" class="diag-checks__error">{{ t(error) }}</p>
  </section>
</template>

<style scoped>
.diag-checks { display: grid; gap: 8px; padding: 12px; }
.diag-checks h3, .diag-checks p { margin: 0; }
.diag-checks__row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.diag-checks__error { color: var(--sw-err); }
</style>
