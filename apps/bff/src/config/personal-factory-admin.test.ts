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

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import YAML from 'yaml';
import { registerAuthRoutes } from '../http/user.js';
import { DisabledAuditService } from '../store/audit/service.js';
import { LdapHealth } from '../user/ldap-health.js';
import { UserSeenCache } from '../user/seen-cache.js';
import { SessionStore } from '../user/sessions.js';
import { loadConfig } from './loader.js';
import { hasPersonalFactoryAdmin } from './personal-factory-admin.js';

const LOCAL_HOST = '127.0.0.1';
const LOCAL_CONFIG = { server: { host: LOCAL_HOST } };
const SIGN_IN = '/api/auth/login';
const DEFAULT_SIGN_IN = { username: 'admin', password: 'admin' };
const cleanups: (() => Promise<void>)[] = [];

beforeEach(() => {
  for (const key of ['HORIZON_AUTH_LOCAL_USERS', 'HORIZON_AUTH_LDAP', 'HORIZON_AUTH_SSO', 'HORIZON_AUTH_TOKENS_FILE',
    'HORIZON_AUTH_BREAK_GLASS', 'HORIZON_AUTH_BACKEND']) vi.stubEnv(key, undefined);
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  vi.unstubAllEnvs();
});

/** 个人偏好文件属于当前系统用户；测试用自己的临时 HOME 模拟。 */
function personalProfile(content = 'enabled', mode = 0o600): void {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'horizon-personal-home-')));
  const directory = join(home, '.config', 'horizon');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(join(directory, 'personal-local-admin'), `${content}\n`, { mode });
  vi.stubEnv('HOME', home);
  cleanups.push(async () => rmSync(home, { recursive: true, force: true }));
}

function launchConfig(settings: object | null = LOCAL_CONFIG) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'horizon-personal-auth-')));
  const path = join(directory, 'horizon.yaml');
  const write = (value: object) => writeFileSync(path, YAML.stringify(value), { mode: 0o600 });
  if (settings) write(settings);
  const source = loadConfig(path, { awaitWriteFinishMs: 15, pollIntervalMs: 10 });
  cleanups.push(async () => { await source.close(); rmSync(directory, { recursive: true, force: true }); });
  return { source, write };
}

it('未设置用户的个人回环实例可用出厂账号登录并取得管理员角色', async () => {
  personalProfile();
  const { source } = launchConfig();
  const app = Fastify({ logger: false });
  const sessions = new SessionStore({ ttlMinutes: 60 });
  cleanups.push(async () => { await app.close(); await sessions.close(); });
  await app.register(cookie);
  registerAuthRoutes(app, { config: source, sessions, ldapHealth: new LdapHealth(), seenCache: new UserSeenCache(),
    audit: new DisabledAuditService({ enabled: false, provider: 'none' }) });
  const result = await app.inject({ method: 'POST', url: SIGN_IN, payload: DEFAULT_SIGN_IN,
    headers: { host: `${LOCAL_HOST}:8081`, origin: `http://${LOCAL_HOST}:8081` }, remoteAddress: LOCAL_HOST });
  expect(result.statusCode).toBe(200);
  expect(result.json()).toMatchObject({ username: 'admin', roles: ['admin', 'personal-local-admin'] });
  expect(source.current.rbac.roles['personal-local-admin']).toEqual(expect.arrayContaining(['external-logs:read', 'log-rule:publish', 'incident:ack']));
  expect(result.headers['set-cookie']).toBeDefined();
  const blocked = [
    { host: '127.0.0.1.example.test', peer: LOCAL_HOST },
    { host: LOCAL_HOST, peer: '192.0.2.18' },
    { host: LOCAL_HOST, peer: LOCAL_HOST, headers: { 'x-forwarded-for': '192.0.2.18' } },
    { host: LOCAL_HOST, peer: LOCAL_HOST, headers: { origin: 'https://remote.example.test' } },
  ];
  for (const test of blocked) {
    const denied = await app.inject({ method: 'POST', url: SIGN_IN, payload: DEFAULT_SIGN_IN,
      headers: { host: test.host, ...test.headers }, remoteAddress: test.peer });
    expect(denied.statusCode).toBe(401);
    expect(denied.headers['set-cookie']).toBeUndefined();
  }
  const wrong = await app.inject({ method: 'POST', url: SIGN_IN, payload: { ...DEFAULT_SIGN_IN, password: 'wrong' },
    headers: { host: LOCAL_HOST }, remoteAddress: LOCAL_HOST });
  expect(wrong.statusCode).toBe(401);
});

