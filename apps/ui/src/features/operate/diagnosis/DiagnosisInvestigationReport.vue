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
<!--
  历史报告只展示留存的只读查询及证据，不访问原始日志；排查手册的结果不代表已确认根因。
-->
<script setup lang="ts">
import { computed, useId } from 'vue';
import { useI18n } from 'vue-i18n';
import type {
  InvestigationAssessment, InvestigationEvidence, InvestigationEvidenceLink, InvestigationRelation, InvestigationStep,
  LogInvestigationProgress, LogInvestigationReport,
} from '@skywalking-horizon-ui/api-client';
import { timestampLabel } from '@/utils/formatters';
import { playbookLabels } from './playbookLabels';

const props = defineProps<{ report: LogInvestigationProgress & { stop?: LogInvestigationReport['stop'] } }>();
const { t } = useI18n();
const assessments = computed(() => [
  ...(props.report.assessment ? [props.report.assessment] : []),
  ...(props.report.additionalAssessments ?? []),
]);
const evidencePrefix = useId();
const evidenceStep = computed(() => {
  const indexById = new Map<string, number>();
  props.report.steps.forEach((step, index) => {
    for (const row of step.evidence) if (!indexById.has(row.key)) indexById.set(row.key, index);
  });
  return indexById;
});
const target = (id: string) => `${evidencePrefix}-${id}`;
const assessmentLabels: Record<InvestigationAssessment['status'], string> = {
  supported: 'Supported by sampled evidence',
  contradicted: 'Contrary evidence observed',
  inconclusive: 'Insufficient or conflicting evidence',
};
const basisLabels: Record<InvestigationEvidenceLink['basis'], string> = {
  'trace-id': 'Same Trace ID',
  'namespaced-request-id': 'Same request ID and namespace',
  'business-key': 'Business key candidate',
};

const stopLabels: Record<LogInvestigationReport['stop'], string> = {
  'model-stop': 'The model found no further useful query.',
  'rules-only': 'The model was unavailable; only rule-based steps ran.',
  'model-unavailable': 'The model was unavailable. The collected evidence is preserved.',
  'no-next-query': 'No further query could be derived from the collected evidence.',
  'query-limit': 'The query budget for this investigation is exhausted.',
  deadline: 'The time limit for the investigation was reached.',
  'source-unavailable': 'The log source became unavailable. The investigation stopped.',
};
const reasonLabels: Record<InvestigationStep['reason'], string> = {
  initial: 'Initial search',
  'alternate-terms': 'Alternate keywords',
  'exact-trace': 'Trace ID follow-up',
  'exact-request': 'Request ID follow-up',
  'nearby-instance': 'Nearby logs on the same instance',
  'check-symptom': 'Symptom keyword search',
};
const statusLabels: Record<InvestigationStep['status'], string> = {
  ok: 'Complete',
  partial: 'Partial',
  unavailable: 'Unavailable',
};
const relationLabels: Record<InvestigationRelation, string> = {
  'search-match': 'Matched the query',
  'exact-trace': 'Exact Trace ID',
  'exact-request': 'Exact request ID',
  'possibly-related': 'Possibly related',
};

const sourceLabel = computed(() => {
  const { source } = props.report;
  if (source.kind === 'elasticsearch') return `${t('Elasticsearch')} · ${source.name} · ${source.index}`;
  return source.stage === 'cold' ? t('OAP · cold stage') : t('OAP · default stage');
});

function querySummary(step: InvestigationStep): string {
  const parts: string[] = [];
  if (step.query.expression) parts.push(step.query.expression);
  if (step.query.keywords?.length) parts.push(step.query.keywords.join(', '));
  if (step.query.tags?.length) parts.push(step.query.tags.map((tag) => `${tag.key}=${tag.value}`).join(', '));
  if (step.query.traceId) parts.push(`traceId=${step.query.traceId}`);
  if (step.query.serviceId) parts.push(`serviceId=${step.query.serviceId}`);
  if (step.query.instanceId) parts.push(`instanceId=${step.query.instanceId}`);
  if (step.query.exactFields?.length) {
    parts.push(step.query.exactFields.map(({ field, value }) => `${field}=${value}`).join(', '));
  }
  return parts.join(' · ') || '—';
}

function hitsLabel(step: InvestigationStep): string {
  if (step.status === 'unavailable') return t('Nothing was read from the source.');
  return step.total === null
    ? t('{n} rows read', { n: step.evidence.length })
    : t('{n} hits', { n: step.total });
}

function pair(...values: (string | null)[]): string {
  const kept = values.filter((value): value is string => value !== null && value !== '');
  return kept.length > 0 ? kept.join(' · ') : '—';
}

function locatorOf(log: InvestigationEvidence): string {
  if (log.locator.kind === 'elasticsearch') return `${log.locator.index}/${log.locator.id}`;
  return pair(log.locator.serviceId, log.locator.instanceId, log.locator.traceId);
}
</script>

