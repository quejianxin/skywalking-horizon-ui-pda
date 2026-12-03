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
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type { DiagnosisFeedback, DiagnosisTask } from '@skywalking-horizon-ui/api-client';
import { BffApiError, bff } from '@/api/client';
import Modal from '@/components/primitives/Modal.vue';
import DiagnosisEvidenceChecks from './DiagnosisEvidenceChecks.vue';
import DiagnosisInvestigationReport from './DiagnosisInvestigationReport.vue';
import { useAuthStore } from '@/state/auth';
import { timestampLabel } from '@/utils/formatters';

const props = defineProps<{ id: string }>();
const emit = defineEmits<{ close: [] }>();
const { t } = useI18n();
const auth = useAuthStore();
const task = shallowRef<DiagnosisTask | null>(null);
const loading = ref(false);
const error = ref<string | null>(null);
const saving = ref(false);
const feedback = ref<DiagnosisFeedback>('helpful');
const mayWrite = computed(() => task.value?.status === 'completed' && auth.hasVerb('diagnosis-task:write'));
const mayCancel = computed(() => isPending(task.value) && auth.hasVerb('diagnosis-task:write'));
const statuses = { queued: 'Queued', running: 'Running', completed: 'Completed', failed: 'Failed', canceled: 'Canceled' } as const;
const feedbackLabels = { helpful: 'Helpful', incorrect: 'Incorrect', 'insufficient-evidence': 'Insufficient evidence' } as const;
const failureLabels = { 'trace-unavailable': 'Could not read the Trace.', interrupted: 'Execution was interrupted.', 'worker-failure': 'Diagnosis execution failed.', 'quota-exhausted': 'Your daily diagnosis quota is exhausted.' } as const;
const relationships = {
  'not-requested': 'No cross-source comparison was requested.',
  'exact-trace-id': 'The log and Trace share the exact Trace ID. This does not identify the failing Span.',
  'trace-unverified': 'No matching Trace was confirmed. The log fact alone does not establish a cause.',
  'observations-differ': 'The log mentions a timeout; the displayed entry Spans do not report errors. Review both observations.',
} as const;
const logChecks = {
  'L-VERIFY-TIMEOUT': 'Compare dependency latency and timeout limits around the log time.',
  'L-VERIFY-CONNECTION': 'Check dependency connectivity and connection resets around the log time.',
  'L-VERIFY-RESOURCE': 'Compare memory and file descriptor usage around the log time.',
  'L-CORRELATE-TRACE': 'Compare the selected log window with the authorized Trace evidence.',
  'L-REVIEW-WINDOW': 'Inspect nearby events in the same log source.',
  'L-COMPARE-LEVELS': 'Check whether warnings and errors increased around the log time.',
} as const;
const coverage = { observed: 'Matching Trace observed', missing: 'No matching Trace returned', unavailable: 'Trace read unavailable' } as const;
const FALLBACK_DELAY_MS = 1_000;
const MAX_FALLBACK_DELAY_MS = 8_000;
const progressInterrupted = 'Live progress connection interrupted.';
let controller: AbortController | undefined;
let live: EventSource | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
let generation = 0;
let disposed = false;

function isPending(value: DiagnosisTask | null): boolean {
  return value?.status === 'queued' || value?.status === 'running';
}

function stopFollowing(): void {
  live?.close();
  live = null;
  clearTimeout(timer);
  timer = undefined;
}

function revoke(): void {
  generation++;
  stopFollowing();
  controller?.abort();
  task.value = null;
  loading.value = false;
  error.value = 'Could not read the diagnosis report.';
}

function scheduleFallback(id: string, epoch: number, attempt = 0): void {
  const delay = Math.min(MAX_FALLBACK_DELAY_MS, FALLBACK_DELAY_MS * 2 ** Math.min(attempt, 3));
  timer = setTimeout(() => {
    timer = undefined;
    void refreshFallback(id, epoch, attempt);
  }, delay);
}

async function refreshFallback(id: string, epoch: number, attempt: number): Promise<void> {
  const isCurrent = () => generation === epoch && isPending(task.value);
  if (!isCurrent()) return;
  try {
    const next = await bff.diagnosisTasks.read(id, controller?.signal);
    if (!isCurrent()) return;
    task.value = next;
    if (!isPending(next)) error.value = null;
  } catch (cause) {
    if (!isCurrent()) return;
    if (cause instanceof BffApiError && [401, 403, 404].includes(cause.status)) {
      revoke();
      return;
    }
  }
  if (isCurrent()) scheduleFallback(id, epoch, attempt + 1);
}

