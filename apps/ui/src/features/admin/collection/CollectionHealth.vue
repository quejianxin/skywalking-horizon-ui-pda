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
import Section from '@/components/primitives/Section.vue';
import { timestampLabel } from '@/utils/formatters';
import type { CollectionOverview } from '@/api/scopes/collection';

const props = defineProps<{ overview: CollectionOverview; limit: number }>();
const { t, n } = useI18n();
const COUNTERS = {
  receivedBatchCount: 'Received batches',
  receivedEventCount: 'Received events',
  rejectedBatchCount: 'Rejected batches',
  failedEventCount: 'Failed events',
  cleanedObjectCount: 'Objects cleaned up',
} as const;

function unavailable(state: 'available' | 'unconfigured' | 'unavailable') {
  return state === 'unconfigured' ? 'The intake connection is not configured.' : 'The intake service could not be read.';
}

function count(field: keyof typeof COUNTERS) {
  return props.overview.stats.data === null ? t('Unknown') : n(props.overview.stats.data[field]);
}
</script>

<template>
  <Section :title="t('Collection policy and intake')">
    <dl class="intake__facts">
      <div>
        <dt>{{ t('Effective policy version') }}</dt>
        <dd>{{ overview.policyVersion ?? t('Unknown') }}</dd>
      </div>
      <div v-for="(label, key) in COUNTERS" :key="key">
        <dt>{{ t(label) }}</dt>
        <dd>{{ count(key) }}</dd>
      </div>
    </dl>
    <p class="intake__note">{{ t('The policy version comes from deployment settings. Horizon cannot change Agent switches, thresholds or intervals.') }}</p>
    <p v-if="overview.stats.data === null" class="intake__note" role="status">{{ t(unavailable(overview.stats.state)) }}</p>
  </Section>

  <Section :title="t('Recent intake events')">
    <p v-if="overview.events.data === null" class="intake__note" role="status">{{ t(unavailable(overview.events.state)) }}</p>
    <template v-else>
      <p class="intake__note">{{ t('Showing up to {count} events, newest occurrence first.', { count: limit }) }}</p>
      <p v-if="overview.events.data.limited" class="intake__note" role="status">{{ t('The query reached its page limit. The latest events may be incomplete.') }}</p>
      <p v-if="!overview.events.data.items.length" class="intake__note">
        {{ t(overview.events.data.limited ? 'No events were found in the batches read.' : 'No intake events were found.') }}
      </p>
      <div v-else class="intake__scroll">
        <table class="sw-table" :aria-label="t('Recent intake events')">
          <thead><tr><th scope="col">{{ t('Event ID') }}</th><th scope="col">{{ t('Type') }}</th><th scope="col">{{ t('Status') }}</th><th scope="col">{{ t('Occurred at') }}</th></tr></thead>
          <tbody>
            <tr v-for="event in overview.events.data.items" :key="event.eventId">
              <td class="intake__id">{{ event.eventId }}</td>
              <td>{{ event.eventType }}</td><td>{{ event.status }}</td><td>{{ timestampLabel(event.occurredAt) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>
  </Section>
</template>

<style scoped>
.intake__facts {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(130px, 1fr));
  gap: 12px 20px;
  margin: 0;
}
.intake__facts dt, .intake__note { color: var(--sw-fg-2); }
.intake__facts dd {
  margin: 4px 0 0;
  overflow-wrap: anywhere;
  font: var(--sw-fw-semibold) var(--sw-fs-lg) var(--sw-mono);
  color: var(--sw-fg-0);
}
.intake__note { margin: 8px 0; }
.intake__scroll { overflow-x: auto; }
.intake__id { font-family: var(--sw-mono); }
</style>
