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

import type { FetchLike } from '@skywalking-horizon-ui/api-client';
import { parseLogQuery, toEsQuery } from '../../logs/query.js';
import type { LogSourceStore } from '../../logs/sources.js';
import { ruleGroupScope } from '../log-rules/group-scope.js';
import type { IncidentStore } from '../log-rules/incident-store.js';
import { windowRange } from '../log-rules/model.js';
import { LogRuleConflictError, type LogRuleStore } from '../log-rules/rule-store.js';
import { ruleSource } from '../log-rules/source.js';
import type { InvestigationBinding } from './log-investigation.js';

export interface IncidentInvestigationDeps {
  incidents: IncidentStore;
  rules: LogRuleStore;
  sources: LogSourceStore;
}

/** 调查固定在事件的首次触发窗口与发布时数据源，不使用当前草稿或页面参数。 */
export function bindIncidentInvestigation(deps: IncidentInvestigationDeps, incidentId: string, fetch?: FetchLike): InvestigationBinding {
  const { ruleId, ruleVersion, groupKey, evalEndMs } = deps.incidents.firingContext(incidentId);
  if (evalEndMs === null) throw new LogRuleConflictError('没有已触发的窗口，不能开始事件调查');
  const rule = deps.rules.getVersion(ruleId, ruleVersion);
  const { sourceId, groupBy, query, condition } = rule.spec;
  const initial = ruleSource(deps.sources, sourceId);
  if (initial.ref !== rule.sourceRef) throw new LogRuleConflictError('事件绑定的数据源已变更，不能查询当前索引作为历史证据');
  const { groups, filters } = ruleGroupScope(groupBy, groupKey);
  const denominatorQuery = condition.metric === 'ratio' ? condition.denominatorQuery : '';
  const denominator = parseLogQuery(denominatorQuery);
  const scopeFilters = denominator ? [...filters, toEsQuery(denominator, initial.record.messageFields)] : filters;
  return {
    search: { source: 'elasticsearch', sourceId, query, ...windowRange(rule.spec, evalEndMs) },
    source: { kind: 'elasticsearch', id: sourceId, name: initial.record.name, index: initial.record.index },
    scopeRef: initial.ref, incidentScope: { ruleVersion, groups, ...(denominatorQuery ? { denominatorQuery } : {}) },
    resolve: () => {
      const current = ruleSource(deps.sources, sourceId);
      if (current.record.credential !== initial.record.credential) throw new LogRuleConflictError('数据源凭据已变更');
      return { kind: 'elasticsearch', scopeRef: current.ref, es: { record: current.record, fetch, scopeFilters } };
    },
  };
}