function follow(id: string): void {
  const stream = bff.diagnosisTasks.follow(id);
  if (!stream) {
    error.value = progressInterrupted;
    scheduleFallback(id, generation);
    return;
  }
  live = stream;
  stream.addEventListener('task', (event) => {
    if (live !== stream || props.id !== id) return;
    try {
      const next = JSON.parse((event as MessageEvent<string>).data) as DiagnosisTask;
      if (next.id !== id) return;
      task.value = next;
      error.value = null;
      if (!isPending(next)) stopFollowing();
    } catch {
      error.value = 'Could not read the diagnosis report.';
    }
  });
  stream.addEventListener('revoked', () => { if (live === stream) revoke(); });
  stream.onopen = () => { if (live === stream && error.value === progressInterrupted) error.value = null; };
  stream.onerror = () => {
    if (live !== stream) return;
    error.value = progressInterrupted;
    if (stream.readyState === EventSource.CLOSED) {
      stopFollowing();
      scheduleFallback(id, generation);
    }
  };
}

async function read(): Promise<void> {
  generation++;
  stopFollowing();
  controller?.abort();
  const current = new AbortController();
  controller = current;
  const id = props.id;
  task.value = null;
  error.value = null;
  loading.value = true;
  try {
    const result = await bff.diagnosisTasks.read(id, current.signal);
    if (current.signal.aborted) return;
    task.value = result;
    if (isPending(result)) follow(id);
  } catch {
    if (!current.signal.aborted) error.value = 'Could not read the diagnosis report.';
  } finally {
    if (controller === current) loading.value = false;
  }
}

async function mutate(run: () => Promise<DiagnosisTask>, allowed = mayWrite.value): Promise<void> {
  if (!allowed || saving.value) return;
  const id = props.id;
  const user = auth.user;
  const epoch = generation;
  const isCurrent = () => !disposed && generation === epoch && props.id === id && auth.user === user;
  saving.value = true;
  error.value = null;
  try {
    const result = await run();
    if (!isCurrent()) return;
    task.value = result;
    if (!isPending(result)) stopFollowing();
  } catch {
    if (isCurrent()) error.value = 'Could not save the diagnosis update.';
  } finally {
    saving.value = false;
  }
}

watch([() => props.id, () => auth.user], () => { void read(); }, { immediate: true });
onBeforeUnmount(() => { disposed = true; generation++; controller?.abort(); stopFollowing(); });
</script>

