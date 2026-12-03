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
import { computed, ref, toRef, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import {
  bff,
  BffApiError,
  describeApiError,
  type AlarmMessage,
  type AlarmsResponse,
} from '@/api/client';
import { useOapInfo } from '@/shell/useOapInfo';
import { ALARM_PAGES_QUERY_KEY } from '@/shell/useAlarmPages';
import { useAuthStore } from '@/state/auth';
import AlarmsTimeline from '@/components/charts/AlarmsTimeline.vue';
import AlarmDetailPanel from './AlarmDetailPanel.vue';
import AlarmWindowPicker from './AlarmWindowPicker.vue';
import AlarmFilterRow from './AlarmFilterRow.vue';
import ExternalAlarmIncidents from './ExternalAlarmIncidents.vue';
import { useExternalAlarmIncidents } from './useExternalAlarmIncidents';
import { useAlarmWindow, presetFromMs } from './useAlarmWindow';
import { useAlarmFilters } from './useAlarmFilters';
import { useAlarmPage, type AlarmPageState } from './useAlarmPage';
import { OTHER_CHIP, canonicalPin, chipKeyOf, prettyLayer, useAlarmPins } from './useAlarmPins';
import { formatAlarmEntity } from '@/utils/alarmEntity';
import {
  alarmIncidentKey,
  alarmLayerKeys,
  alarmOwners,
  mergeIncidents,
  type AlarmIncident,
} from '@/utils/alarmIncidents';

const props = defineProps<{ pageId?: string }>();

const { t } = useI18n();
const auth = useAuthStore();
const route = useRoute();
const router = useRouter();
const canReadNative = computed(() => auth.hasVerbOnSomeLayer('alarms:read'));
// 命名告警页的 OAP 图层固定，不能把外部事件混入这些范围。
const canReadExternal = computed(() => !props.pageId && auth.hasVerb('incident:read'));
const hasBothSources = computed(() => canReadNative.value && canReadExternal.value);
const source = computed({
  get: () => {
    if (!hasBothSources.value) return canReadExternal.value ? 'external-es' : 'oap';
    const requested = route.query.source;
    return requested === 'external-es' || requested === 'oap' ? requested : 'all';
  },
  set: (value: string) => {
    void router.replace({ query: { ...route.query, source: value === 'all' ? undefined : value } });
  },
});
const showNative = computed(() => canReadNative.value && source.value !== 'external-es');
const showExternal = computed(() => canReadExternal.value && source.value !== 'oap');

const timeWindow = useAlarmWindow();
const { startTime, endTime, formatWindowLabel } = timeWindow;
const refreshRevision = ref(0);

const { capabilities } = useOapInfo();
const hasQueryAlarms = computed<boolean>(() => showNative.value && capabilities.value.queryAlarms);

const alarmPage = useAlarmPage(toRef(props, 'pageId'));
const pageReady = computed<boolean>(() => alarmPage.state.value === 'ready');
const pinsOnly = computed<boolean>(() => !alarmPage.isDefault.value);
/** The pins a named page's rows were read by, from the read itself. */
const listPins = ref<string[] | null>(null);
/** A named page draws the pins its rows were chosen by, so its tiles, tabs
 *  and filter choices cannot disagree with its list; before the first read,
 *  the pins the pages route served. */
const drawnPins = computed<readonly string[]>(() =>
  props.pageId && listPins.value ? listPins.value : alarmPage.pinnedLayers.value,
);
/** A named page's pins as the pages route serves them; empty on the default
 *  page, whose rows and choices do not depend on its pins. */
const servedPinsKey = computed<string>(() => (props.pageId ? alarmPage.pinnedLayers.value.join('|') : ''));

/* Each page's starting window is applied once, when it is first known; after
 * that the operator's picker choice wins and a refetch of the pages must not
 * snap it back. Arriving on another page applies that page's. A window that
 * is already the page's is left alone, so it is not read a second time.
 *
 * Declared before the alarms read, so on a page change it runs before the
 * read's key is looked at; the read is not fired for the old window first. */
let windowAppliedFor: string | null = null;
watch(
  [() => props.pageId ?? '', alarmPage.windowMs],
  ([key, ms]) => {
    if (ms === undefined || windowAppliedFor === key) return;
    const preset = presetFromMs(ms);
    if (timeWindow.windowMode.value !== preset) timeWindow.pickPreset(preset);
    windowAppliedFor = key;
  },
  { immediate: true },
);

const filters = useAlarmFilters(hasQueryAlarms, toRef(props, 'pageId'), servedPinsKey);
/** A named page offers only its own layers to filter by. */
const pageLayers = computed<string[] | null>(() =>
  props.pageId ? [...new Set(drawnPins.value.map((p) => canonicalPin(p)?.layer).filter((l): l is string => !!l))] : null,
);
const { applied } = filters;

/* The tiles and tabs narrow the rendered list (client-side, on top of
 * the fetched response). The selection lives in the URL `?layer=` so refresh
 * / share preserves it; a named page's sidebar link carries none, so moving
 * between pages starts unnarrowed. */
const chipLayer = computed<string>({
  get: () => {
    const key = chipKeyOf(route.query.layer);
    // A named page offers its pins alone; `?layer=` naming anything else selects nothing.
    if (!pinsOnly.value || key === '') return key;
    return drawnPins.value.some((p) => chipKeyOf(p) === key) ? key : '';
  },
  set: (v: string) => {
    router.replace({ query: { ...route.query, layer: v ? v : undefined } });
  },
});
function selectChip(key: string): void {
  chipLayer.value = key === chipLayer.value ? '' : key;
}

function keyFor(a: AlarmMessage): string {
  return `${alarmIncidentKey(a)}::${a.startTime}`;
}
const selectedAlarmKey = ref<string | null>(null);
const selectedRange = ref<{ startTime: number; endTime: number } | null>(null);

/* Picking an alarm and brushing a range are NOT mutually exclusive:
 * the operator typically brushes first to narrow the rows, then
 * clicks one to inspect. Clearing the brush on row-click yanked the
 * list out from under the click and surprised everyone. Now row
 * selection only sets the alarm; the brush survives so the list
 * stays narrowed. Brushing still clears any alarm selection (a new
 * brush implies the operator is re-narrowing, and the previously
 * selected alarm may not be in the new slice). */
function selectAlarm(key: string): void {
  selectedAlarmKey.value = key;
}
function selectRange(r: { startTime: number; endTime: number }): void {
  selectedRange.value = r;
  selectedAlarmKey.value = null;
}
function clearSelection(): void {
  selectedAlarmKey.value = null;
  selectedRange.value = null;
}

const NATIVE_PAGE_SIZE = 10;
// 对应 /api/alarms 的读取预算，超出时收窄筛选或时间范围，而不是请求无效页码。
const NATIVE_PAGE_LIMIT = 5_000 / NATIVE_PAGE_SIZE;
const page = ref(1);
const expandedIncidents = ref<Set<string>>(new Set());

function resetPageSelection(): void {
  clearSelection();
  expandedIncidents.value = new Set();
}

watch(page, resetPageSelection, { flush: 'sync' });
watch([applied, startTime, endTime, refreshRevision], () => {
  page.value = 1;
  resetPageSelection();
}, { flush: 'sync' });

const external = useExternalAlarmIncidents({ enabled: showExternal, startTime, endTime, refreshRevision });
const alarmsQuery = useQuery({
  enabled: computed(() => showNative.value && pageReady.value),
  // 命名页按 BFF 服务给当前用户的 pin 读取，pin 变更时旧数据不能复用。
  queryKey: computed(() => ['alarms', {
    startTime: startTime.value,
    endTime: endTime.value,
    page: props.pageId,
    pageNum: page.value,
    pageSize: NATIVE_PAGE_SIZE,
    layer: applied.value.layer || undefined,
    service: applied.value.service || undefined,
    normal: applied.value.service ? applied.value.serviceNormal : undefined,
    instance: applied.value.instance || undefined,
    endpoint: applied.value.endpoint || undefined,
    keyword: applied.value.keyword || undefined,
  }, servedPinsKey.value, refreshRevision.value] as const),
  queryFn: ({ queryKey: [, request], signal }): Promise<AlarmsResponse> => bff.alarms.list(request, signal),
  staleTime: Infinity,
  refetchOnWindowFocus: false,
});

/* The BFF no longer serves this named page to the reader: it was deleted, or
 * their grant changed, since the pages were read. The page is not available,
 * and the pages are read again so the sidebar stops offering it. */
const pageGone = computed<boolean>(() => {
  const err = alarmsQuery.error.value;
  if (!(err instanceof BffApiError) || err.status !== 404) return false;
  const body = err.body;
  return typeof body === 'object' && body !== null && (body as { error?: unknown }).error === 'alarm_page_not_found';
});
const queryClient = useQueryClient();
// Rows read by pins the pages route has not served yet: another admin
// re-pinned the page. The pages are read again, so its title, window and
// sidebar entry follow too.
watch(
  () => alarmsQuery.data.value,
  (d) => {
    listPins.value = props.pageId && d?.pinnedLayers ? d.pinnedLayers : null;
    if (listPins.value && listPins.value.join('|') !== alarmPage.pinnedLayers.value.join('|')) {
      void queryClient.invalidateQueries({ queryKey: ALARM_PAGES_QUERY_KEY });
    }
  },
  { immediate: true },
);
watch(pageGone, (gone) => {
  if (gone) void queryClient.invalidateQueries({ queryKey: ALARM_PAGES_QUERY_KEY });
});
const pageState = computed<AlarmPageState>(() => (pageGone.value ? 'missing' : alarmPage.state.value));

// A failed read shows as failed, not as a window with no alarms: the rows of
// the read before it are dropped and the tiles show no count. A read still in
// flight (a new window, another page) shows no count either, not a zero.
const readFailed = computed(() => alarmsQuery.isError.value);
const countsUnknown = computed(() => readFailed.value || alarmsQuery.isPending.value);
const alarms = computed<AlarmMessage[]>(() => (readFailed.value ? [] : alarmsQuery.data.value?.msgs ?? []));
const truncated = computed<boolean>(() => !readFailed.value && (alarmsQuery.data.value?.truncated ?? false));
// 当 BFF 耗尽扫描预算而未填满本页时，不能承诺下一页会有数据。
const hasNativeNext = computed(() => truncated.value && alarms.value.length === NATIVE_PAGE_SIZE && page.value < NATIVE_PAGE_LIMIT);
const isNativeReadCapped = computed(() => truncated.value && !hasNativeNext.value);
const kpi = (n: number): number | string => (countsUnknown.value ? '—' : n);

/** Events narrowed by the brushed time range. Drives the KPI + tab
 *  counts after incident merging. The tile / tab filter is applied
 *  LATER (on incidents), not here — otherwise every tile except the
 *  active one would zero out. */
const rangeScopedAlarms = computed<AlarmMessage[]>(() => {
  if (!selectedRange.value) return alarms.value;
  const { startTime: s, endTime: e } = selectedRange.value;
  return alarms.value.filter((a) => a.startTime >= s && a.startTime <= e);
});

/* ── Incident-merged view ────────────────────────────────────────
 * (entity, rule) → one incident. The page's counts + list operate
 * on incidents; the Timeline operates on raw events (so the
 * fire-then-recovered pattern stays visible).
 *
 * Per spec: an incident whose LATEST event has recoveryTime !== null
 * is "recovered" and does NOT count in totals / tabs / badges. */
const rangeIncidents = computed<AlarmIncident[]>(() =>
  mergeIncidents(rangeScopedAlarms.value),
);

const { totalCount, pinnedTiles, otherCount, tabs: listTabs, inChip } = useAlarmPins({
  pinnedLayers: drawnPins,
  incidents: rangeIncidents,
  chip: chipLayer,
  pinsOnly,
});

/** Row list uses the SAME incident merge as the counts: one row per
 *  (entity, rule). Re-firings of the same rule on the same entity
 *  collapse into a single row tagged "triggered N×"; the row's state
 *  reflects the latest firing (still firing or recovered). Recovered
 *  incidents stay visible in the list as recent history but already
 *  drop out of the counts. */
const filteredIncidents = computed<AlarmIncident[]>(() =>
  chipLayer.value ? rangeIncidents.value.filter((i) => inChip(i)) : rangeIncidents.value,
);

/* Expandable per-incident history — operators click the chevron to see
 * every individual firing/recovery on this (entity, rule) in time
 * order. Tracked by incident id; survives re-renders, cleared when the
 * page unmounts. The detail panel (right-side) keeps showing the latest
 * event regardless of which expanded sub-row is hovered. */
function isExpanded(id: string): boolean {
  return expandedIncidents.value.has(id);
}
function toggleExpanded(id: string): void {
  const next = new Set(expandedIncidents.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  expandedIncidents.value = next;
}

/** Per-state labels for the row. */
function stateBadgeLabel(inc: AlarmIncident): string {
  if (inc.state === 'recovered') {
    return inc.triggerCount > 1 ? `recovered · was triggered ${inc.triggerCount}×` : 'recovered';
  }
  if (inc.state === 'unstable') {
    const firingNow = inc.triggerCount - inc.recoveredCount;
    return `unstable · ${firingNow} firing, ${inc.recoveredCount} recovered`;
  }
  return inc.triggerCount > 1 ? `firing · triggered ${inc.triggerCount}×` : 'firing';
}
function stateBadgeClass(inc: AlarmIncident): string {
  if (inc.state === 'recovered') return 'is-ok';
  if (inc.state === 'unstable') return 'is-warn';
  return 'is-err';
}

/** Data feed for the timeline chart — selection-aware, range-IGNORANT.
 *  Brushing must not hide data outside the brush, otherwise the
 *  operator can't see other peaks to rebrush onto. The brush
 *  rectangle is the only visual marker for the selection. The
 *  timeline keeps every raw event (NOT incidents) so the firing /
 *  recovered pattern is fully visible. */
const timelineAlarms = computed<AlarmMessage[]>(() => {
  if (!chipLayer.value) return alarms.value;
  return alarms.value.filter((a) => inChip({ layerKeys: alarmLayerKeys(a), owners: alarmOwners(a) }));
});

const selectedAlarm = computed<AlarmMessage | null>(() => {
  const k = selectedAlarmKey.value;
  if (!k) return null;
  return alarms.value.find((a) => keyFor(a) === k) ?? null;
});

// 默认和命名页切换时，旧范围、筛选条件和页码都不能带进新请求。
watch(
  () => props.pageId,
  () => {
    timeWindow.resetEndToNow();
    filters.clearFilters();
    resetPageSelection();
    page.value = 1;
  },
  { flush: 'sync' },
);
watch(
  [() => props.pageId, servedPinsKey],
  ([id, pins], [prevId, prevPins]) => {
    if (id !== prevId || pins === prevPins) return;
    filters.clearFilters();
    resetPageSelection();
    page.value = 1;
  },
  { flush: 'sync' },
);

function formatRelative(ts: number): string {
  const delta = Date.now() - ts;
  if (delta < 0) return new Date(ts).toLocaleString();
  const s = Math.floor(delta / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m ago`;
  const d = Math.floor(h / 24);
  return `${d}d ${h % 24}h ago`;
}

const pageNote = computed<string | null>(() => {
  if (alarmPage.setupUnread.value) return t('The default alarm page could not be read, so no layers are pinned.');
  const n = alarmPage.hiddenPins.value;
  if (n === 0) return null;
  return n === 1
    ? t('{n} pinned layer is outside your access.', { n })
    : t('{n} pinned layers are outside your access.', { n });
});

const hasNoAlarmAccess = computed(() => !canReadNative.value && !canReadExternal.value);
const isRefreshing = computed(() =>
  (showNative.value && alarmsQuery.isFetching.value) || (showExternal.value && external.isFetching.value),
);
function onRefresh(): void {
  timeWindow.resetEndToNow();
  refreshRevision.value += 1;
}
</script>

<template>
  <div v-if="pageState !== 'ready' || hasNoAlarmAccess" class="ax">
    <header class="ax__head">
      <div><div class="ax__kicker">{{ t('Alarms') }}</div></div>
    </header>
    <div v-if="hasNoAlarmAccess && !props.pageId" class="ax__empty">{{ t('You do not have access to alarms.') }}</div>
    <div v-else-if="pageState === 'loading'" class="ax__empty">{{ t('loading…') }}</div>
    <div v-else class="ax__empty" :class="{ 'ax__empty--err': pageState === 'failed' }">
      {{ pageState === 'failed' ? alarmPage.failure.value : t('This alarm page does not exist or is not available to you.') }}
      <RouterLink to="/alarms">{{ t('Alarms') }}</RouterLink>
    </div>
  </div>
  <div v-else class="ax">
    <header class="ax__head">
      <div>
        <div class="ax__kicker">{{ t('Alarms') }}</div>
        <h1 class="ax__h1">{{ alarmPage.title.value ?? (canReadExternal ? t('Alarms') : t('Active alarms')) }}</h1>
        <p v-if="showNative" class="ax__lede">
          <i18n-t v-if="auth.hasVerb('alarm-setup:read')" keypath="{window}. Pinned layers come from {setupLink}. Click a tile or a tab to narrow the list; click a flag on the timeline to inspect one alarm; brush a region to slice the list to that window." tag="span" scope="global">
            <template #window>{{ formatWindowLabel() }}</template>
            <template #setupLink>
              <RouterLink to="/admin/alert-page-setup">{{ t('Alarm pages') }}</RouterLink>
            </template>
          </i18n-t>
          <span v-else>{{ t('{window}. Click a tile or a tab to narrow the list; click a flag on the timeline to inspect one alarm; brush a region to slice the list to that window.', { window: formatWindowLabel() }) }}</span>
        </p>
        <p v-else class="ax__lede">{{ formatWindowLabel() }}</p>
      </div>
      <div class="ax__header-actions">
        <AlarmWindowPicker :window="timeWindow" part="buttons" />
        <button
          type="button"
          class="ax__refresh"
          :disabled="isRefreshing"
          @click="onRefresh"
        >{{ isRefreshing ? t('refreshing…') : t('refresh') }}</button>
      </div>
    </header>

    <AlarmWindowPicker :window="timeWindow" part="editor" />

    <label v-if="hasBothSources" class="ax__source">
      {{ t('Source') }}
      <select v-model="source">
        <option value="all">{{ t('All') }}</option>
        <option value="oap">{{ t('OAP alarms') }}</option>
        <option value="external-es">{{ t('External log incidents') }}</option>
      </select>
    </label>

    <section v-if="showNative" class="ax__native" :aria-label="t('OAP alarms')">
      <h2 v-if="hasBothSources" class="ax__source-heading">{{ t('OAP alarms') }}</h2>
      <p class="ax__scope-note">{{ t('OAP counts, layer tabs and timeline reflect the events on this page.') }}</p>

      <div class="ax__kpis">
        <button
          type="button"
          class="ax__kpi ax__kpi--total"
          :class="{ active: !chipLayer }"
          @click="chipLayer = ''"
        >
          <div class="ax__kpi-label">{{ t('Active') }}</div>
          <div class="ax__kpi-val" :class="{ 'ax__kpi-val--err': totalCount > 0 }">{{ kpi(totalCount) }}</div>
          <div v-if="!countsUnknown" class="ax__kpi-sub">{{ rangeIncidents.length === 1 ? t('{n} incident', { n: rangeIncidents.length }) : t('{n} incidents', { n: rangeIncidents.length }) }}</div>
        </button>
        <button
          v-for="k in pinnedTiles"
          :key="k.key"
          type="button"
          class="ax__kpi"
          :class="{ active: chipLayer === k.key }"
          @click="selectChip(k.key)"
        >
          <!-- OAP service groups are case-sensitive, so the group part is not upper-cased. -->
          <div class="ax__kpi-label">
            <template v-if="k.groupsLabel"><span class="ax__kpi-group">{{ k.groupsLabel }}</span> · </template>{{ k.layerLabel }}
          </div>
          <div class="ax__kpi-val" :class="{ 'ax__kpi-val--err': k.count > 0 }">{{ kpi(k.count) }}</div>
        </button>
        <!-- "Other": the active incidents no pin matches. Rendered even at
             zero on the default page; a named page lists nothing else. -->
        <button
          v-if="!pinsOnly"
          type="button"
          class="ax__kpi"
          :class="{ active: chipLayer === OTHER_CHIP }"
          :title="t('Alarms in no pinned layer, including those no known service owns. An alarm counts under every layer its services are in, so the layer tiles can add up to more than Active.')"
          @click="selectChip(OTHER_CHIP)"
        >
          <div class="ax__kpi-label">{{ t('Other') }}</div>
          <div class="ax__kpi-val" :class="{ 'ax__kpi-val--err': otherCount > 0 }">{{ kpi(otherCount) }}</div>
        </button>
      </div>

      <p v-if="pageNote" class="ax__note">{{ pageNote }}</p>

      <AlarmFilterRow :filters="filters" :has-query-alarms="hasQueryAlarms" :page-layers="pageLayers" />

      <section class="ax__panel">
        <header class="ax__panel-head">
          <h3>{{ t('Timeline') }}</h3>
          <button
            type="button"
            class="ax__panel-reset"
            :disabled="!selectedRange && !selectedAlarmKey"
            :title="t('Clear the selected time range / alarm')"
            @click="clearSelection"
          >{{ t('reset') }}</button>
          <span v-if="alarmsQuery.isFetching.value" class="ax__refreshing">{{ t('loading…') }}</span>
          <span v-else-if="isNativeReadCapped" class="ax__panel-warn">
            {{ t('more alarms in this window than were fetched — tighten the range') }}
          </span>
        </header>
        <AlarmsTimeline
          :alarms="timelineAlarms"
          :start-time="startTime"
          :end-time="endTime"
          :selected-range="selectedRange"
          :height="110"
          @select-time-range="selectRange"
          @clear-selection="clearSelection"
        />
      </section>

      <section class="ax__split">
        <div class="ax__list">
          <div v-if="listTabs.length > 1" class="ax__tabs" role="tablist">
            <button
              v-for="tab in listTabs"
              :key="tab.key || '_all'"
              type="button"
              role="tab"
              class="ax__tab"
              :class="{ active: chipLayer === tab.key }"
              :aria-selected="chipLayer === tab.key"
              @click="chipLayer = tab.key"
            >
              <span class="ax__tab-label">{{ tab.label }}</span>
              <span class="ax__tab-count mono">{{ kpi(tab.count) }}</span>
            </button>
          </div>

          <div v-if="alarmsQuery.isPending.value" class="ax__empty">{{ t('loading…') }}</div>
          <div v-else-if="readFailed" class="ax__empty ax__empty--err">
            {{ t('The alarms could not be read: {err}', { err: describeApiError(alarmsQuery.error.value) }) }}
          </div>
          <!-- 达到扫描预算导致的空页不代表窗口内没有匹配的告警。 -->
          <div v-else-if="filteredIncidents.length === 0" class="ax__empty">
            <template v-if="isNativeReadCapped">{{ t('more alarms in this window than were fetched — tighten the range') }}</template>
            <template v-else-if="alarms.length || page > 1">{{ t('No alarms match on this page.') }}</template>
            <template v-else>{{ t('No alarms in the current window.') }}</template>
          </div>

          <ul v-else class="ax__rows">
            <template v-for="inc in filteredIncidents" :key="inc.id">
              <li
                class="ax__row"
                :class="{
                  active: keyFor(inc.latest) === selectedAlarmKey,
                  resolved: inc.state === 'recovered',
                  unstable: inc.state === 'unstable',
                }"
                @click="selectAlarm(keyFor(inc.latest))"
              >
                <span class="ax__sev" :class="['ax__sev--' + inc.state]" />
                <div class="ax__row-main">
                  <div class="ax__row-entity">
                    <span class="ax__row-kind">{{ formatAlarmEntity(inc.latest.scope, inc.latest.name).prefix }}</span>
                    <code class="ax__row-entity-name">
                      <template v-for="(s, i) in formatAlarmEntity(inc.latest.scope, inc.latest.name).segments" :key="i">
                        <template v-if="s.kind === 'group'">
                          <span class="ax__row-entity-group">{{ s.group }}</span><span>{{ s.base }}</span>
                        </template>
                        <span v-else>{{ s.text }}</span>
                      </template>
                    </code>
                  </div>
                  <div class="ax__row-msg">{{ inc.latest.message }}</div>
                  <div class="ax__row-meta">
                    <span v-if="inc.layerKeys.length" class="ax__row-tag">{{ inc.layerKeys.map(prettyLayer).join(' · ') }}</span>
                    <span v-else class="ax__row-tag ax__row-tag--other">{{ t('Other') }}</span>
                    <span class="ax__row-time">{{ formatRelative(inc.latest.startTime) }}</span>
                  </div>
                </div>
                <span class="sw-badge" :class="stateBadgeClass(inc)">
                  <span class="state-dot" />{{ stateBadgeLabel(inc) }}
                </span>
                <button
                  v-if="inc.triggerCount > 1"
                  type="button"
                  class="ax__row-expand"
                  :class="{ 'is-open': isExpanded(inc.id) }"
                  :aria-expanded="isExpanded(inc.id)"
                  :title="isExpanded(inc.id) ? t('Hide history') : t('Show all {n} events', { n: inc.triggerCount })"
                  @click.stop="toggleExpanded(inc.id)"
                >▾</button>
                <span v-else class="ax__row-expand-placeholder" aria-hidden="true" />
              </li>
              <li
                v-if="isExpanded(inc.id) && inc.triggerCount > 1"
                class="ax__row-history"
                :key="inc.id + '::history'"
              >
                <ol>
                  <li
                    v-for="(ev, evi) in inc.events"
                    :key="ev.startTime + '-' + evi"
                    class="ax__hist-row"
                    :class="{
                      active: keyFor(ev) === selectedAlarmKey,
                      'is-recovered': ev.recoveryTime !== null,
                    }"
                    @click.stop="selectAlarm(keyFor(ev))"
                  >
                    <span class="ax__hist-idx mono">#{{ evi + 1 }}</span>
                    <span class="ax__hist-dot" :class="ev.recoveryTime !== null ? 'is-ok' : 'is-err'" />
                    <span class="ax__hist-label">
                      {{ ev.recoveryTime !== null ? t('recovered') : t('fired') }}
                    </span>
                    <span class="ax__hist-time mono">
                      {{ formatRelative(ev.recoveryTime ?? ev.startTime) }}
                    </span>
                  </li>
                </ol>
              </li>
            </template>
          </ul>

          <nav v-if="hasNativeNext || page > 1" class="ax__pager" :aria-label="t('OAP alarms')">
            <button
              type="button"
              class="ax__pager-btn"
              :disabled="page <= 1 || alarmsQuery.isFetching.value"
              @click="page = page - 1"
            >{{ t('‹ prev') }}</button>
            <span class="ax__pager-pos mono" aria-live="polite">{{ t('Page {n}', { n: page }) }}</span>
            <button
              type="button"
              class="ax__pager-btn"
              :disabled="!hasNativeNext || alarmsQuery.isFetching.value"
              @click="page = page + 1"
            >{{ t('next ›') }}</button>
          </nav>
        </div>

        <AlarmDetailPanel :alarm="selectedAlarm" />
      </section>
    </section>

    <ExternalAlarmIncidents v-if="showExternal" :model="external" />
  </div>
</template>

<style scoped src="./alarms-view.css"></style>
