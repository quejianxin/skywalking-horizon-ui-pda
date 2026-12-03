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
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type { AgentDeliverySelection, AgentDeliveryState, AgentDeliveryResultCode, AgentDeliveryView } from '@skywalking-horizon-ui/api-client';
import { BffApiError, bff } from '@/api/client';
import Modal from '@/components/primitives/Modal.vue';
import { useAuthStore } from '@/state/auth';
import { newRequestId } from '@/utils/request-id';

const CONFIRMATION_SECONDS = 30;
const CONFIRMATION_MS = CONFIRMATION_SECONDS * 1_000;
const CONFIRMATION_EXPIRED = 'This confirmation expired. Check recent requests before reviewing another delivery.';
const TARGET_CHANGED = 'Container or current version changed';
type Confirmation = {
  hostName: string;
  name: string;
  selection: AgentDeliverySelection;
  expiresAt: number;
};

const emit = defineEmits<{ confirmation: [open: boolean] }>();
const { t, locale } = useI18n();
const auth = useAuthStore();
const canWrite = computed(() => auth.hasVerb('agent-delivery:write'));
const view = shallowRef<AgentDeliveryView>();
const loading = ref(false);
const writing = ref(false);
const loadError = ref(false);
const notice = ref('');
const error = ref('');
const selectedHostId = ref('');
const selectedId = ref('');
const version = ref('');
const pending = shallowRef<Confirmation>();
const cancelConfirmation = ref<HTMLButtonElement>();
let expiryTimer: ReturnType<typeof setTimeout> | undefined;
let activeRead: AbortController | undefined;
let isClosed = false;

const states = {
  queued: 'Awaiting host executor', running: 'Restart in progress', succeeded: 'Container restarted',
  failed: 'Delivery failed', expired: 'Confirmation expired', interrupted: 'Outcome not verified',
} satisfies Record<AgentDeliveryState, string>;
const resultCodes = {
  'target-changed': TARGET_CHANGED, 'version-unavailable': 'Approved files failed verification',
  'activation-failed': 'Could not switch the Agent version', 'restart-failed': 'Container restart was not verified',
  'health-failed': 'Container did not pass its health check', expired: 'Confirmation expired',
  interrupted: 'Inspect the container before submitting another request',
} satisfies Record<AgentDeliveryResultCode, string>;
const failures = new Map<string, string>([
  ['AGENT_TARGET_CHANGED', TARGET_CHANGED],
  ['AGENT_DELIVERY_BUSY', 'A request for this container is already active'],
  ['AGENT_DELIVERY_UNAVAILABLE', 'The host executor is unavailable'],
  ['AGENT_REQUEST_CONFLICT', 'This confirmation no longer matches the original request'],
]);
const host = computed(() => {
  const current = view.value;
  if (current?.state !== 'available' || !current.executorId || !current.hostName) return undefined;
  return { name: current.hostName, id: current.executorId };
});
const hasSelectedHost = computed(() => host.value !== undefined && host.value.id === selectedHostId.value);
const target = computed(() => hasSelectedHost.value ? view.value?.targets.find(({ containerId }) => containerId === selectedId.value) : undefined);
const versions = computed(() => target.value?.versions.filter((item) => item !== target.value?.currentVersion) ?? []);
const dateFormatter = computed(() => new Intl.DateTimeFormat(locale.value, { dateStyle: 'short', timeStyle: 'medium' }));

function clearContainer(): void {
  selectedId.value = '';
  version.value = '';
}

function applyView(response: AgentDeliveryView | undefined): void {
  const previousHost = host.value;
  const previousTarget = target.value;
  view.value = response;
  if (!host.value || host.value.id !== previousHost?.id || host.value.name !== previousHost?.name) {
    selectedHostId.value = '';
    clearContainer();
  } else if (!target.value) {
    clearContainer();
  } else if (target.value.currentVersion !== previousTarget?.currentVersion || target.value.startedAt !== previousTarget?.startedAt
      || !versions.value.includes(version.value)) {
    version.value = '';
  }
}

async function refresh(): Promise<void> {
  activeRead?.abort();
  const controller = new AbortController();
  activeRead = controller;
  loading.value = true;
  loadError.value = false;
  try {
    const response = await bff.collection.readAgentDelivery(controller.signal);
    if (controller.signal.aborted) return;
    applyView(response);
  } catch {
    if (controller.signal.aborted) return;
    applyView(undefined);
    loadError.value = true;
  } finally {
    if (!controller.signal.aborted) loading.value = false;
  }
}

function review(): void {
  const chosen = target.value;
  const chosenHost = host.value;
  if (!canWrite.value || loading.value || writing.value || pending.value) return;
  if (!chosenHost || !chosen?.currentVersion || !chosen.startedAt || !versions.value.includes(version.value)) return;
  notice.value = '';
  error.value = '';
  pending.value = { hostName: chosenHost.name, name: chosen.name, expiresAt: Date.now() + CONFIRMATION_MS, selection: {
    id: newRequestId(), containerId: chosen.containerId, expectedVersion: chosen.currentVersion,
    version: version.value, executorId: chosenHost.id, expectedStartedAt: chosen.startedAt,
  } };
}