<template>
  <Modal :open="true" :title="t('Diagnosis report')" width="min(850px, 94vw)" @close="emit('close')">
    <div class="diag-detail">
      <div class="diag-actions">
        <code>{{ id }}</code>
        <button type="button" class="sw-btn small" :disabled="loading || saving" @click="read()">{{ t('Refresh') }}</button>
        <button v-if="mayCancel" type="button" class="sw-btn small" :disabled="saving"
          @click="mutate(() => bff.diagnosisTasks.cancel(id), mayCancel)">{{ t('Cancel task') }}</button>
      </div>
      <p v-if="loading" role="status">{{ t('Reading data…') }}</p>
      <p v-if="error" role="alert" class="diag-error">{{ t(error) }}</p>
      <template v-if="task">
        <p>{{ t(statuses[task.status]) }} · {{ timestampLabel(task.submittedAt) }} · {{ t('Policy version') }} {{ task.policyVersion }} · {{ t('Rule version') }} {{ task.rulesVersion }}</p>
        <p>{{ t('Submitted by') }}: {{ task.actor }} · {{ t('Started') }}: {{ task.startedAt === null ? '—' : timestampLabel(task.startedAt) }} · {{ t('Finished at') }}: {{ task.finishedAt === null ? '—' : timestampLabel(task.finishedAt) }}</p>
        <p v-if="task.traceId">{{ t('Trace ID') }}: <code>{{ task.traceId }}</code></p>
        <p v-if="task.incidentId && auth.hasVerb('incident:read')">
          <RouterLink :to="{ name: 'log-incidents', params: { id: task.incidentId } }">{{ t('Log incidents') }}</RouterLink>
        </p>
        <p v-if="task.failure" class="diag-error">{{ t(failureLabels[task.failure]) }}</p>
        <template v-if="task.checkpoint && !task.report">
          <p>{{ t('Last saved progress') }} · {{ timestampLabel(task.checkpoint.atMs) }}</p>
          <DiagnosisInvestigationReport :report="task.checkpoint.investigation" />
        </template>
        <template v-if="task.report">
          <DiagnosisInvestigationReport v-if="task.report.investigation" :report="task.report.investigation" />
          <template v-else>
            <p>{{ t(relationships[task.report.relationship]) }}</p>
            <p>{{ t('Findings do not establish root cause or wider impact.') }}</p>
            <p v-if="task.report.model === 'unavailable'">{{ t('Model suggestion unavailable. Evidence and rule findings are preserved.') }}</p>
            <template v-else-if="task.report.model !== 'not-used'">
              <p v-if="'nextLogCheck' in task.report.model"><strong>{{ t('AI-suggested next log check') }}</strong>: {{ t(logChecks[task.report.model.nextLogCheck]) }}</p>
              <p v-else>{{ t('Model-suggested rule to review first') }}: <code>{{ task.report.model.prioritizedRuleId }}</code></p>
            </template>
            <section v-if="task.report.log" class="sw-card diag-card">
              <h3>{{ t('Log evidence') }}</h3>
              {{ task.report.log.source === 'oap' ? 'OAP' : 'Elasticsearch' }} · {{ timestampLabel(task.report.log.timestamp) }} · {{ task.report.log.level }}
              <p>{{ t('Object reference') }}: <code>{{ task.report.log.ref }}</code></p>
              <p>{{ task.report.log.mentionsTimeout ? t('The selected log mentions a timeout.') : t('No timeout mention detected in the inspected log text.') }}</p>
              <p v-if="task.report.log.signals?.includes('connection')">{{ t('The selected log mentions a connection symptom.') }}</p>
              <p v-if="task.report.log.signals?.includes('resource')">{{ t('The selected log mentions a resource limit or exhaustion.') }}</p>
            </section>
            <section v-if="task.report.trace" class="sw-card diag-card">
              <h3>{{ t('Trace evidence') }}</h3>
              <p>{{ t(coverage[task.report.trace.coverage]) }} · {{ task.report.trace.context.stage === 'cold' ? t('Cold only') : t('Default stage') }}</p>
              <p v-if="task.report.trace.context.window">{{ timestampLabel(task.report.trace.context.window.startMs) }} – {{ timestampLabel(task.report.trace.context.window.endMs) }}</p>
              <p v-if="task.report.trace.note">{{ t(task.report.trace.note) }}</p>
              <ul v-if="task.report.trace.operations.length">
                <li v-for="op in task.report.trace.operations" :key="op.spanRef">
                  <strong v-if="op.businessOperation">{{ op.businessOperation }} · </strong><code>{{ op.service }} · {{ op.endpoint }}</code>
                  · {{ op.durationMs }} ms · <code>{{ op.spanRef }}</code><template v-if="op.isError"> · {{ t('Error') }}</template>
                </li>
              </ul>
              <ul v-if="task.report.trace.findings.length">
                <li v-for="(finding, index) in task.report.trace.findings" :key="index">
                  <strong>{{ t(finding.title) }}</strong> — {{ finding.detail }} · <code>{{ finding.evidence.join(', ') }}</code>
                </li>
              </ul>
            </section>
            <DiagnosisEvidenceChecks v-if="task.traceId && task.report.trace" :task-id="id" :trace-id="task.traceId"
              :has-event-context="task.report.trace.coverage === 'observed' && Boolean(task.report.trace.context.window)" />
          </template>
        </template>
        <section v-if="task.alerts.length" class="sw-card diag-card">
          <h3>{{ t('Diagnosis alerts') }}</h3>
          <div v-for="alert in task.alerts" :key="alert.id" class="diag-actions">
            <span>{{ t(alert.finding.title) }}</span>
            <span v-if="alert.ack">{{ t('Acknowledged') }} · {{ alert.ack.actor }} · {{ timestampLabel(alert.ack.atMs) }}</span>
            <button v-else-if="mayWrite" type="button" class="sw-btn small" :disabled="saving" @click="mutate(() => bff.diagnosisTasks.acknowledge(id, alert.id))">{{ t('Acknowledge') }}</button>
          </div>
        </section>
        <p v-if="task.feedback[0]">{{ t('Feedback') }}: {{ t(feedbackLabels[task.feedback[0].value]) }}</p>
        <form v-else-if="mayWrite" class="diag-actions" @submit.prevent="mutate(() => bff.diagnosisTasks.feedback(id, feedback))">
          <label>{{ t('Feedback') }} <select v-model="feedback" class="sw-input">
            <option v-for="(label, value) in feedbackLabels" :key="value" :value="value">{{ t(label) }}</option>
          </select></label>
          <button type="submit" class="sw-btn small" :disabled="saving">{{ t('Save feedback') }}</button>
        </form>
      </template>
    </div>
  </Modal>
</template>

<style scoped>
.diag-detail { display: grid; gap: 10px; overflow-wrap: anywhere; }
.diag-detail p, .diag-detail h3 { margin: 0; }
.diag-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.diag-card { padding: 12px; }
.diag-error { color: var(--sw-err); }
</style>
