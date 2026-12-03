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
import { ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { bff, describeApiError } from '@/api/client';
import type { GoldenEvaluation, PolicyTool, RuleId, ToolResult } from '@/api/scopes/diagnosis-policy';
import { POLICY_RULE_LABEL } from './DiagnosisPolicyLabels';

const props = defineProps<{ tools: PolicyTool[] | null; toolLoading: boolean; toolError: string | null; canRun: boolean; canEvaluate: boolean }>();
const { t } = useI18n();
const selectedRule = ref<RuleId | ''>('');
const toolResult = ref<ToolResult | null>(null);
const evaluation = ref<GoldenEvaluation | null>(null);
const pending = ref<'tool' | 'evaluate' | null>(null);
const error = ref<string | null>(null);

watch(selectedRule, () => { toolResult.value = null; });

async function runTool(tool: PolicyTool): Promise<void> {
  const rule = selectedRule.value;
  if (pending.value || !rule || !props.canRun || !tool.parameters.ruleId.includes(rule)) return;
  pending.value = 'tool';
  toolResult.value = null;
  error.value = null;
  try {
    toolResult.value = await bff.diagnosisPolicy.runTool(tool.id, rule);
  } catch (err) {
    error.value = describeApiError(err);
  } finally {
    pending.value = null;
  }
}

async function evaluate(): Promise<void> {
  if (pending.value || !props.canEvaluate) return;
  pending.value = 'evaluate';
  evaluation.value = null;
  error.value = null;
  try {
    evaluation.value = await bff.diagnosisPolicy.evaluate();
  } catch (err) {
    error.value = describeApiError(err);
  } finally {
    pending.value = null;
  }
}
</script>

<template>
  <section class="diag-policy__section" :aria-label="t('Diagnosis tools and evaluation')">
    <h3>{{ t('Diagnosis tools and evaluation') }}</h3>
    <p v-if="error" role="alert" class="diag-policy__error">{{ error }}</p>
    <p v-if="toolError" role="alert" class="diag-policy__error">{{ toolError }}</p>
    <p v-else-if="toolLoading" role="status">{{ t('Loading…') }}</p>
    <div v-for="tool in tools ?? []" :key="tool.id">
      <p><code>{{ tool.id }}</code> · {{ t(tool.description) }}</p>
      <form v-if="canRun" class="diag-policy__form" @submit.prevent="runTool(tool)">
        <label>
          {{ t('Native rule') }}
          <select v-model="selectedRule" :disabled="pending !== null" required>
            <option disabled value="">{{ t('Select a rule') }}</option>
            <option v-for="rule in tool.parameters.ruleId" :key="rule" :value="rule">{{ t(POLICY_RULE_LABEL[rule]) }}</option>
          </select>
        </label>
        <button type="submit" :disabled="pending !== null || !selectedRule">{{ t('Run read-only tool') }}</button>
      </form>
    </div>
    <p v-if="pending === 'tool'" role="status">{{ t('Running read-only tool…') }}</p>
    <p v-else-if="canRun && toolResult" role="status">
      <strong>{{ t(toolResult.title) }} ({{ toolResult.ruleId }})</strong> · {{ t(toolResult.detail) }}
    </p>
    <template v-if="canEvaluate">
      <p class="diag-policy__muted">{{ t('Golden samples run the native rules on synthetic traces. They do not call a model or OAP.') }}</p>
      <button type="button" :disabled="pending !== null" @click="evaluate">{{ t('Run golden-sample evaluation') }}</button>
      <p v-if="pending === 'evaluate'" role="status">{{ t('Running golden-sample evaluation…') }}</p>
      <div v-else-if="evaluation" role="status">
        <p>{{ t('{passed} of {total} golden samples passed', { passed: evaluation.passed, total: evaluation.total }) }}</p>
        <ul class="diag-policy__entries">
          <li v-for="sample in evaluation.cases" :key="sample.id" class="diag-policy__bar">
            <strong>{{ t(POLICY_RULE_LABEL[sample.rule]) }}</strong>
            <span class="diag-policy__tag" :class="sample.hit ? 'diag-policy__success' : 'diag-policy__error'">
              {{ sample.hit ? t('Passed') : t('Failed') }}
            </span>
            <code>{{ sample.rule }}</code><code>{{ sample.rulesVersion }}</code>
          </li>
        </ul>
      </div>
    </template>
  </section>
</template>
