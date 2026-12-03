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
  调查任务提交表单。用户只提交来源、时间窗和一次问题；后续跳转由 BFF 的
  多轮引擎按已采证据自行决定，这里没有逐轮确认，也不允许在页面上扩大窗口。
-->
<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { INVESTIGATION_PLAYBOOK_IDS, type InvestigationPlaybookId, type InvestigationSearch, type LogTagFilter } from '@skywalking-horizon-ui/api-client';
import { playbookLabels } from './playbookLabels';
import { BffApiError, bff, type EsLogSourceSummary } from '@/api/client';
import DateTimeField from '@/components/primitives/DateTimeField.vue';
import { newRequestId } from '@/utils/request-id';

const props = defineProps<{ canReadOap: boolean; canReadExternal: boolean }>();
const emit = defineEmits<{ created: [id: string]; cancel: [] }>();
const { t } = useI18n();

type SourceKind = 'oap' | 'elasticsearch';
/** 校验失败时保留文案键，渲染时再翻译，切换语言不用重新提交。 */
interface FormProblem { key: string; params?: Record<string, string | number> }

const MAX_WINDOW_MS = 7 * 24 * 60 * 60 * 1_000;
const MAX_KEYWORDS = 10;
const MAX_TAGS = 10;
const QUESTION_CHARS = 500;
const KEYWORD_CHARS = 64;
const TAG_VALUE_CHARS = 256;
/** 与服务端标签键的字符集一致，避免提交后才报错。 */
const TAG_KEY = /^[A-Za-z0-9_.@-]+$/;

/** `DateTimeField` 的模型形如 `YYYY-MM-DDTHH:mm`，按本地时间解析。 */
function toLocalInput(ms: number): string {
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

const now = Date.now();
const source = ref<SourceKind>(props.canReadOap ? 'oap' : 'elasticsearch');
const selectedPlaybooks = ref<InvestigationPlaybookId[]>([]);
const start = ref(toLocalInput(now - 30 * 60_000));
const end = ref(toLocalInput(now));
const keywordsText = ref('');
const tagsText = ref('');
const queryText = ref('');
const question = ref('');
const sourceId = ref('');
const sources = ref<EsLogSourceSummary[]>([]);
const sourcesLoading = ref(false);
const sourcesFailed = ref(false);
const busy = ref(false);
const problem = ref<FormProblem | null>(null);
let sourcesLoaded = false;
/** 同一次提交沿用同一个幂等键；成功后再换新键。 */
let requestId: string | undefined;

const keywords = computed(() => keywordsText.value
  .split(/[,，]/)
  .map((word) => word.trim())
  .filter((word) => word.length > 0));

async function loadSources(): Promise<void> {
  if (!props.canReadExternal || sourcesLoaded || sourcesLoading.value) return;
  sourcesLoading.value = true;
  sourcesFailed.value = false;
  try {
    const list = await bff.logSearch.sources();
    if (!props.canReadExternal || source.value !== 'elasticsearch') return;
    sources.value = list.sources;
    sourceId.value ||= list.sources[0]?.id ?? '';
    sourcesLoaded = true;
  } catch {
    sourcesFailed.value = true;
  } finally {
    sourcesLoading.value = false;
  }
}

watch([source, () => props.canReadExternal, () => props.canReadOap], ([kind, external, oap]) => {
  if (!external) {
    sources.value = [];
    sourcesLoaded = false;
    sourceId.value = '';
  }
  if (kind === 'elasticsearch' && !external && oap) source.value = 'oap';
  if (kind === 'oap' && !oap && external) source.value = 'elasticsearch';
  if (kind === 'elasticsearch' && external) void loadSources();
}, { immediate: true });

function parseTags(): { tags: LogTagFilter[]; problem: FormProblem | null } {
  const tags: LogTagFilter[] = [];
  for (const raw of tagsText.value.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const at = line.indexOf('=');
    if (at <= 0) return { tags: [], problem: { key: 'Each tag line must be key=value.' } };
    const key = line.slice(0, at).trim();
    const value = line.slice(at + 1).trim();
    if (!TAG_KEY.test(key)) {
      return { tags: [], problem: { key: 'A tag key may contain only letters, digits, _, ., -, and @.' } };
    }
    if (value.length > TAG_VALUE_CHARS) {
      return { tags: [], problem: { key: 'A tag value is limited to 256 characters.' } };
    }
    tags.push({ key, value });
  }
  if (tags.length > MAX_TAGS) return { tags: [], problem: { key: 'Use at most 10 tags.' } };
  return { tags, problem: null };
}

function buildSearch(): { search: InvestigationSearch | null; problem: FormProblem | null } {
  const startMs = new Date(start.value).getTime();
  const endMs = new Date(end.value).getTime();
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    return { search: null, problem: { key: 'Choose a start and end time.' } };
  }
  if (endMs <= startMs) {
    return { search: null, problem: { key: 'The end of the range must come after its start.' } };
  }
  if (endMs - startMs > MAX_WINDOW_MS) {
    return { search: null, problem: { key: 'The investigation window is limited to 7 days.' } };
  }
  if (source.value === 'elasticsearch') {
    if (!sourceId.value) return { search: null, problem: { key: 'Choose a datasource.' } };
    return {
      search: {
        source: 'elasticsearch', sourceId: sourceId.value,
        query: queryText.value.trim(), startMs, endMs,
      },
      problem: null,
    };
  }
  if (keywords.value.length > MAX_KEYWORDS) {
    return { search: null, problem: { key: 'Use at most 10 keywords.' } };
  }
  if (keywords.value.some((word) => word.length > KEYWORD_CHARS)) {
    return { search: null, problem: { key: 'A keyword is limited to 64 characters.' } };
  }
  const parsed = parseTags();
  if (parsed.problem) return { search: null, problem: parsed.problem };
  return { search: { source: 'oap', keywords: keywords.value, tags: parsed.tags, startMs, endMs }, problem: null };
}

