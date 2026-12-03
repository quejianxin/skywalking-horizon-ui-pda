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

import { closeSync, lstatSync, mkdirSync, openSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const PRIVATE_DIRECTORY = 0o700;
const PRIVATE_FILE = 0o600;
const PUBLIC_ACCESS = 0o077;

export function ensureDiagnosisDirectory(path: string): void {
  if (!isAbsolute(path) || resolve(path) !== path) throw new Error('诊断状态目录必须是规范绝对路径');
  mkdirSync(path, { recursive: true, mode: PRIVATE_DIRECTORY });
  const dir = lstatSync(path);
  const uid = process.getuid?.();
  if (!dir.isDirectory() || (dir.mode & PUBLIC_ACCESS) !== 0 || (uid !== undefined && dir.uid !== uid)) {
    throw new Error('诊断状态目录必须由当前运行用户独占');
  }
}

export function ensureDiagnosisFile(path: string): void {
  ensureDiagnosisDirectory(dirname(path));
  try {
    closeSync(openSync(path, 'wx', PRIVATE_FILE));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const stat = lstatSync(path);
  const uid = process.getuid?.();
  if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & PUBLIC_ACCESS) !== 0 || (uid !== undefined && stat.uid !== uid)) {
    throw new Error('诊断状态文件必须是由当前运行用户独占的普通文件');
  }
}

/** 用 SQLite 文件锁约束单进程执行；进程崩溃时由 OS 释放。 */
export function lockTaskExecutor(path: string): DatabaseSync {
  const lockPath = `${path}.lock`;
  ensureDiagnosisFile(lockPath);
  const lock = new DatabaseSync(lockPath);
  try {
    lock.exec('BEGIN EXCLUSIVE');
    return lock;
  } catch (error) {
    lock.close();
    throw new Error('已有 Horizon 进程正在使用该诊断任务库', { cause: error });
  }
}
