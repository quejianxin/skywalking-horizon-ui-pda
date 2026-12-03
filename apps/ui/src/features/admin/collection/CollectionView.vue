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
import { computed, onMounted, shallowRef, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { bff } from '@/api/client';
import type { RolloutAction, RolloutCreate, RolloutStatus, RolloutTarget } from '@/api/scopes/collection';
import Btn from '@/components/primitives/Btn.vue';
import Modal from '@/components/primitives/Modal.vue';
import Pill from '@/components/primitives/Pill.vue';
import Section from '@/components/primitives/Section.vue';
import { useAuthStore } from '@/state/auth';
import { timestampLabel } from '@/utils/formatters';
import CollectionHealth from './CollectionHealth.vue';
import CreateRolloutDialog from './CreateRolloutDialog.vue';
import AgentDeployment from './AgentDeployment.vue';
import RolloutDetail from './RolloutDetail.vue';
import { RECENT_EVENT_LIMIT, useCollection } from './useCollection';

const { t } = useI18n();
const auth = useAuthStore();
const canWrite = computed(() => auth.hasVerb('collection:write'));
const {
  overview: { value: overview, loading: overviewLoading, error: overviewError },
  list: { value: releases, loading: releasesLoading, error: releasesError },
  detail: { value: release, loading: releaseLoading, error: releaseError },
  selected, pages, working, writeError, notice, refresh, selectRelease, page, create, report, clearNotice,
} = useCollection(bff.collection);
const createOpen = ref(false);
const pending = shallowRef<{ target: RolloutTarget; action: RolloutAction } | null>(null);
const STATUS: Record<RolloutStatus, { label: string; tone: 'info' | 'ok' | 'warn' }> = {
  rollout: { label: 'In rollout', tone: 'info' },
  active: { label: 'Active in records', tone: 'ok' },
  rolled_back: { label: 'Rollback recorded', tone: 'warn' },
};

onMounted(refresh);

function openCreate(): void {
  clearNotice();
  createOpen.value = true;
}

async function save(input: RolloutCreate): Promise<void> {
  if (!canWrite.value) return;
  if (await create(input)) createOpen.value = false;
}

function startReport(target: RolloutTarget, action: RolloutAction): void {
  clearNotice();
  pending.value = { target, action };
}

async function saveReport(): Promise<void> {
  const action = pending.value;
  if (!action || !canWrite.value || working.value) return;
  await report(action.target, action.action);
  pending.value = null;
}
</script>

<template>
  <main class="collection">
    <header class="collection__head">
      <div>
        <h1>{{ t('Collection and intake') }}</h1>
        <p>{{ t('Check what the intake service received and record Agent rollout decisions.') }}</p>
      </div>
      <Btn :disabled="working" @click="refresh">{{ t('Refresh') }}</Btn>
    </header>

    <AgentDeployment v-if="auth.hasVerb('agent-delivery:read')" />

    <p v-if="overviewLoading" role="status">{{ t('Reading data…') }}</p>
    <p v-else-if="overviewError" class="collection__error" role="alert">{{ t(overviewError) }}</p>
    <CollectionHealth v-else-if="overview" :overview="overview" :limit="RECENT_EVENT_LIMIT" />

    <Section :title="t('Agent rollout records')">
      <template #actions>
        <Btn v-if="canWrite && releases" size="sm" kind="primary" :disabled="working" @click="openCreate">
          {{ t('Create release record') }}
        </Btn>
      </template>
      <p class="collection__hint">
        {{ t('Manual confirmations finalize the record when all targets are confirmed. Two consecutive failures for one target record a rollback.') }}
      </p>
      <p v-if="releasesLoading" role="status">{{ t('Reading data…') }}</p>
      <p v-else-if="releasesError" class="collection__error" role="alert">{{ t(releasesError) }}</p>
      <template v-else-if="releases">
        <p v-if="!releases.items.length">{{ t('No release records yet.') }}</p>
        <div v-else class="collection__scroll">
          <table class="sw-table" :aria-label="t('Agent rollout records')">
            <thead>
              <tr>
                <th scope="col">{{ t('Release ID') }}</th><th scope="col">{{ t('Target version') }}</th>
                <th scope="col">{{ t('Status') }}</th><th scope="col">{{ t('Created at') }}</th><th scope="col">{{ t('Actions') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in releases.items" :key="row.id" :class="{ 'collection__selected': selected === row.id }">
                <td class="collection__id">{{ row.id }}</td>
                <td>{{ row.targetVersion }}</td>
                <td><Pill :tone="STATUS[row.status].tone">{{ t(STATUS[row.status].label) }}</Pill></td>
                <td>{{ timestampLabel(row.createdAt) }}</td>
                <td>
                  <Btn size="sm" :aria-expanded="selected === row.id" :disabled="working" @click="selectRelease(row.id)">
                    {{ t('View targets') }}
                  </Btn>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-if="pages.length > 1 || releases.nextBefore !== null" class="collection__pages">
          <Btn size="sm" :disabled="working || pages.length === 1" @click="page(-1)">{{ t('Newer releases') }}</Btn>
          <Btn size="sm" :disabled="working || releases.nextBefore === null" @click="page(1)">{{ t('Older releases') }}</Btn>
        </div>
      </template>
    </Section>

    <p v-if="writeError && !createOpen" class="collection__error" role="alert">{{ t(writeError) }}</p>
    <p v-if="notice" role="status">{{ t(notice) }}</p>
    <p v-if="releaseLoading" role="status">{{ t('Reading data…') }}</p>
    <p v-else-if="releaseError" class="collection__error" role="alert">{{ t(releaseError) }}</p>
    <RolloutDetail v-else-if="release" :release="release" :can-write="canWrite" :working="working" @report="startReport" />

    <CreateRolloutDialog v-if="createOpen && canWrite" :working="working" :error="writeError" @close="createOpen = false" @create="save" />
    <Modal v-if="pending && canWrite" open :dismissable="!working" :title="t(pending.action === 'confirm' ? 'Record confirmation' : 'Record failure')" @close="pending = null">
      <p>{{ t('Record this decision for {agent} on version {version}? This does not change the Agent configuration.', { agent: pending.target.agentId, version: release?.targetVersion }) }}</p>
      <template #footer>
        <Btn :disabled="working" @click="pending = null">{{ t('Cancel') }}</Btn>
        <Btn :kind="pending.action === 'failure' ? 'danger' : 'primary'" :disabled="working" @click="saveReport">
          {{ t(pending.action === 'confirm' ? 'Record confirmation' : 'Record failure') }}
        </Btn>
      </template>
    </Modal>
  </main>
</template>

<style scoped>
.collection { display: grid; gap: 12px; padding: 18px; min-width: 0; }
.collection__head { display: flex; flex-wrap: wrap; align-items: start; justify-content: space-between; gap: 8px; }
.collection__head h1 { margin: 0; color: var(--sw-fg-0); font-size: var(--sw-fs-lg); }
.collection__head p { margin: 6px 0; }
.collection__hint, .collection__head p { color: var(--sw-fg-2); }
.collection__hint { margin-top: 0; }
.collection__error { color: var(--rr-err); }
.collection__scroll { overflow-x: auto; }
.collection__selected { background: var(--sw-bg-2); }
.collection__id { font-family: var(--sw-mono); }
.collection__pages { display: flex; gap: 8px; margin-top: 10px; }
</style>