it.each([
  { server: { host: '0.0.0.0' } },
  { server: { host: LOCAL_HOST, publicUrl: 'https://shared.example.test' } },
  { server: { host: LOCAL_HOST, trustProxy: 1 } },
  { ...LOCAL_CONFIG, auth: { local: { users: [] } } },
  { ...LOCAL_CONFIG, auth: { backend: 'ldap' } },
  { ...LOCAL_CONFIG, auth: { tokensFile: 'fixture-tokens.json' } },
  { ...LOCAL_CONFIG, rbac: { roles: { admin: [] } } },
])('显式禁用、其他认证或网络部署不预置弱口令: %j', (settings) => {
  personalProfile();
  const { source } = launchConfig(settings);
  expect(source.current.auth.local.users).toEqual([]);
  expect(hasPersonalFactoryAdmin(source.current)).toBe(false);
});

it('普通 Horizon 安装不预置默认口令：无偏好、权限过宽或内容不符', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'horizon-home-empty-')));
  cleanups.push(async () => rmSync(home, { recursive: true, force: true }));
  vi.stubEnv('HOME', home);
  expect(hasPersonalFactoryAdmin(launchConfig().source.current)).toBe(false);
  for (const [content, mode] of [['enabled', 0o644], ['yes', 0o600]] as const) {
    personalProfile(content, mode);
    expect(hasPersonalFactoryAdmin(launchConfig().source.current)).toBe(false);
  }
});

it('显式外部认证环境变量阻止个人默认账号，即使 YAML 文件缺失', () => {
  personalProfile();
  vi.stubEnv('HORIZON_AUTH_LDAP', '{"url":"ldap://127.0.0.1:389","userBaseDn":"dc=example"}');
  const { source } = launchConfig(null);
  expect(hasPersonalFactoryAdmin(source.current)).toBe(false);
});

it('配置已有用户后，热重载丢失名单也不恢复出厂管理员', async () => {
  personalProfile();
  const users = [{ username: 'configured-admin', passwordHash: 'fixture-hash', roles: ['admin'] }];
  const { source, write } = launchConfig({ ...LOCAL_CONFIG, auth: { local: { users } } });
  expect(source.current.auth.local.users).toEqual(users);
  const updated = vi.fn();
  source.onChange(updated);
  let port = 8123;
  // Chokidar 异步挂载监听。重试写入，避免测试抢在监听就绪前失去变更事件。
  await vi.waitFor(() => {
    if (updated.mock.calls.length === 0) write({ server: { host: LOCAL_HOST, port: port++ } });
    expect(updated).toHaveBeenCalled();
  });
  expect(source.current.auth.local.users).toEqual([]);
});

it('个人偏好启用且启动时配置文件缺失，仍提供本机出厂账号', () => {
  personalProfile();
  const { source } = launchConfig(null);
  expect(hasPersonalFactoryAdmin(source.current)).toBe(true);
});

it('启动后首次创建的配置文件生效：显式空名单关闭出厂账号并撤销其会话', async () => {
  personalProfile();
  const { source, write } = launchConfig(null);
  const sessions = new SessionStore({ ttlMinutes: 60 });
  cleanups.push(() => sessions.close());
  expect(hasPersonalFactoryAdmin(source.current)).toBe(true);
  const factorySession = sessions.create('admin', ['admin']);
  const explicitSession = sessions.create('operator', ['viewer']);
  const updated = vi.fn((next: typeof source.current) => {
    if (hasPersonalFactoryAdmin(next)) return;
    sessions.destroyWhere((s) => s.authSource === 'local' && s.username === 'admin');
  });
  source.onChange(updated);
  let attempt = 0;
  // 等 chokidar 完成异步挂载，再创建此前不存在的配置文件。
  await new Promise((resolve) => setTimeout(resolve, 200));
  await vi.waitFor(() => {
    if (updated.mock.calls.length === 0) write({ server: { host: LOCAL_HOST, port: 8200 + attempt++ },
      auth: { local: { users: [] } } });
    expect(updated).toHaveBeenCalled();
  }, { timeout: 5000, interval: 25 });
  expect(hasPersonalFactoryAdmin(source.current)).toBe(false);
  expect(source.current.auth.local.users).toEqual([]);
  expect(sessions.get(factorySession.sid)).toBeUndefined();
  expect(sessions.get(explicitSession.sid)?.username).toBe('operator');
});
