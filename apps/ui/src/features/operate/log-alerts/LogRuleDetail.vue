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
import type { LogRuleEngineStatus, LogRuleSpec } from '@skywalking-horizon-ui/api-client';
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute } from 'vue-router';
import { bff } from '@/api/client';
import { useAuthStore } from '@/state/auth';
import Pill from '@/components/primitives/Pill.vue';
import { EXTERNAL_LOGS_READ, INCIDENT_READ, RULE_PUBLISH, RULE_READ, RULE_WRITE, timestamp } from './labels';
import { useAlertRead } from './useAlertRead';
import LogRuleBacktestDialog from './LogRuleBacktestDialog.vue';
import LogRuleCommandDialog from './LogRuleCommandDialog.vue';
import LogRuleDraftDialog from './LogRuleDraftDialog.vue';
import LogRuleEvaluations from './LogRuleEvaluations.vue';
import LogRuleSpecView from './LogRuleSpecView.vue';

const props = defineProps<{ ruleId: string; writable: boolean; status: LogRuleEngineStatus | null }>();
const emit = defineEmits<{ changed: []; removed: [] }>();
const { t } = useI18n();
const auth = useAuthStore();
const route = useRoute();
const canEdit = computed(() => props.writable && auth.hasVerb(RULE_WRITE));
const canChangeStatus = computed(() => props.writable && auth.hasVerb(RULE_PUBLISH));
const canReadExternalLogs = computed(() => auth.hasVerb('logs:read') && auth.hasVerb(EXTERNAL_LOGS_READ));
const canPublish = computed(() => canChangeStatus.value && canReadExternalLogs.value);
const canTest = computed(() => canEdit.value && canReadExternalLogs.value);
const canRemove = computed(() => canEdit.value && data.value?.summary.activeVersion === null);
const canReadIncidents = computed(() => auth.hasVerb(INCIDENT_READ));
const dialog = ref<'edit' | 'publish' | 'enable' | 'disable' | 'remove' | 'test' | null>(null);
const { data, error, pending, reload } = useAlertRead(() => {
  const { ruleId } = props;
  return auth.hasVerb(RULE_READ) ? (signal) => bff.logRules.read(ruleId, signal) : null;
});
const requestedVersion = computed(() => {
  const value = route.query.version;
  const number = typeof value === 'string' && /^[1-9]\d*$/.test(value) ? Number(value) : 0;
  return Number.isSafeInteger(number) && number > 0 ? number : undefined;
});
const versions = useAlertRead(() => {
  const { ruleId } = props;
  const include = requestedVersion.value;
  return auth.hasVerb(RULE_READ) ? (signal) => bff.logRules.versions(ruleId, include, signal) : null;
});
const selected = ref<'draft' | number>('draft');
watch(requestedVersion, (value) => { selected.value = value ?? 'draft'; }, { immediate: true });
const selectedVersion = computed(() => selected.value === 'draft' ? undefined : selected.value);
const versionChoices = computed(() => {
  const available = versions.data.value?.versions.map(({ version }) => version) ?? [];
  const active = data.value?.summary.activeVersion;
  return [...new Set([...available, active, selectedVersion.value])].filter((version): version is number => typeof version === 'number');
});
const metadata = computed(() => versions.data.value?.versions.find(({ version }) => version === selectedVersion.value));
const spec = computed(() => {
  const detail = data.value;
  if (!detail) return null;
  if (selectedVersion.value === undefined) return detail.draft;
  return metadata.value?.spec ?? (detail.summary.activeVersion === selectedVersion.value ? detail.active : null);
});
const sourceName = computed(() => props.status?.sources.find(({ id }) => id === spec.value?.sourceId)?.name);
const hasUnpublishedDraft = computed(() => data.value && data.value.summary.activeVersion !== data.value.summary.draftVersion);
const evaluationRevision = ref(0);
const draftEdit = ref<{ initial: LogRuleSpec; fromVersion?: number; edit: { id: string; expectedDraftHash: string } } | null>(null);

function editDraft(): void {
  if (!canEdit.value || !spec.value || !data.value) return;
  draftEdit.value = { initial: spec.value, fromVersion: selectedVersion.value,
    edit: { id: props.ruleId, expectedDraftHash: data.value.draftHash } };
  dialog.value = 'edit';
}

function afterDraftSaved(): void {
  selected.value = 'draft';
  refresh();
}

function refresh(): void {
  dialog.value = null;
  reload();
  versions.reload();
  evaluationRevision.value += 1;
  emit('changed');
}
</script>

