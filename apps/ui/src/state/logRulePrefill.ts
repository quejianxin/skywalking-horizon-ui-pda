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

import { newRequestId } from '@/utils/request-id';
import { onSessionReset } from './sessionReset';

interface LogRulePrefill {
  sourceId: string;
  query: string;
}

const PREFILL_TTL_MS = 60_000;
let pending: { id: string; actor: string; input: LogRulePrefill } | undefined;
let expiry: number | undefined;

/** 原始查询仅留在当前标签页的内存中，不进入浏览历史或访问日志。 */
export function stageLogRulePrefill(actor: string, input: LogRulePrefill): string {
  window.clearTimeout(expiry);
  const id = newRequestId();
  pending = { id, actor, input };
  expiry = window.setTimeout(() => dropLogRulePrefill(id), PREFILL_TTL_MS);
  return id;
}

export function dropLogRulePrefill(id: string): void {
  if (pending?.id !== id) return;
  window.clearTimeout(expiry);
  pending = undefined;
}

export function takeLogRulePrefill(id: string, actor: string): LogRulePrefill | undefined {
  const item = pending;
  if (item?.id !== id || item.actor !== actor) return undefined;
  dropLogRulePrefill(id);
  return item.input;
}

onSessionReset(() => { if (pending) dropLogRulePrefill(pending.id); });
