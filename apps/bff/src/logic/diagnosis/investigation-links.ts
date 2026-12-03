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

import type { InvestigationEvidenceLink } from '@skywalking-horizon-ui/api-client';
import type { MappedRow } from './investigation-evidence.js';

const MAX_LINKS = 50;
const MAX_ID_CHARS = 256;
const MAX_BUSINESS_GAP_MS = 5 * 60_000;

export interface CorrelationKeys {
  traceKey: string | null;
  requestKey: string | null;
  requestNamespace: string | null;
  environment: string | null;
  businessKey: string | null;
}

function exactId(value: unknown): string | null {
  return typeof value === 'string' && value.length <= MAX_ID_CHARS && value.length > 0
    && value.trim() === value && !/\p{C}/u.test(value) ? value : null;
}

export function investigationKeys(
  field: (key: string) => unknown, traceId: string | null, requestId: string | null,
): CorrelationKeys {
  const requestNamespace = exactId(field('request.namespace'));
  const environment = exactId(field('deployment.environment.name')) ?? exactId(field('environment'));
  const account = exactId(field('business.account'));
  const entity = exactId(field('business.entity'));
  const businessId = exactId(field('business.id'));
  return {
    traceKey: traceId, requestNamespace, environment,
    requestKey: requestNamespace && exactId(requestId) ? JSON.stringify([requestNamespace, requestId]) : null,
    businessKey: account && entity && businessId ? JSON.stringify([account, entity, businessId]) : null,
  };
}

const LINK_TYPES = [
  { key: 'traceKey', basis: 'trace-id', confidence: 'exact' },
  { key: 'requestKey', basis: 'namespaced-request-id', confidence: 'strong' },
  { key: 'businessKey', basis: 'business-key', confidence: 'candidate' },
] as const;

function candidatesOf(type: (typeof LINK_TYPES)[number], rows: readonly MappedRow[]): InvestigationEvidenceLink[] {
  const previousByKey = new Map<string, MappedRow>();
  return rows.flatMap((row) => {
    const value = row.correlation[type.key];
    if (!value) return [];
    const key = JSON.stringify([row.correlation.environment, value]);
    const previous = previousByKey.get(key);
    previousByKey.set(key, row);
    if (!previous) return [];
    if (type.key === 'businessKey' && row.log.timestamp - previous.log.timestamp > MAX_BUSINESS_GAP_MS) return [];
    return [{ from: previous.log.key, to: row.log.key, basis: type.basis, confidence: type.confidence }];
  });
}

/** 只在同一冻结来源的已采证据中建边；不输出业务键值，也不把相邻事件解释为因果。 */
export function buildInvestigationLinks(evidence: readonly MappedRow[]): InvestigationEvidenceLink[] {
  const ordered = [...evidence].sort((a, b) => a.log.timestamp - b.log.timestamp);
  const links = new Map<string, InvestigationEvidenceLink>();
  for (const type of LINK_TYPES) {
    for (const link of candidatesOf(type, ordered)) {
      const key = JSON.stringify([link.from, link.to]);
      if (!links.has(key)) links.set(key, link);
      if (links.size === MAX_LINKS) return [...links.values()];
    }
  }
  return [...links.values()];
}