<template>
  <div class="log-alerts">
    <p v-if="pending" role="status">{{ t('Reading data…') }}</p>
    <template v-else-if="error">
      <p role="alert" class="la-error">{{ t(error) }}</p>
      <button type="button" class="sw-btn" @click="refresh">{{ t('Retry') }}</button>
    </template>
    <template v-else-if="data">
      <section class="log-alerts sw-card la-panel">
        <header class="la-row la-between">
          <div class="la-row">
            <h2>{{ data.summary.name }}</h2>
            <Pill :tone="data.summary.enabled ? 'ok' : 'dim'">{{ t(data.summary.enabled ? 'Enabled' : 'Disabled') }}</Pill>
            <Pill v-if="hasUnpublishedDraft" tone="info">{{ t('Unpublished changes') }}</Pill>
          </div>
          <div class="la-row">
            <button v-if="canEdit && spec" type="button" class="sw-btn" @click="editDraft">
              {{ t(selectedVersion === undefined ? 'Edit draft' : 'Use this version as draft') }}
            </button>
            <button v-if="canTest && spec" type="button" class="sw-btn" @click="dialog = 'test'">{{ t('Backtest rule') }}</button>
            <button v-if="canPublish && (hasUnpublishedDraft || data.sourceBindingChanged) && selectedVersion === undefined" type="button" class="sw-btn is-primary" @click="dialog = 'publish'">{{ t('Publish draft') }}</button>
            <button v-if="data.active && (data.summary.enabled ? canChangeStatus : canPublish)" type="button" class="sw-btn" @click="dialog = data.summary.enabled ? 'disable' : 'enable'">
              {{ t(data.summary.enabled ? 'Disable rule' : 'Enable rule') }}
            </button>
            <button v-if="canRemove" type="button" class="sw-btn is-danger" @click="dialog = 'remove'">{{ t('Delete rule') }}</button>
          </div>
        </header>
        <p v-if="data.disabledReason" class="la-muted">{{ data.disabledReason }}</p>
        <p v-if="data.sourceBindingChanged" class="la-muted">{{ t('The log source has changed. Publish the draft to use the new configuration.') }}</p>
        <div class="la-row la-between">
          <label class="la-row">{{ t('Rule version') }}
            <select v-model="selected" name="version" class="sw-input">
              <option value="draft">{{ t('Saved draft') }}</option>
              <option v-for="version in versionChoices" :key="version" :value="version">
                {{ t(version === data.summary.activeVersion ? 'Active version {version}' : 'Version {version}', { version }) }}
              </option>
            </select>
          </label>
          <RouterLink v-if="canReadIncidents" :to="{ name: 'log-incidents', query: { ruleId } }">{{ t('View rule incidents') }}</RouterLink>
        </div>
        <p v-if="versions.pending.value" role="status" class="la-muted">{{ t('Reading version history…') }}</p>
        <p v-else-if="versions.error.value" role="alert" class="la-error">{{ t('Could not read version history.') }}</p>
        <dl v-if="metadata" class="la-details">
          <div><dt>{{ t('Published by') }}</dt><dd>{{ metadata.publishedBy }}</dd></div>
          <div><dt>{{ t('Published at') }}</dt><dd>{{ timestamp(metadata.publishedAt) }}</dd></div>
          <div><dt>{{ t('Publication note') }}</dt><dd>{{ metadata.note || '—' }}</dd></div>
        </dl>
        <LogRuleSpecView v-if="spec" :spec="spec" :source-name="sourceName"
          :compare-to="selectedVersion !== data.summary.activeVersion ? data.active ?? undefined : undefined"
          :active-source-name="status?.sources.find(({ id }) => id === data?.active?.sourceId)?.name" />
        <p v-else-if="!versions.pending.value" role="alert" class="la-error">{{ t('This rule version is unavailable.') }}</p>
      </section>
      <LogRuleEvaluations v-if="data.active" :key="evaluationRevision" :rule-id="ruleId" />
      <LogRuleDraftDialog v-if="dialog === 'edit' && canEdit && draftEdit" :initial="draftEdit.initial" :edit="draftEdit.edit"
        :from-version="draftEdit.fromVersion" :sources="status?.sources ?? []" :channels="status?.channels ?? []"
        @close="dialog = null" @saved="afterDraftSaved" />
      <LogRuleBacktestDialog v-else-if="dialog === 'test' && canTest" :rule-id="ruleId" :version="selectedVersion" @close="dialog = null" />
      <LogRuleCommandDialog v-else-if="(dialog === 'remove' && canRemove) || (dialog === 'disable' && canChangeStatus) || ((dialog === 'publish' || dialog === 'enable') && canPublish)"
        :detail="data" :command="dialog" @close="dialog = null" @committed="refresh" @removed="emit('removed')" />
    </template>
  </div>
</template>