/** 拒绝码在错误体的 `code` 字段，`BffApiError` 本身只带 status 与 body。 */
function refusalCode(cause: unknown): string {
  if (!(cause instanceof BffApiError) || typeof cause.body !== 'object' || cause.body === null) return '';
  const code = (cause.body as { code?: unknown }).code;
  return typeof code === 'string' ? code : '';
}

function invalidateConfirmation(message: string): void {
  pending.value = undefined;
  version.value = '';
  error.value = message;
}

function matchesConfirmation(draft: Confirmation): boolean {
  const { selection } = draft;
  const current = target.value;
  return host.value?.id === selection.executorId && host.value.name === draft.hostName
    && current?.containerId === selection.containerId && current.currentVersion === selection.expectedVersion
    && current.startedAt === selection.expectedStartedAt && versions.value.includes(selection.version);
}

async function recheckConfirmation(draft: Confirmation): Promise<boolean> {
  await refresh();
  if (isClosed || pending.value !== draft || !canWrite.value) return false;
  if (Date.now() >= draft.expiresAt) invalidateConfirmation(CONFIRMATION_EXPIRED);
  else if (view.value?.state !== 'available') invalidateConfirmation('');
  else if (!matchesConfirmation(draft)) invalidateConfirmation(TARGET_CHANGED);
  return pending.value === draft;
}

async function handleSubmitFailure(cause: unknown, draft: Confirmation): Promise<void> {
  const message = failures.get(refusalCode(cause));
  if (message) {
    invalidateConfirmation(message);
    if (!isClosed) await refresh();
  } else if (Date.now() >= draft.expiresAt) {
    invalidateConfirmation(CONFIRMATION_EXPIRED);
  } else {
    error.value = 'Submission was not verified. You can retry this same confirmation.';
  }
}

async function confirm(): Promise<void> {
  const draft = pending.value;
  if (writing.value || !canWrite.value || !draft) return;
  if (Date.now() >= draft.expiresAt) {
    invalidateConfirmation(CONFIRMATION_EXPIRED);
    return;
  }
  writing.value = true;
  error.value = '';
  try {
    if (!await recheckConfirmation(draft)) return;
    await bff.collection.submitAgentDelivery(draft.selection);
    pending.value = undefined;
    version.value = '';
    notice.value = 'Request accepted. Refresh to check the result.';
    if (!isClosed) await refresh();
  } catch (cause) {
    await handleSubmitFailure(cause, draft);
  } finally { writing.value = false; }
}

watch(canWrite, (allowed) => { if (!allowed) pending.value = undefined; });
watch(pending, (draft) => {
  clearTimeout(expiryTimer);
  if (!draft) return;
  cancelConfirmation.value?.focus();
  expiryTimer = setTimeout(() => {
    if (!writing.value && pending.value === draft) invalidateConfirmation(CONFIRMATION_EXPIRED);
  }, Math.max(0, draft.expiresAt - Date.now()));
}, { flush: 'post' });
watch(() => Boolean(pending.value) || writing.value, (open) => emit('confirmation', open));
onMounted(refresh);
onBeforeUnmount(() => {
  isClosed = true;
  activeRead?.abort();
  clearTimeout(expiryTimer);
});
</script>

