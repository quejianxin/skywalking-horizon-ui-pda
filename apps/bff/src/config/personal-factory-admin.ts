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

import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import type { IncomingHttpHeaders } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { HorizonConfig } from './schema.js';
import { isLoopbackHostname } from '../util/loopback.js';

const FACTORY_USERNAME = 'admin';
// 这是公开的本机出厂口令哈希，不是部署方设置的密钥。禁止用于网络监听。
const FACTORY_HASH = '$argon2id$v=19$m=65536,t=3,p=4$hPSERSLdDXCpmFPyld9CEQ$R5+RyMWnCmbeRjo44fIb7lcosXbgzs1RNajfCALz2qo';
const PROXY_HEADERS = ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip'] as const;
const PERSONAL_ROLE = 'personal-local-admin';
// 诊断、外部日志和规则权限不接受通配，个人管理员需显式授予。
const PERSONAL_VERBS = ['external-logs:read', 'log-rule:read', 'log-rule:write', 'log-rule:publish',
  'incident:read', 'incident:ack', 'log-source:read', 'log-source:write',
  'diagnosis-task:read', 'diagnosis-task:write', 'diagnosis-audit:read', 'collection:read',
  'collection:write', 'diagnosis-policy:read', 'diagnosis-policy:write', 'diagnosis-policy:approve',
  'diagnosis-policy:quota-all', 'diagnosis-tools:read', 'diagnosis-tools:run',
  'agent-delivery:read', 'agent-delivery:write'] as const;
const PROFILE_LIMIT_BYTES = 16;

/** 个人偏好属于当前系统用户，不打进通用 Horizon 安装包或镜像。 */
function hasPersonalProfile(): boolean {
  const uid = process.getuid?.();
  if (uid === undefined) return false;
  const file = join(process.env.HOME || homedir(), '.config', 'horizon', 'personal-local-admin');
  try {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      return stat.isFile() && stat.uid === uid && (stat.mode & 0o077) === 0 && stat.size <= PROFILE_LIMIT_BYTES
        && readFileSync(fd, 'utf8').trim() === 'enabled';
    } finally { closeSync(fd); }
  } catch {
    return false;
  }
}

function isLocalWebUrl(raw: string): boolean {
  try {
    const { protocol, hostname } = new URL(raw);
    return (protocol === 'http:' || protocol === 'https:') && isLoopbackHostname(hostname);
  } catch {
    return false;
  }
}

/** 只为未配置认证名单的个人回环实例提供初次登录，显式账号和权限始终优先。 */
export function withPersonalFactoryAdmin(cfg: HorizonConfig): HorizonConfig {
  const { auth, rbac, server } = cfg;
  if (!isLoopbackHostname(server.host) || server.trustProxy !== false) return cfg;
  if (server.publicUrl && !isLocalWebUrl(server.publicUrl)) return cfg;
  if (auth.backend !== 'local' || auth.local.users.length || auth.sso.providers.length) return cfg;
  if (auth.ldap || auth.breakGlass || auth.tokensFile || cfg.oauth.enabled) return cfg;
  if (!rbac.enabled || !rbac.roles.admin?.includes('*') || !hasPersonalProfile()) return cfg;
  return { ...cfg, auth: { ...auth, local: { ...auth.local, users: [
    { username: FACTORY_USERNAME, passwordHash: FACTORY_HASH, roles: ['admin', PERSONAL_ROLE] },
  ] } }, rbac: { ...rbac, roles: { ...rbac.roles, [PERSONAL_ROLE]: [...PERSONAL_VERBS] } } };
}

export function hasPersonalFactoryAdmin(cfg: HorizonConfig): boolean {
  return cfg.auth.local.users.some(({ username, passwordHash }) => username === FACTORY_USERNAME && passwordHash === FACTORY_HASH);
}

export function isPersonalFactoryAccount(cfg: HorizonConfig, username: string): boolean {
  return username === FACTORY_USERNAME && hasPersonalFactoryAdmin(cfg);
}

interface DirectLogin {
  peer: string;
  hostname: string;
  headers: IncomingHttpHeaders;
}

/** 出厂账号不接受代理转发或来自非回环页面的登录。 */
export function mayUseLocalAccount(cfg: HorizonConfig, username: string, request: DirectLogin): boolean {
  if (username !== FACTORY_USERNAME || !hasPersonalFactoryAdmin(cfg)) return true;
  if (!isLoopbackHostname(request.peer) || !isLoopbackHostname(request.hostname)) return false;
  if (PROXY_HEADERS.some((name) => request.headers[name] !== undefined)) return false;
  const { origin } = request.headers;
  return origin === undefined || isLocalWebUrl(origin);
}