<template>
  <section class="inv-report">
    <div class="inv-report-head">
      <p><strong>{{ t('Log investigation') }}</strong> · {{ sourceLabel }}</p>
      <p>{{ t('Window') }}: {{ timestampLabel(report.window.startMs) }} – {{ timestampLabel(report.window.endMs) }}</p>
      <p>{{ t('Question signals') }}: {{ report.intent.length ? report.intent.join(', ') : t('none') }}</p>
      <template v-if="report.incidentScope">
        <p>{{ t('This reads the current data for the original window. It does not replay the original index snapshot.') }}</p>
        <p>{{ t('Rule version') }}: {{ report.incidentScope.ruleVersion }} · {{ t('Group') }}:
          <code v-if="report.incidentScope.groups.length">{{ report.incidentScope.groups.map(({ field, value }) => `${field}=${value ?? t('missing')}`).join(', ') }}</code>
          <span v-else>{{ t('Ungrouped') }}</span>
        </p>
        <p v-if="report.incidentScope.denominatorQuery">{{ t('Denominator query (SLS syntax)') }}: <code>{{ report.incidentScope.denominatorQuery }}</code></p>
      </template>
      <p v-if="report.stop">{{ t(stopLabels[report.stop]) }}</p>
      <p v-if="report.modelFallback && report.modelFallback !== report.stop">{{ t(stopLabels[report.modelFallback]) }}</p>
      <p>{{ t('Steps are read-only searches. They do not establish a root cause; missing evidence is not proof of absence.') }}</p>
    </div>

    <section v-for="assessment in assessments" :key="assessment.playbookId" class="sw-card inv-step">
      <p><strong>{{ t('Playbook') }}</strong> · {{ t(playbookLabels[assessment.playbookId]) }} · <code>{{ assessment.playbookId }} · v{{ assessment.version }}</code></p>
      <p>{{ t(assessmentLabels[assessment.status]) }}</p>
      <p>{{ t('Playbook findings do not establish a root cause.') }}</p>
      <p v-if="assessment.nextCheck">{{ assessment.nextCheck }}</p>
      <p v-if="assessment.supportEvidenceIds.length" class="inv-wrap">
        {{ t('Supporting evidence') }}:
        <a v-for="id in assessment.supportEvidenceIds" :key="id" :href="`#${target(id)}`">{{ id }}</a>
      </p>
      <p v-if="assessment.contradictEvidenceIds.length" class="inv-wrap">
        {{ t('Contrary evidence observed') }}:
        <a v-for="id in assessment.contradictEvidenceIds" :key="id" :href="`#${target(id)}`">{{ id }}</a>
      </p>
    </section>

    <section v-if="report.links" class="sw-card inv-step">
      <strong>{{ t('Related evidence') }}</strong>
      <p v-if="!report.links.length" class="inv-note">{{ t('No observed evidence links.') }}</p>
      <p v-for="link in report.links" :key="`${link.from}-${link.to}`" class="inv-wrap">
        {{ t(basisLabels[link.basis]) }}:
        <a :href="`#${target(link.from)}`">{{ link.from }}</a>
        <span aria-hidden="true"> → </span>
        <a :href="`#${target(link.to)}`">{{ link.to }}</a>
      </p>
    </section>

    <section v-for="(step, index) in report.steps" :key="index" class="sw-card inv-step">
      <header class="inv-step-head">
        <strong>{{ t('Step {n}', { n: index + 1 }) }} · {{ t(reasonLabels[step.reason]) }}</strong>
        <span v-if="step.selectedByModel" class="sw-badge">{{ t('AI Assistant') }}</span>
        <span class="sw-badge">{{ t(statusLabels[step.status]) }}</span>
        <span v-if="step.queryId" class="inv-meta">{{ t('Query ID') }}: <code>{{ step.queryId }}</code></span>
        <span v-if="step.capturedAt" class="inv-meta">{{ t('captured {when}', { when: timestampLabel(step.capturedAt) }) }}</span>
        <span class="inv-meta">{{ hitsLabel(step) }}</span>
        <span class="inv-meta">{{ timestampLabel(step.startMs) }} – {{ timestampLabel(step.endMs) }}</span>
      </header>
      <p class="inv-query">{{ t('Query') }}: <code>{{ querySummary(step) }}</code></p>
      <p v-if="step.status === 'partial'" class="inv-note">{{ t('Only the first page of results is shown.') }}</p>
      <div v-if="step.evidence.length > 0" class="inv-evidence">
        <table class="sw-table">
          <thead>
            <tr>
              <th>{{ t('Evidence ID') }}</th>
              <th>{{ t('Time') }}</th>
              <th>{{ t('Level') }}</th>
              <th>{{ t('Service / instance') }}</th>
              <th>{{ t('Logger / exception') }}</th>
              <th>{{ t('Signals') }}</th>
              <th>{{ t('Relation') }}</th>
              <th>{{ t('Locator') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="log in step.evidence" :key="log.key">
              <td :id="evidenceStep.get(log.key) === index ? target(log.key) : undefined"><code>{{ log.key }}</code></td>
              <td>{{ timestampLabel(log.timestamp) }}</td>
              <td>{{ log.level ?? '—' }}</td>
              <td>{{ pair(log.service, log.instance) }}</td>
              <td class="inv-wrap">{{ pair(log.logger, log.exception) }}</td>
              <td>{{ log.signals.length > 0 ? log.signals.join(', ') : '—' }}</td>
              <td>{{ t(relationLabels[log.relation]) }}</td>
              <td class="inv-wrap"><code>{{ locatorOf(log) }}</code></td>
            </tr>
          </tbody>
        </table>
        <p class="inv-note">
          {{ t('The report keeps the evidence fields but not the full log text. The locator identifies the original record.') }}
        </p>
      </div>
      <p v-else class="inv-note">{{ t('No rows were returned for this step.') }}</p>
    </section>
  </section>
</template>

<style scoped>
.inv-report { display: grid; gap: 10px; }
.inv-report-head { display: grid; gap: 2px; }
.inv-report p { margin: 0; }
.inv-step { padding: 10px 12px; display: grid; gap: 6px; }
.inv-step-head { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.inv-meta { color: var(--sw-fg-2); font-size: 11px; }
.inv-query { overflow-wrap: anywhere; }
.inv-evidence { overflow-x: auto; }
.inv-wrap { overflow-wrap: anywhere; min-width: 10rem; }
.inv-note { color: var(--sw-fg-2); font-size: 11px; }
.inv-step a + a { margin-inline-start: 8px; }
.inv-step td:target { outline: 1px solid var(--sw-accent); }
</style>
