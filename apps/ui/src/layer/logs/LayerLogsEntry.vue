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
import { computed, defineAsyncComponent, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute } from 'vue-router';
import Btn from '@/components/primitives/Btn.vue';
import { useAuthStore } from '@/state/auth';
import LayerLogsView from './LayerLogsView.vue';

const LogSearchView = defineAsyncComponent(() => import('./LogSearchView.vue'));
const { t } = useI18n({ useScope: 'global' });
const route = useRoute();
const auth = useAuthStore();
const canReadEs = computed(() => auth.hasVerb('logs:read') && auth.hasVerb('external-logs:read'));
const source = ref<'oap' | 'es'>('oap');
const showEs = computed(() => canReadEs.value && source.value === 'es');
watch([() => route.path, canReadEs], () => { source.value = 'oap'; });
</script>

<template>
  <div v-if="canReadEs" class="source-picker" role="group" :aria-label="t('Source')">
    <Btn size="sm" :kind="showEs ? 'ghost' : 'primary'" :aria-pressed="!showEs" @click="source = 'oap'">OAP</Btn>
    <Btn size="sm" :kind="showEs ? 'primary' : 'ghost'" :aria-pressed="showEs" @click="source = 'es'">Elasticsearch</Btn>
  </div>
  <LogSearchView v-if="showEs" />
  <LayerLogsView v-else />
</template>

<style scoped>
.source-picker {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 10px 16px 0;
}
</style>
