/*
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
 */

import { onScopeDispose, ref, shallowRef } from 'vue';
import type {
  CollectionApi, CollectionOverview, RolloutAction, RolloutCreate, RolloutDetail, RolloutList, RolloutTarget,
} from '@/api/scopes/collection';

export const RECENT_EVENT_LIMIT = 50;
export const MAX_ROLLOUT_TARGETS = 100;
type Gateway = Pick<CollectionApi, 'overview' | 'list' | 'get' | 'create' | 'report'>;
const ERROR_MESSAGES: Readonly<Record<string, string>> = {
  COLLECTION_BAD_INPUT: 'Enter a valid version and unique Agent IDs.',
  COLLECTION_STORAGE_UNAVAILABLE: 'Release records are unavailable.',
  COLLECTION_AGENT_BUSY: 'A target Agent is already in an open release.',
  COLLECTION_BASELINE_CHANGED: 'A previous stable version differs from the recorded version. Check it before retrying.',
  COLLECTION_NOT_FOUND: 'The release record was not found.',
  COLLECTION_NOT_TARGETED: 'The Agent is not a target of this release.',
  COLLECTION_WRONG_VERSION: 'The version does not match this release. Refresh before retrying.',
  COLLECTION_FINALIZED: 'This release has ended. No change was recorded.',
  COLLECTION_STALE_TARGET: 'The Agent record changed. Check the latest result before retrying.',
  COLLECTION_ALREADY_CONFIRMED: 'Confirmation has already been recorded for this Agent.',
  COLLECTION_SESSION_REQUIRED: 'Sign in to Horizon in a browser to record an action.',
};

function codeOf(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('body' in error)) return undefined;
  const { body } = error;
  return body && typeof body === 'object' && 'code' in body && typeof body.code === 'string' ? body.code : undefined;
}

function messageOf(error: unknown, fallback: string): string {
  const code = codeOf(error);
  return code && Object.prototype.hasOwnProperty.call(ERROR_MESSAGES, code) ? ERROR_MESSAGES[code]! : fallback;
}

function readResource<T>(fallback: string) {
  const value = shallowRef<T | null>(null);
  const loading = ref(false);
  const error = ref('');
  let active: AbortController | undefined;

  function cancel(): void {
    active?.abort();
    active = undefined;
    loading.value = false;
  }

  async function load(query: (signal: AbortSignal) => Promise<T>): Promise<void> {
    cancel();
    const controller = new AbortController();
    active = controller;
    value.value = null;
    error.value = '';
    loading.value = true;
    try {
      const next = await query(controller.signal);
      if (active === controller) value.value = next;
    } catch (reason) {
      if (active === controller) error.value = messageOf(reason, fallback);
    } finally {
      if (active === controller) cancel();
    }
  }
  onScopeDispose(cancel);
  return { value, loading, error, cancel, load };
}

export function useCollection(api: Gateway) {
  const overview = readResource<CollectionOverview>('Could not read collection and intake data.');
  const list = readResource<RolloutList>('Could not read release records.');
  const detail = readResource<RolloutDetail>('Could not read this release.');
  const selected = ref<string | null>(null);
  const pages = shallowRef<Array<number | undefined>>([undefined]);
  const working = ref(false);
  const writeError = ref('');
  const notice = ref('');
  let isDisposed = false;
  onScopeDispose(() => { isDisposed = true; });

  function loadList(): Promise<void> {
    return list.load((signal) => api.list(pages.value.at(-1), signal));
  }

  function loadDetail(id: string): Promise<void> {
    selected.value = id;
    return detail.load((signal) => api.get(id, signal));
  }

  function selectRelease(id: string): void {
    if (working.value) return;
    writeError.value = '';
    notice.value = '';
    void loadDetail(id);
  }

  function refresh(): void {
    if (working.value) return;
    void overview.load((signal) => api.overview(RECENT_EVENT_LIMIT, signal));
    void loadList();
    if (selected.value !== null) void loadDetail(selected.value);
  }

  function page(delta: -1 | 1): void {
    if (working.value || list.loading.value) return;
    const next = list.value.value?.nextBefore;
    if (delta === 1 && next != null) pages.value = [...pages.value, next];
    else if (delta === -1 && pages.value.length > 1) pages.value = pages.value.slice(0, -1);
    else return;
    void loadList();
  }

  async function commit(mutation: () => Promise<RolloutDetail>, success: string): Promise<boolean> {
    if (working.value) return false;
    working.value = true;
    writeError.value = '';
    notice.value = '';
    detail.cancel();
    try {
      const next = await mutation();
      if (isDisposed) return false;
      selected.value = next.id;
      detail.error.value = '';
      detail.value.value = next;
      notice.value = success;
      void loadList();
      return true;
    } catch (error) {
      if (isDisposed) return false;
      writeError.value = messageOf(error, 'Could not verify that the action was recorded. Refresh before retrying.');
      if (selected.value !== null) void loadDetail(selected.value);
      return false;
    } finally {
      working.value = false;
    }
  }

  function create(input: RolloutCreate): Promise<boolean> {
    return commit(async () => {
      const next = await api.create(input);
      pages.value = [undefined];
      return next;
    }, 'Release record created.');
  }

  function report(target: RolloutTarget, action: RolloutAction): Promise<boolean> {
    const release = detail.value.value;
    if (!release || release.status !== 'rollout' || !release.targets.some((row) => row === target)) return Promise.resolve(false);
    return commit(() => api.report(release.id, target.agentId, {
      action, targetVersion: release.targetVersion, expectedRevision: target.revision,
    }), action === 'confirm' ? 'Manual confirmation recorded.' : 'Failure recorded.');
  }

  function clearNotice(): void {
    notice.value = '';
    writeError.value = '';
  }

  return { overview, list, detail, selected, pages, working, writeError, notice, refresh, selectRelease, page, create, report, clearNotice };
}
