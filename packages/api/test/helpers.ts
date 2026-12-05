import { expect } from 'bun:test';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, newId, repo, schema } from '@agentport/db';
import {
  type Agent,
  ERROR_META,
  type ErrorCode,
  problemSchema,
  type Role,
  RUNS_QUEUE,
} from '@agentport/shared';
import { RedisClient } from 'bun';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { AUTH_COOKIE, BOOTSTRAP_ADMIN_BUSINESS_ID } from '../src/modules/auth/types.js';
import type { AppRuntime } from '../src/types.js';

export type IdObj = { id: string };
export type Items<T = IdObj> = { items: T[] };
process.env.WORKSPACES_DIR = join(realpathSync(tmpdir()), 'agentport-test-workspaces');

type Hdrs = Record<string, string>;
type Rec = Record<string, unknown>;
type FetchFn = (r: Request) => Response | Promise<Response>;
type JobQ = { getJob(id: string): Promise<{ remove(): Promise<unknown> } | undefined> };
const SUFFIX = crypto.getRandomValues(new Uint8Array(4)).toHex();
let seq = 0;
const u = (p: string) => `${p}-${SUFFIX}-${(++seq).toString(36)}`;
const cfgOf = (ov: Partial<Hdrs> = {}) => loadConfig({ ...process.env, ...ov });
const apiPath = (p: string) => (p.startsWith('/') ? p : `/api/${p}`);
const parseCookies = (lines: string[]) =>
  lines.map((line) => {
    const [pair = '', ...attrs] = line.split(';').map((p) => p.trim());
    const [name = '', ...rest] = pair.split('=');
    const sameSite = attrs.find((e) => /^samesite=/i.test(e))?.split('=')[1];
    const httpOnly = attrs.some((e) => /^httponly$/i.test(e));
    return { name, value: rest.join('='), httpOnly, sameSite };
  });

async function send(app: AppRuntime, method: string, url: string, data?: unknown, hdrs?: Hdrs) {
  const headers = new Headers(hdrs);
  const isBin = data instanceof Uint8Array;
  const body = isBin ? data : data !== undefined ? JSON.stringify(data) : undefined;
  if (isBin && !headers.has('content-type')) headers.set('content-type', 'application/zip');
  else if (!isBin && data !== undefined) headers.set('content-type', 'application/json');
  const init: RequestInit = { method, headers, ...(body && { body }) };
  const res = await app.app.request(new Request(new URL(url, 'http://localhost').href, init));
  const rawPayload = Buffer.from(await res.arrayBuffer());
  const text = rawPayload.toString('utf8');
  const cookies = parseCookies(res.headers.getSetCookie());
  const json = <T = unknown>() => JSON.parse(text) as T;
  return { statusCode: res.status, body: text, rawPayload, headers: res.headers, cookies, json };
}

function makeClient(app: AppRuntime, base: Hdrs = {}) {
  const raw = async (m: string, p: string, data?: unknown, status?: number) => {
    const res = await send(app, m, apiPath(p), data, base);
    if (status !== undefined) expect(res.statusCode, res.body).toBe(status);
    return res;
  };
  const ok = async <T>(m: string, p: string, st: number, data?: unknown) => {
    const res = await raw(m, p, data, st);
    return st === 204 ? (undefined as T) : res.json<T>();
  };
  const prob = async (m: string, p: string, code: ErrorCode, b?: unknown, resource?: string) => {
    const res = await raw(m, p, b);
    const parsed = problemSchema.parse(res.json());
    expect(res.statusCode).toBe(ERROR_META[code].status);
    expect(parsed).toMatchObject({ code, status: res.statusCode, ...(resource && { resource }) });
    return parsed;
  };
  return {
    raw,
    prob,
    with: (hdrs: Hdrs) => makeClient(app, { ...base, ...hdrs }),
    get: <T = unknown>(p: string) => ok<T>('GET', p, 200),
    post: <T = unknown>(p: string, b?: unknown, st = 201) => ok<T>('POST', p, st, b),
    patch: <T = unknown>(p: string, b?: unknown) => ok<T>('PATCH', p, 200, b),
    put: <T = unknown>(p: string, b?: unknown, st = 200) => ok<T>('PUT', p, st, b),
    del: <T = unknown>(p: string, st = 204) => ok<T>('DELETE', p, st),
  };
}

