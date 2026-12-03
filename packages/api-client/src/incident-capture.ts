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

export interface IncidentCaptureSample {
  /** 用于比较留存样本，不是可回查原文的日志 ID。 */
  fingerprint: string;
  atMs: number | null;
}

export type IncidentCaptureReadout =
  | { status: 'saved'; relation: 'eq' | 'gte'; matches: number; samples: IncidentCaptureSample[] }
  | { status: 'skipped'; reason: 'rule_inactive' | 'source_changed' }
  | { status: 'unavailable'; reason: 'log_read_failed' };

export interface IncidentCaptureWindow {
  phase: 'pre' | 'post';
  startMs: number;
  endMs: number;
  dueAtMs: number;
  capturedAtMs: number | null;
  readout: IncidentCaptureReadout | null;
}

export interface IncidentCapture {
  incidentId: string;
  ruleVersion: number;
  sourceId: string;
  trigger: { evalEndMs: number; value: number | null; sampleCount: number | null };
  windows: IncidentCaptureWindow[];
  expiresAtMs: number;
  /** 未绑定 OAP 目标，不查询或创建任何原生任务。 */
  profiling: { status: 'not_started'; reason: 'no_oap_target_binding' };
}

export interface IncidentCaptureResponse {
  enabled: boolean;
  capture: IncidentCapture | null;
}