function validate(): { search: InvestigationSearch | null; question: string; problem: FormProblem | null } {
  const built = buildSearch();
  if (built.problem) return { search: null, question: '', problem: built.problem };
  const text = question.value.trim();
  if (!text) return { search: null, question: '', problem: { key: 'Describe what you want to find out.' } };
  if (text.length > QUESTION_CHARS) {
    return { search: null, question: '', problem: { key: 'The question is limited to 500 characters.' } };
  }
  return { search: built.search, question: text, problem: null };
}

function errorProblem(error: unknown): FormProblem {
  if (!(error instanceof BffApiError)) return { key: 'Could not start the investigation.' };
  if (error.status === 400) {
    const body = error.body as { message?: unknown } | null;
    return typeof body?.message === 'string'
      ? { key: 'The log query is invalid: {err}', params: { err: body.message } }
      : { key: 'The investigation request is invalid.' };
  }
  if (error.status === 403) return { key: source.value === 'oap'
    ? 'Investigating logs requires read access to every layer.' : 'You do not have permission to investigate this log source.' };
  if (error.status === 422) return { key: 'That log datasource is unavailable.' };
  if (error.status === 429) return { key: 'The diagnosis queue is full. Try again later.' };
  return { key: 'Could not start the investigation.' };
}

async function submit(): Promise<void> {
  if (busy.value || !(source.value === 'oap' ? props.canReadOap : props.canReadExternal)) return;
  const checked = validate();
  if (checked.problem || !checked.search) {
    problem.value = checked.problem;
    return;
  }
  busy.value = true;
  problem.value = null;
  try {
    requestId ??= newRequestId();
    const task = await bff.diagnosisTasks.create({
      requestId, mode: 'investigation', search: checked.search, question: checked.question,
      ...(selectedPlaybooks.value.length ? { playbook: [...selectedPlaybooks.value] } : {}),
    });
    requestId = undefined;
    emit('created', task.id);
  } catch (error) {
    problem.value = errorProblem(error);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <form class="inv-form" @submit.prevent="submit">
    <div class="inv-row">
      <label>{{ t('Log source') }}
        <select v-model="source">
          <option v-if="canReadOap" value="oap">{{ t('OAP logs') }}</option>
          <option v-if="canReadExternal" value="elasticsearch">{{ t('Elasticsearch datasource') }}</option>
        </select>
      </label>
      <label v-if="source === 'elasticsearch'">{{ t('Datasource') }}
        <select v-model="sourceId" :disabled="sourcesLoading || sources.length === 0">
          <option v-if="sources.length === 0" value="">
            {{ sourcesLoading ? t('Loading…') : t('No log datasource is configured. An administrator adds one under Log sources.') }}
          </option>
          <option v-for="item in sources" :key="item.id" :value="item.id">{{ item.name }}</option>
        </select>
      </label>
    </div>

    <p v-if="source === 'elasticsearch' && sourcesFailed" class="inv-error" role="alert">
      {{ t('Failed to load the log datasources.') }}
    </p>

    <div class="inv-row">
      <label>{{ t('Start') }}<DateTimeField v-model="start" :aria-label="t('Start')" /></label>
      <label>{{ t('End') }}<DateTimeField v-model="end" :aria-label="t('End')" /></label>
    </div>

    <template v-if="source === 'oap'">
      <label>{{ t('Keywords (comma separated)') }}
        <input v-model="keywordsText" spellcheck="false" :placeholder="t('timeout, orderId, payment')" />
      </label>
      <label>{{ t('Tags (one key=value per line)') }}
        <textarea v-model="tagsText" rows="2" spellcheck="false" placeholder="env=prod · region=cn" />
        <span class="inv-hint">{{ t('Leave both empty to read every log in the window.') }}</span>
      </label>
    </template>
    <label v-else>{{ t('Query') }}
      <input v-model="queryText" spellcheck="false" :placeholder="t('level:ERROR AND message:/timeout|reset/')" />
      <span class="inv-hint">{{ t('Full text, field:value, AND / OR / NOT and field:/regex/. An empty query matches every log in the window.') }}</span>
    </label>

    <fieldset class="inv-playbooks">
      <legend>{{ t('Playbooks (optional)') }}</legend>
      <label v-for="item in INVESTIGATION_PLAYBOOK_IDS" :key="item">
        <input v-model="selectedPlaybooks" type="checkbox" :value="item" :disabled="busy" />
        {{ t(playbookLabels[item]) }}
      </label>
    </fieldset>

    <label>{{ t('What do you want to find out?') }}
      <textarea v-model="question" rows="3" :maxlength="QUESTION_CHARS"
        :placeholder="t('For example: why did order creation time out around 10:32?')" />
    </label>

    <p class="inv-hint">
      {{ t('The investigation runs read-only queries in the chosen window and picks each next query from the evidence collected so far. It does not ask for confirmation between steps.') }}
    </p>
    <p v-if="problem" class="inv-error" role="alert">{{ t(problem.key, problem.params ?? {}) }}</p>

    <div class="inv-actions">
      <button type="submit" class="sw-btn is-primary" :disabled="busy">
        {{ busy ? t('Starting investigation…') : t('Start investigation') }}
      </button>
      <button type="button" class="sw-btn" @click="emit('cancel')">{{ t('Cancel') }}</button>
    </div>
  </form>
</template>

<style scoped>
.inv-form { display: grid; gap: 10px; }
.inv-form label { display: grid; gap: 4px; color: var(--sw-fg-2); font-size: 11px; }
.inv-row { display: flex; flex-wrap: wrap; gap: 10px; }
.inv-row > label { flex: 1 1 200px; min-width: 0; }
.inv-form input,
.inv-form select,
.inv-form textarea {
  min-height: 28px;
  padding: 5px 8px;
  background: var(--sw-bg-2);
  border: 1px solid var(--sw-line-2);
  border-radius: 5px;
  color: var(--sw-fg-0);
  font: inherit;
  font-size: 12px;
}
.inv-form textarea { resize: vertical; }
.inv-playbooks { display: flex; flex-wrap: wrap; gap: 4px 16px; border: 1px solid var(--sw-line-2); border-radius: 5px; }
.inv-playbooks legend { color: var(--sw-fg-2); }
.inv-playbooks label { display: flex; align-items: center; }
.inv-playbooks input { min-height: auto; accent-color: var(--sw-accent); }
.inv-form input:focus,
.inv-form select:focus,
.inv-form textarea:focus { outline: none; border-color: var(--sw-accent); }
.inv-hint { margin: 0; color: var(--sw-fg-2); font-size: 11px; }
.inv-error { margin: 0; color: var(--sw-err); }
.inv-actions { display: flex; flex-wrap: wrap; gap: 8px; }
</style>