async function withRedis<T>(url: string, fn: (r: RedisClient) => Promise<T>, fb: T) {
  const r = new RedisClient(url, { connectionTimeout: 1_000, autoReconnect: false });
  r.onclose = () => undefined;
  try {
    await r.connect();
    return await fn(r);
  } catch {
    return fb;
  } finally {
    r.close();
  }
}

const ready: Promise<boolean> = (async () => {
  const { DATABASE_URL, REDIS_URL } = cfgOf();
  const { client } = createDb(DATABASE_URL);
  try {
    await client.unsafe('select 1');
    return await withRedis(REDIS_URL, async (r) => (await r.ping()) === 'PONG', false);
  } catch {
    return false;
  } finally {
    await client.close().catch(() => undefined);
  }
})();

const idle: Promise<boolean> = (() => {
  const url = cfgOf().REDIS_URL;
  const db = new URL(url).pathname.replace('/', '') || '0';
  const owned = `name=bull:${Buffer.from(RUNS_QUEUE).toString('base64')}`;
  const busy = (l: string) =>
    l.includes(` db=${db} `) && l.includes(owned) && /cmd=(blpop|brpop|bzpopmin)/i.test(l);
  return withRedis(url, async (r) => !(await r.client('LIST')).split('\n').some(busy), true);
})();

async function loginCookie(app: AppRuntime, username: string, password: string) {
  const res = await send(app, 'POST', '/api/auth/login', { username, password });
  if (res.statusCode !== 200) throw new Error(`login failed: ${res.statusCode} ${res.body}`);
  const c = res.cookies.find((x) => x.name === AUTH_COOKIE);
  if (!c) throw new Error('login did not set the auth cookie');
  return `${c.name}=${c.value}`;
}

const has = async <T>(p: Promise<T>, exp: Rec) => {
  const v = await p;
  expect(structuredClone(v)).toMatchObject(exp);
  return v;
};
const rmJobs = async (q: JobQ, ids: string[]) => {
  for (const id of ids) await (await q.getJob(id).catch(() => undefined))?.remove();
};
const M = { s: expect.any(String), n: expect.any(Number), d: expect.any(Date) };
const M2 = { o: expect.any(Object), ne: expect.stringMatching(/.+/) };
const H = { admin: BOOTSTRAP_ADMIN_BUSINESS_ID, enc: encodeURIComponent, u, has, rmJobs };
export const T = Object.assign(H, { ready, idle, ...M, ...M2 });

const CLEANUP = {
  schedules: 'agent_schedules',
  bases: 'knowledge_bases',
  profiles: 'knowledge_model_profiles',
  plugins: 'plugins',
  envs: '!runtime_environments,runtime_environment_versions:environment_id,runtime_environments',
  domains: '!data_domains,data_domain_versions:data_domain_id,data_domains',
  runs: 'agent_runs',
  agents: '*agents,agents:slug',
  skills: 'skills:slug',
  servers: 'servers:name',
  biz: 'memory_reviews:business_id,memory_changes:business_id,user_preferences:business_id,notifications:business_id,user_roles:business_id,"user":business_id',
} as const;
type TKey = keyof typeof CLEANUP | 'audit' | 'channels';
const toSql = (sp: string) =>
  sp[0] === '!'
    ? `update ${sp.slice(1)} set online_version_id=null where id=any($1::text[])`
    : sp[0] === '*'
      ? 'delete from agents where parent_id in (select id from agents where slug=any($1::text[]))'
      : `delete from ${sp.split(':')[0]} where ${sp.split(':')[1] ?? 'id'}=any($1::text[])`;

