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
import { ref } from 'vue';
import { useI18n } from 'vue-i18n';
import AgentDeliveryPanel from './AgentDeliveryPanel.vue';
import AgentSetupGuide from './AgentSetupGuide.vue';

const { t } = useI18n();
const MODES = {
  vm: 'First setup on a VM (bare JVM)',
  docker: 'First setup with Docker',
  upgrade: 'Change version on a registered host',
} as const;
const mode = ref<keyof typeof MODES>('vm');
const confirmationOpen = ref(false);
</script>

<template>
  <section class="agent-deployment" aria-labelledby="agent-deployment-heading">
    <header>
      <h2 id="agent-deployment-heading">{{ t('Agent deployment') }}</h2>
      <p>{{ t('Choose how to deploy the SkyWalking Java Agent.') }}</p>
    </header>
    <fieldset class="agent-deployment__modes" :disabled="confirmationOpen">
      <legend>{{ t('Deployment method') }}</legend>
      <label v-for="(label, key) in MODES" :key="key">
        <input v-model="mode" type="radio" name="agent-deployment-mode" :value="key" />
        {{ t(label) }}
      </label>
    </fieldset>
    <AgentDeliveryPanel v-if="mode === 'upgrade'" @confirmation="confirmationOpen = $event" />
    <AgentSetupGuide v-else :mode="mode" />
  </section>
</template>

<style scoped>
.agent-deployment { display: grid; gap: 12px; min-width: 0; padding: 12px; border: 1px solid var(--sw-line-2); border-radius: var(--rr-radius-md); }
.agent-deployment h2 { margin: 0; font-size: var(--sw-fs-md); color: var(--sw-fg-0); }
.agent-deployment p { margin: 4px 0 0; color: var(--sw-fg-2); }
.agent-deployment__modes { display: flex; flex-wrap: wrap; gap: 6px; min-width: 0; padding: 0; margin: 0; border: 0; }
.agent-deployment__modes legend { margin-bottom: 6px; padding: 0; color: var(--sw-fg-1); }
.agent-deployment__modes label {
  display: inline-flex; align-items: center; gap: 6px; padding: 5px 9px;
  border: 1px solid var(--sw-line-2); border-radius: var(--rr-radius-md); cursor: pointer;
}
.agent-deployment__modes label:has(input:checked) { background: var(--sw-bg-2); border-color: var(--sw-accent); }
.agent-deployment__modes input { margin: 0; accent-color: var(--sw-accent); }
</style>
