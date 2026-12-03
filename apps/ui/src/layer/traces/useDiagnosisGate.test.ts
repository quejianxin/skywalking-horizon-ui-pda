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

import { describe, expect, it, vi } from 'vitest';
import { reactive, ref } from 'vue';
import type { NativeTraceReadContext } from '@skywalking-horizon-ui/api-client';
import { useDiagnosisGate } from './useDiagnosisGate';

const access = reactive({ trace: true, diagnosis: true });
vi.mock('@/state/auth', () => ({ useAuthStore: () => ({
  hasVerb: (verb: string) => verb === 'traces:read' ? access.trace : access.diagnosis,
}) }));

describe('useDiagnosisGate', () => {
  it('requires an exact native ID and its read context, and resets when either changes', () => {
    const id = ref<string | null>(null);
    const context = ref<NativeTraceReadContext | null>(null);
    const gate = useDiagnosisGate(id, context);
    id.value = 't1';
    expect(gate.enabled.value).toBe(false);
    context.value = { stage: 'default', window: null };
    expect(gate.enabled.value).toBe(true);
    gate.open.value = true;
    id.value = 't2';
    expect(gate.open.value).toBe(false);
    gate.open.value = true;
    context.value = null;
    expect(gate.open.value).toBe(false);
  });

  it('closes immediately on loss of global Trace or diagnosis permission', () => {
    const gate = useDiagnosisGate(ref('t1'), ref({ stage: 'default', window: null }));
    gate.open.value = true;
    access.trace = false;
    expect(gate.enabled.value).toBe(false);
    expect(gate.open.value).toBe(false);
    access.diagnosis = false;
    access.trace = true;
    expect(gate.enabled.value).toBe(false);
    access.diagnosis = true;
  });
});
