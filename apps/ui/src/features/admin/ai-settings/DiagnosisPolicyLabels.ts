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

import type { CircuitState, ModelAvailability, PolicyMode, PolicyStatus, RuleId } from '@/api/scopes/diagnosis-policy';

export const POLICY_MODE_LABEL: Record<PolicyMode, string> = {
  'rules-only': 'Rules only',
  'approved-model': 'Reference the saved model',
};
export const POLICY_STATUS_LABEL: Record<PolicyStatus | 'baseline', string> = {
  baseline: 'Default policy', pending: 'Pending', approved: 'Approved', rejected: 'Rejected', revoked: 'Revoked',
};
export const POLICY_MODEL_LABEL: Record<ModelAvailability, string> = {
  'rules-only': 'No model approved for this policy.',
  'model-revoked': 'Model approval revoked. Rules only.',
  'saved-model-unavailable': 'The saved model is disabled, has no key, or has no approved target. Rules only.',
  'model-config-changed': 'The saved model changed after approval. Rules only.',
  'model-verification-unavailable': 'The approved reference is saved, but no verified diagnosis model adapter is configured. Rules only.',
  available: 'The saved model reference matches the approved configuration. Connectivity has not been tested.',
};
export const POLICY_CIRCUIT_LABEL: Record<CircuitState, string> = {
  unavailable: 'Unavailable', closed: 'Closed', open: 'Open', 'half-open': 'Half-open',
};
export const POLICY_RULE_LABEL: Record<RuleId, string> = {
  'R-DB-SLOW': 'Slow SQL', 'R-POOL-WAIT': 'Connection pool wait', 'R-SQL-REPEAT': 'Repeated SQL',
  'R-ASYNC-QUEUE': 'Asynchronous queue wait', 'R-LOCK-WAIT': 'Database lock wait', 'R-RPC-SLOW': 'Slow remote call',
};