<template>
  <section class="delivery" aria-labelledby="agent-delivery-heading">
    <header class="delivery__head">
      <h3 id="agent-delivery-heading">{{ t('Manual Agent delivery') }}</h3>
      <button type="button" class="sw-btn" :disabled="loading || writing || !!pending" @click="refresh">{{ t('Refresh') }}</button>
    </header>
    <p>{{ t('Install and register the Agent on the host before using this panel. No automatic updates.') }}</p>
    <p>{{ t('Only containers already approved on this host can change versions. Horizon does not connect by SSH.') }}</p>
    <p v-if="notice" role="status">{{ t(notice) }}</p>
    <p v-if="error && !pending" role="alert">{{ t(error) }}</p>
    <p v-if="loading" role="status">{{ t('Reading data…') }}</p>
    <p v-else-if="loadError" role="alert">{{ t('Could not read Agent delivery status') }}</p>
    <p v-else-if="view?.state === 'unconfigured'">{{ t('Manual Agent delivery is not configured') }}</p>
    <p v-else-if="view?.state === 'unavailable'" role="alert">{{ t('The host executor is unavailable') }}</p>
    <p v-else-if="view && !host" role="status">
      {{ t('The host executor did not report a host name. Update and restart the executor, then refresh before choosing a container.') }}
    </p>
    <form v-else-if="view && host" @submit.prevent="review">
      <fieldset class="delivery__form" :disabled="writing || !!pending">
        <label for="agent-delivery-host">{{ t('Registered host') }}
          <select id="agent-delivery-host" v-model="selectedHostId" class="sw-input" @change="clearContainer">
            <option value="">{{ t('Select the host') }}</option>
            <option :value="host.id">{{ host.name }}</option>
          </select>
        </label>
        <p v-if="view.targets.length === 0">{{ t('No approved containers were found') }}</p>
        <template v-else-if="hasSelectedHost">
          <label for="agent-delivery-container">{{ t('Target container') }}
            <select id="agent-delivery-container" v-model="selectedId" class="sw-input" @change="version = ''">
              <option value="">{{ t('Select a container') }}</option>
              <option v-for="item in view.targets" :key="item.containerId" :value="item.containerId">
                {{ item.name }} ({{ item.containerId.slice(0, 12) }})
              </option>
            </select>
          </label>
          <code v-if="target">{{ target.containerId }}</code>
          <p v-if="target">{{ t('Current version') }}: {{ target.currentVersion ?? t('Not verified') }}</p>
          <p v-if="target && !target.currentVersion">{{ t('Verify the initial Agent installation on the host first') }}</p>
          <p v-if="canWrite && target?.currentVersion && !target.startedAt" role="status">
            {{ t('The host executor did not report when this container started. Update and restart the executor, then refresh.') }}
          </p>
          <template v-if="canWrite && target?.currentVersion && target.startedAt">
            <p v-if="versions.length === 0">{{ t('No other approved versions are available for this container.') }}</p>
            <template v-else>
              <label for="agent-delivery-version">{{ t('Approved version') }}
                <select id="agent-delivery-version" v-model="version" class="sw-input">
                  <option value="">{{ t('Select a version') }}</option>
                  <option v-for="item in versions" :key="item" :value="item">{{ item }}</option>
                </select>
              </label>
              <button type="submit" class="sw-btn sw-btn--primary" :disabled="!version">{{ t('Review delivery') }}</button>
            </template>
          </template>
        </template>
      </fieldset>
    </form>
    <div v-if="!loading && view?.jobs.length" class="delivery__history">
      <h3>{{ t('Your recent delivery requests') }}</h3>
      <div v-for="job in view.jobs" :key="job.id" class="delivery__job">
        <time :datetime="new Date(job.updatedAt).toISOString()">{{ dateFormatter.format(job.updatedAt) }}</time>
        <code :title="job.containerId">{{ job.containerId.slice(0, 12) }}</code>
        <code>{{ job.version }}</code>
        <span>{{ t(states[job.state]) }}</span>
        <span v-if="job.code && t(resultCodes[job.code]) !== t(states[job.state])">{{ t(resultCodes[job.code]) }}</span>
      </div>
      <p>{{ t('Container health does not verify Trace reporting.') }}</p>
    </div>
    <Modal v-if="pending && canWrite" open :title="t('Confirm manual Agent delivery')" :dismissable="!writing" @close="pending = undefined">
      <p>{{ t('This restarts only the selected container. Check the maintenance window before confirming.') }} {{ t('Confirm within {seconds} seconds.', { seconds: CONFIRMATION_SECONDS }) }}</p>
      <dl class="delivery__confirmation">
        <dt>{{ t('Registered host') }}</dt><dd>{{ pending.hostName }}</dd>
        <dt>{{ t('Target container') }}</dt><dd><b>{{ pending.name }}</b><br /><code>{{ pending.selection.containerId }}</code></dd>
        <dt>{{ t('Current version') }}</dt><dd><code>{{ pending.selection.expectedVersion }}</code></dd>
        <dt>{{ t('Approved version') }}</dt><dd><code>{{ pending.selection.version }}</code></dd>
      </dl>
      <p v-if="error" role="alert">{{ t(error) }}</p>
      <template #footer>
        <button ref="cancelConfirmation" type="button" class="sw-btn" :disabled="writing" @click="pending = undefined">{{ t('Cancel') }}</button>
        <button type="button" class="sw-btn sw-btn--primary" :disabled="writing" @click="confirm">{{ t('Confirm and restart container') }}</button>
      </template>
    </Modal>
  </section>
</template>

<style scoped>
.delivery { display: grid; gap: 8px; min-width: 0; padding-top: 10px; border-top: 1px solid var(--sw-line-2); }
.delivery h3, .delivery p { margin: 0; }
.delivery h3 { font-size: var(--sw-fs-md); }
.delivery__head, .delivery__job { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 12px; }
.delivery__head { justify-content: space-between; }
.delivery__form { display: grid; justify-items: start; gap: 8px; min-width: 0; padding: 0; margin: 0; border: 0; }
.delivery__form label { display: grid; gap: 4px; min-width: 0; max-width: 100%; }
.delivery__form select { max-width: min(100%, 24rem); }
.delivery__history { display: grid; gap: 4px; }
.delivery__job { padding: 4px 0; border-bottom: 1px solid var(--sw-line-2); }
.delivery__confirmation { display: grid; grid-template-columns: minmax(5rem, 1fr) 2fr; gap: 6px 12px; }
.delivery__confirmation dd { min-width: 0; margin: 0; overflow-wrap: anywhere; }
code { overflow-wrap: anywhere; }
</style>
