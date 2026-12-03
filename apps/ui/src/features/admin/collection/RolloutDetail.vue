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
import { useI18n } from 'vue-i18n';
import Btn from '@/components/primitives/Btn.vue';
import Section from '@/components/primitives/Section.vue';
import type { RolloutAction, RolloutDetail, RolloutTarget } from '@/api/scopes/collection';

defineProps<{ release: RolloutDetail; canWrite: boolean; working: boolean }>();
const emit = defineEmits<{ report: [target: RolloutTarget, action: RolloutAction] }>();
const { t } = useI18n();
</script>

<template>
  <Section :title="t('Release targets')">
    <dl class="collect-detail__facts">
      <div><dt>{{ t('Release ID') }}</dt><dd>{{ release.id }}</dd></div>
      <div><dt>{{ t('Target version') }}</dt><dd>{{ release.targetVersion }}</dd></div>
    </dl>
    <p v-if="release.rollbackReason" class="collect-detail__rollback" role="status">
      {{ t('Rollback recorded: {agent} had {count} consecutive failures. Each target keeps its own previous stable version.', { agent: release.rollbackReason.agentId, count: release.rollbackReason.failureCount }) }}
    </p>
    <p>{{ t('Agent application is not reported by the intake service. Confirmation and rollback here describe Horizon records only.') }}</p>
    <div class="collect-detail__scroll">
      <table class="sw-table" :aria-label="t('Release targets')">
        <thead>
          <tr>
            <th scope="col">{{ t('Agent ID') }}</th>
            <th scope="col">{{ t('Previous stable version') }}</th>
            <th scope="col">{{ t('Recorded stable version') }}</th>
            <th scope="col">{{ t('Agent-reported version') }}</th>
            <th scope="col">{{ t('Manual confirmation') }}</th>
            <th scope="col">{{ t('Consecutive failures') }}</th>
            <th v-if="canWrite && release.status === 'rollout'" scope="col">{{ t('Actions') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="target in release.targets" :key="target.agentId">
            <td class="collect-detail__id">{{ target.agentId }}</td>
            <td>{{ target.previousStableVersion ?? t('Unknown') }}</td>
            <td>{{ target.recordedStableVersion ?? t('Unknown') }}</td>
            <td>{{ target.observedAppliedVersion ?? t('Unknown') }}</td>
            <td>{{ t(target.manuallyConfirmed ? 'Recorded' : 'Pending') }}</td>
            <td>{{ target.failureCount }}</td>
            <td v-if="canWrite && release.status === 'rollout'">
              <div class="collect-detail__actions">
                <Btn size="sm" :disabled="working || target.manuallyConfirmed" @click="emit('report', target, 'confirm')">
                  {{ t('Record confirmation') }}
                </Btn>
                <Btn size="sm" :disabled="working" @click="emit('report', target, 'failure')">{{ t('Record failure') }}</Btn>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </Section>
</template>

<style scoped>
.collect-detail__facts { margin: 0; display: flex; flex-wrap: wrap; gap: 12px 24px; }
.collect-detail__facts dt { color: var(--sw-fg-2); }
.collect-detail__facts dd { margin: 3px 0 0; font-family: var(--sw-mono); overflow-wrap: anywhere; }
.collect-detail__scroll { overflow-x: auto; }
.collect-detail__id { font-family: var(--sw-mono); }
.collect-detail__actions { display: flex; gap: 5px; }
.collect-detail__rollback { color: var(--rr-warn); }
</style>
