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
import type { LogRuleEngineStatus } from '@skywalking-horizon-ui/api-client';
import { useI18n } from 'vue-i18n';
import Pill from '@/components/primitives/Pill.vue';
import { timestamp } from './labels';

const { t } = useI18n();
defineProps<{ status: LogRuleEngineStatus }>();
</script>

<template>
  <section class="log-alerts sw-card la-panel">
    <header class="la-row">
      <h2>{{ t('Evaluation engine') }}</h2>
      <Pill :tone="status.engine.running ? 'ok' : 'warn'">
        {{ t(!status.enabled ? 'Not configured' : status.engine.running ? 'Running' : 'Not running') }}
      </Pill>
    </header>
    <dl v-if="status.enabled" class="la-details">
      <div><dt>{{ t('Last engine tick') }}</dt><dd>{{ timestamp(status.engine.lastTickAt) }}</dd></div>
      <div><dt>{{ t('Pending notifications') }}</dt><dd>{{ status.engine.pendingNotifications }}</dd></div>
      <div><dt>{{ t('Failed notifications') }}</dt><dd>{{ status.engine.failedNotifications }}</dd></div>
      <div><dt>{{ t('Notification channels') }}</dt><dd>{{ status.channels.map(({ id }) => id).join(', ') || t('None') }}</dd></div>
    </dl>
    <p v-if="status.engine.lastError" role="alert" class="la-error">{{ status.engine.lastError }}</p>
  </section>
</template>