export async function startSuite(overrides: Partial<Hdrs> = {}) {
  const cfg = cfgOf(overrides);
  const app = await buildApp(cfg);
  const cookie = await loginCookie(app, cfg.ADMIN_USER, cfg.ADMIN_PASSWORD);
  const anon = makeClient(app);
  const api = anon.with({ cookie });
  const listeners: Array<{ stop(force?: boolean): Promise<void> }> = [];
  const serve = (fetch: FetchFn) => {
    const srv = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch });
    listeners.push(srv);
    return `http://127.0.0.1:${srv.port}`;
  };
  const listen = () => serve(app.app.fetch.bind(app.app) as FetchFn);
  const mock = (path: string, fn: FetchFn) =>
    serve((r) =>
      new URL(r.url).pathname === path ? fn(r) : new Response('not found', { status: 404 }),
    );
  const login = async (usr: string, pw: string) =>
    anon.with({ cookie: await loginCookie(app, usr, pw) });
  const sql = <T = Rec>(q: string, p?: unknown[]) => app.client.unsafe<T[]>(q, p);
  const val = async <T = unknown>(q: string, p?: unknown[]) =>
    Object.values((await sql(q, p))[0] ?? {})[0] as T | undefined;
  const keys = [...Object.keys(CLEANUP), 'audit', 'channels'] as TKey[];
  const tr = Object.fromEntries(keys.map((k) => [k, [] as string[]])) as Record<TKey, string[]>;
  const mk =
    <T>(key: 'agents' | 'servers' | 'skills', idK: string, def: Rec) =>
    (extra: Rec = {}, by = api) => {
      const v = (extra[idK] as string | undefined) ?? u(key.slice(0, -1));
      tr[key].push(v);
      return by.post<T>(key, { name: `${key} ${v}`, [idK]: v, ...def, ...extra });
    };
  const agent = mk<Agent>('agents', 'slug', { systemPrompt: 'You are helpful.' });
  const defSrv = { kind: 'generated', baseUrl: 'https://jsonplaceholder.typicode.com' };
  const server = (extra: Rec = {}) =>
    mk<{ id: string; name: string }>('servers', 'name', extra.kind ? {} : defSrv)(extra);
  const skill = mk<IdObj>('skills', 'slug', { description: 'desc', body: '# skill' });
  const account = async (roleKey?: NonNullable<Role['systemKey']>, name = '测试账户') => {
    const password = 'test-password-123';
    const all = roleKey ? (await api.get<{ roles: Role[] }>('roles')).roles : [];
    const roleIds = roleKey ? all.filter((r) => r.systemKey === roleKey).map((r) => r.id) : null;
    const base = { businessId: u('biz'), username: u('user'), name, password, restore: false };
    const body = { ...base, ...(roleIds && { roleIds }) };
    const { businessId, username } = await api.post<{ businessId: string; username: string }>(
      'accounts',
      body,
    );
    tr.biz.push(businessId);
    return { businessId, username, password, api: await login(username, password) };
  };
  const conv = async (agentId: string, title: string, businessId = T.admin) => {
    const id = newId('conversation');
    await repo.chat.createConversation(app.db, {
      id,
      agentId,
      title,
      subject: { kind: 'user', businessId },
    });
    return id;
  };
  type RunOpts = Partial<typeof schema.agentRuns.$inferInsert> & { runId?: string; biz?: string };
  const run = async (agentId: string, opts: RunOpts = {}) => {
    const { runId = newId('run'), biz = T.admin, ...extra } = opts;
    const conversationId = newId('conversation');
    const cRow = { id: conversationId, agentId, createdBy: biz };
    await app.db.insert(schema.conversations).values(cRow);
    const mcpTokenExpiresAt = extra.mcpTokenHash ? new Date(Date.now() + 300_000) : null;
    const r0 = { id: runId, conversationId, agentId, status: 'running' as const };
    const r1 = { subjectKind: 'user' as const, initiatedBy: biz, mcpTokenExpiresAt };
    await app.db.insert(schema.agentRuns).values({ ...r0, ...r1, ...extra });
    tr.runs.push(runId);
    return { runId, conversationId };
  };
  const tool = (serverId: string, prefix: string, approvalMode: 'ask' | 'allow' = 'ask') => {
    const t0 = { serverId, name: u(prefix), description: '', method: 'GET' as const };
    const t1 = { pathTemplate: '/', inputSchema: {}, paramsIn: 'query' as const, approvalMode };
    return repo.servers.createApiTool(app.db, { ...t0, ...t1 });
  };
  const del = async (ids: string[], specs: string) => {
    if (!ids.length) return;
    const arr = app.client.array(ids, 'TEXT');
    for (const q of specs.split(',').map(toSql)) await app.client.unsafe(q, [arr]);
  };
  const close = async () => {
    for (const srv of listeners) await srv.stop(true);
    await del(tr.channels, 'channels').catch(() => undefined);
    for (const [k, sp] of Object.entries(CLEANUP)) await del(tr[k as keyof typeof CLEANUP], sp);
    const aud = [...tr.servers, ...tr.agents, ...tr.skills, ...tr.runs, ...tr.audit];
    await del(aud, 'audit_log:target');
    await app.close();
  };
  const fns = { agent, server, skill, account, conv, run, tool, close };
  return Object.assign(api, { app, cfg, cookie, anon, listen, mock, login, sql, val, tr }, fns);
}
export type TestSuite = Awaited<ReturnType<typeof startSuite>>;
