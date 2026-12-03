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
import { bff, describeApiError } from '@/api/client';
import type { ApprovalReason, DecisionReason, PolicyMode, PolicyOverview, RejectionReason, RevocationReason } from '@/api/scopes/diagnosis-policy';
import { POLICY_MODE_LABEL, POLICY_STATUS_LABEL } from './DiagnosisPolicyLabels';

const props = defineProps<{ overview: PolicyOverview; canWrite: boolean; canApprove: boolean }>();
const emit = defineEmits<{ refresh: [] }>();
const { t, locale } = useI18n();

const APPROVE = ['configuration-verified', 'rules-only-required'] as const;
const REJECT = ['insufficient-evidence', 'target-not-approved', 'risk-not-accepted'] as const;
const REVOKE = ['configuration-withdrawn', 'risk-not-accepted'] as const;
const reasonLabels: Record<DecisionReason, string> = {
  'configuration-verified': 'Saved configuration reviewed',
  'rules-only-required': 'Rules-only operation required',
  'insufficient-evidence': 'Insufficient justification',
  'target-not-approved': 'Model target not approved',
  'risk-not-accepted': 'Risk not accepted',
  'configuration-withdrawn': 'Configuration withdrawn',
};
const operationLabels = { approve: 'Approve', reject: 'Reject', revoke: 'Revoke' } as const;
type Operation = keyof typeof operationLabels;

const mode = ref<PolicyMode>('rules-only');
const decision = ref<{ id: string; operation: Operation } | null>(null);
const reason = ref<DecisionReason | ''>('');
const pending = ref(false);
const error = ref<string | null>(null);
const options = computed(() => {
  switch (decision.value?.operation) {
    case 'approve': return APPROVE;
    case 'reject': return REJECT;
    case 'revoke': return REVOKE;
    default: return [];
  }
});

function openDecision(id: string, operation: Operation): void {
  reason.value = '';
  decision.value = { id, operation };
}

async function mutate(action: () => Promise<unknown>): Promise<void> {
  if (pending.value) return;
  pending.value = true;
  error.value = null;
  try {
    await action();
    decision.value = null;
    emit('refresh');
  } catch (err) {
    error.value = describeApiError(err);
  } finally {
    pending.value = false;
  }
}

function submit(): void {
  if (!props.canWrite || (mode.value === 'approved-model' && !props.overview.canRequestModel)) return;
  void mutate(() => bff.diagnosisPolicy.submit({ mode: mode.value, baseVersion: props.overview.current.version }));
}

function confirmDecision(): void {
  const current = decision.value;
  const selected = reason.value;
  if (!props.canApprove || !current || !selected || !options.value.some((allowed) => selected === allowed)) return;
  if (current.operation === 'revoke') {
    void mutate(() => bff.diagnosisPolicy.revoke(current.id, selected as RevocationReason));
    return;
  }
  const input = current.operation === 'approve'
    ? { decision: 'approve' as const, reason: selected as ApprovalReason }
    : { decision: 'reject' as const, reason: selected as RejectionReason };
  void mutate(() => bff.diagnosisPolicy.decide(current.id, input));
}
</script>

<template>
  <section class="diag-policy__section" :aria-label="t('Policy change requests')">
    <h3>{{ t('Policy change requests') }}</h3>
    <form v-if="canWrite" class="diag-policy__form" @submit.prevent="submit">
      <label>
        {{ t('Requested policy') }}
        <select v-model="mode" :disabled="pending">
          <option value="rules-only">{{ t(POLICY_MODE_LABEL['rules-only']) }}</option>
          <option value="approved-model" :disabled="!overview.canRequestModel">{{ t(POLICY_MODE_LABEL['approved-model']) }}</option>
        </select>
      </label>
      <button type="submit" :disabled="pending || (mode === 'approved-model' && !overview.canRequestModel)">
        {{ t('Submit change request') }}
      </button>
    </form>
    <p v-if="canWrite && !overview.canRequestModel" class="diag-policy__muted">
      {{ t('Save an enabled model with an explicitly approved target in AI settings before requesting a model policy.') }}
    </p>
    <p v-if="error" role="alert" class="diag-policy__error">{{ error }}</p>
    <p v-if="overview.requests.length === 100" class="diag-policy__muted">{{ t('Only the most recent 100 policy requests are shown.') }}</p>
    <p v-if="!overview.requests.length" class="diag-policy__muted">{{ t('No policy change requests.') }}</p>
    <ul v-else class="diag-policy__entries">
      <li v-for="request in overview.requests" :key="request.id">
        <div class="diag-policy__bar">
          <strong>{{ t(POLICY_MODE_LABEL[request.mode]) }}</strong>
          <span class="diag-policy__tag">{{ t(POLICY_STATUS_LABEL[request.status]) }}</span>
          <span v-if="request.version !== null">{{ t('Version {version}', { version: request.version }) }}</span>
        </div>
        <p class="diag-policy__muted">
          {{ t('Requested by {actor} at {time}', { actor: request.requestedBy, time: new Date(request.requestedAtMs).toLocaleString(locale) }) }}
        </p>
        <p v-if="request.decidedBy && request.decisionReason && request.decidedAtMs !== null">
          {{ t('Decided by {actor} at {time}: {reason}', {
            actor: request.decidedBy, time: new Date(request.decidedAtMs).toLocaleString(locale), reason: t(reasonLabels[request.decisionReason]),
          }) }}
        </p>
        <p v-if="request.revokedBy && request.revocationReason && request.revokedAtMs !== null">
          {{ t('Revoked by {actor} at {time}: {reason}', {
            actor: request.revokedBy, time: new Date(request.revokedAtMs).toLocaleString(locale), reason: t(reasonLabels[request.revocationReason]),
          }) }}
        </p>
        <div v-if="canApprove && request.status === 'pending'" class="diag-policy__bar">
          <button type="button" :disabled="pending || request.baseVersion !== overview.current.version" @click="openDecision(request.id, 'approve')">
            {{ t('Approve') }}
          </button>
          <button type="button" :disabled="pending" @click="openDecision(request.id, 'reject')">{{ t('Reject') }}</button>
          <small v-if="request.baseVersion !== overview.current.version">{{ t('Based on an older policy version') }}</small>
        </div>
        <button v-if="canApprove && request.status === 'approved' && request.mode === 'approved-model'" type="button"
          :disabled="pending" @click="openDecision(request.id, 'revoke')">{{ t('Revoke') }}</button>
        <form v-if="canApprove && decision?.id === request.id" class="diag-policy__form" @submit.prevent="confirmDecision">
          <label>
            {{ t('Decision reason') }}
            <select v-model="reason" required :disabled="pending">
              <option disabled value="">{{ t('Select a reason') }}</option>
              <option v-for="option in options" :key="option" :value="option">{{ t(reasonLabels[option]) }}</option>
            </select>
          </label>
          <button type="submit" :disabled="!reason || pending">{{ t(operationLabels[decision.operation]) }}</button>
          <button type="button" :disabled="pending" @click="decision = null">{{ t('Cancel') }}</button>
        </form>
      </li>
    </ul>
  </section>
</template>
