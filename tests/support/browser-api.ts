import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import type { Browser } from '@e2e-dev/web';
import { type App, expect, type Locator, type Screen } from 'e2e';

import type { FixtureOps } from './fixture-runner.js';

export const TERMINAL_RUN = new Set(['succeeded', 'failed', 'cancelled', 'timeout']);
export const uid = () => `${Date.now().toString(36)}${crypto.randomUUID().slice(0, 6)}`;
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const parseJ = <T>(t: string): T | null => {
  try {
    return t ? (JSON.parse(t) as T) : null;
  } catch {
    return null;
  }
};
const okSt = (s: number, e?: number | number[]) => (e === undefined ? s >= 200 && s < 300 : [e].flat().includes(s));
type ReqOpts = { rawBody?: Uint8Array; contentType?: string };
type RawFn = (m: string, p: string, b?: unknown, o?: ReqOpts) => Promise<{ status: number; text: string }>;
const wrapApi = (raw: RawFn) => {
  const req = async <T = unknown>(k: string, p: string, b?: unknown, e?: number | number[]) => {
    const r = await raw(k, p, b);
    if (!okSt(r.status, e)) throw new Error(`${k} ${p} ${r.status}: ${r.text}`);
    return parseJ<T>(r.text) as T;
  };
  const bad = async (k: string, p: string, st: number, code: string | readonly string[], b?: unknown) => {
    const r = await raw(k, p, b);
    expect(r.status).toBe(st);
    const c = parseJ<{ code?: string }>(r.text)?.code;
    if (typeof code !== 'string') expect(code).toContain(c);
    else if (c !== undefined) expect(c).toBe(code);
    else expect(r.text).toContain(code);
  };
  const v =
    (k: string) =>
    <T = unknown>(p: string, b?: unknown, e?: number | number[]) =>
      req<T>(k, p, b, e);
  const g =
    (k: string) =>
    <T = unknown>(p: string, e?: number | number[]) =>
      req<T>(k, p, undefined, e);
  return { raw, bad, get: g('GET'), post: v('POST'), put: v('PUT'), patch: v('PATCH'), del: g('DELETE') };
};
export type JsonApi = ReturnType<typeof wrapApi>;
export type CleanItem = [string, string, string, number[]];
export type PollFn<T> = () => Promise<T | null | undefined | false>;
export const mkAgent = (api: Pick<JsonApi, 'post'>, slug: string, name: string, extra?: Record<string, unknown>) =>
  api.post<{ id: string; slug: string; serverIds: string[] }>('/api/agents', { slug, name, ...extra }, 201);
export const browserApi = (b: Browser) =>
  wrapApi((m, p, body) => {
    const arg = { m, p, b: body === undefined ? null : JSON.stringify(body) };
    return b.evaluate(async (i: typeof arg) => {
      const init =
        i.b === null ? { method: i.m } : { method: i.m, headers: { 'content-type': 'application/json' }, body: i.b };
      const r = await fetch(i.p, init);
      return { status: r.status, text: await r.text() };
    }, arg);
  });
export function httpClient(getBase: () => string) {
  const req = async (m: string, p: string, cookie = '', b?: unknown, o?: ReqOpts) => {
    const h: Record<string, string> = cookie ? { cookie } : {};
    let body: BodyInit | undefined;
    if (o?.rawBody) [h['content-type'], body] = [o.contentType ?? 'application/octet-stream', Buffer.from(o.rawBody)];
    else if (b !== undefined) [h['content-type'], body] = ['application/json', JSON.stringify(b)];
    const r = await fetch(`${getBase()}${p}`, { method: m, headers: h, ...(body ? { body } : {}) });
    return { status: r.status, text: await r.text(), headers: r.headers };
  };
  const login = async (username: string, password: string) => {
    const r = await req('POST', '/api/auth/login', '', { username, password });
    if (r.status !== 200) throw new Error(`Login failed for ${username}: ${r.status} ${r.text}`);
    const ck = r.headers
      .getSetCookie()
      .reduce((a, c) => (c.split(';')[0] ? `${a ? `${a}; ` : ''}${c.split(';')[0]}` : a), '');
    if (!ck.includes('agentport_token=')) throw new Error(`Missing agentport_token cookie: ${ck}`);
    return ck;
  };
  return { req, login, as: (c: () => string) => wrapApi((m, p, b, o) => req(m, p, c(), b, o)) };
}
export const ui = (s: Screen, b?: Browser, defMs?: number) => {
  const btn = (n: string | RegExp, ex?: boolean) =>
    ex === undefined ? s.getByRole('button', n) : s.getByRole('button', { name: n, exact: ex });
  const txt = (t: string | RegExp, ex?: boolean) => (ex === undefined ? s.getByText(t) : s.getByText(t, { exact: ex }));
  const dlg = (n?: string) => (n === undefined ? s.getByRole('dialog') : s.getByRole('dialog', n));
  const h1 = (n?: string) => s.getByRole('heading', n === undefined ? { level: 1 } : { level: 1, name: n });
  const link = (n: string | RegExp, ex = true) => s.getByRole('link', { name: n, exact: ex });
  const vis = (loc: Locator, ms = defMs) => expect(loc).toBeVisible(ms === undefined ? undefined : { timeout: ms });
  const visAll = async (ls: Locator[], ms = defMs) => {
    for (const l of ls) await vis(l, ms);
  };
  const tap = (n: string | RegExp, ex?: boolean) => btn(n, ex).tap();
  const tap1 = (n: string | RegExp, ex?: boolean) => btn(n, ex).first().tap();
  const tapTab = (n: string | RegExp, ex = true) => s.getByRole('tab', { name: n, exact: ex }).tap();
  const see = (t: string | RegExp, ex?: boolean, ms = defMs) => vis(txt(t, ex), ms);
  const see1 = (t: string | RegExp, ex?: boolean, ms = defMs) => vis(txt(t, ex).first(), ms);
  const seeAll = async (xs: Array<string | [string | RegExp, boolean?]>, ms = defMs) => {
    for (const x of xs) await (Array.isArray(x) ? see(x[0], x[1], ms) : see(x, true, ms));
  };
  const tapSee = async (n: string | RegExp, t: string | RegExp, ex?: boolean) => (await tap(n, ex), await see(t));
  const fill = async (m: Record<string, string>) => {
    for (const [k, v] of Object.entries(m)) await b!.locator(k).fill(v);
  };
  const sendMsg = async (t: string) => (await s.getByRole('textbox', '消息').fill(t), await tap('发送消息'));
  const openDlg = async (n: string | RegExp, title?: string, ex?: boolean, ms = defMs) => {
    await tap(n, ex);
    const d = dlg(title);
    await vis(d, ms);
    return d;
  };
  const closeDlg = async (d: Locator, bName = '关闭', wait: 'hidden' | 'detached' = 'detached') => {
    await d.getByRole('button', bName, { exact: true }).tap();
    await (wait === 'hidden' ? expect(d).toBeHidden() : d.waitFor({ state: 'detached' }));
  };
  const a = { btn, txt, dlg, h1, link, vis, visAll, tap, tap1, tapTab };
  return { ...a, see, see1, seeAll, tapSee, fill, sendMsg, openDlg, closeDlg };
};
export async function waitUntil<T>(l: string, ms: number, read: PollFn<T>, step = 1_000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end;) {
    const v = await read();
    if (v) return v;
    await sleep(step);
  }
  throw new Error(`等待超时：${l}`);
}
export async function saveShot(app: App, dir: string, label: string) {
  mkdirSync(dir, { recursive: true });
  const target = join(dir, `${label}.png`);
  await Bun.write(target, Bun.file(await app.screenshot(label)));
  expect(target.length).toBeGreaterThan(0);
}
export type RoleMatrix = {
  revision: number;
  roles: Array<{
    id: string;
    name: string;
    systemKey: string | null;
    grants: Array<{ permissionId: string; scope: string }>;
  }>;
};
type Grants = ReadonlyArray<readonly [string, string]>;
export async function addUserRole(api: Pick<JsonApi, 'get' | 'put'>, name: string, extra: Grants) {
  const m = await api.get<RoleMatrix>('/api/roles', 200);
  const userRole = m.roles.find((r) => r.systemKey === 'user');
  if (!userRole) throw new Error('角色矩阵缺少用户角色');
  const grants = [...userRole.grants, ...extra.map(([permissionId, scope]) => ({ permissionId, scope }))];
  const roles = [...m.roles.map(({ id, name: n, grants: g }) => ({ id, name: n, grants: g })), { name, grants }];
  const res = await api.put<RoleMatrix>('/api/roles', { expectedRevision: m.revision, roles }, 200);
  const created = res.roles.find((r) => r.name === name);
  if (!created) throw new Error(`自定义角色未出现：${name}`);
  return { userRole, created };
}
type McpRes = { isError?: boolean; content: Array<{ type: string; text?: string }> };
export function mcpClient(url: string, token: string, extra: Record<string, string> = {}, proto = '2025-03-26') {
  let [seq, ver] = [1, proto];
  const h0 = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  const baseH: Record<string, string> = { ...h0, authorization: `Bearer ${token}`, ...extra };
  const rawPost = (payload: unknown, withProto = true) => {
    const headers = withProto ? { ...baseH, 'mcp-protocol-version': ver } : baseH;
    return fetch(url, { method: 'POST', headers, body: JSON.stringify(payload) });
  };
  const rpcRaw = async (method: string, params?: unknown, withProto = method !== 'initialize') => {
    const body = { jsonrpc: '2.0', id: seq++, method, ...(params !== undefined ? { params } : {}) };
    const res = await rawPost(body, withProto);
    const [ct, text] = [res.headers.get('content-type') ?? '', await res.text()];
    if (!text) return { status: res.status, body: null };
    if (ct.includes('text/event-stream')) {
      const data = text.split('\n').reduce((a, l) => (l.startsWith('data: ') ? l.slice(6).trim() || a : a), '');
      return { status: res.status, body: data ? (JSON.parse(data) as unknown) : null };
    }
    const isJ = ct.includes('json') || text.trimStart().startsWith('{');
    return { status: res.status, body: isJ ? (JSON.parse(text) as unknown) : text };
  };
  const rpc = async <T>(method: string, params?: unknown): Promise<T> => {
    const { status, body } = await rpcRaw(method, params);
    if (status < 200 || status >= 300) throw new Error(`MCP ${method} HTTP ${status}: ${JSON.stringify(body)}`);
    const msg = body as { result?: T; error?: { code?: number; message?: string } } | null;
    if (!msg) throw new Error(`Empty response for MCP ${method}`);
    if (msg.error) throw new Error(`MCP JSON-RPC error (${msg.error.code}): ${msg.error.message}`);
    return msg.result as T;
  };
  const initialize = async (name = 'e2e-mcp-client', notify = true) => {
    const p = { protocolVersion: ver, capabilities: {}, clientInfo: { name, version: '1.0.0' } };
    const res = await rpc<{ protocolVersion?: string; serverInfo?: { name?: string } }>('initialize', p);
    if (res.protocolVersion) ver = res.protocolVersion;
    if (notify) {
      const n = await rawPost({ jsonrpc: '2.0', method: 'notifications/initialized' }, true);
      if (!n.ok && n.status !== 202 && n.status !== 204) throw new Error(`MCP initialized failed: ${n.status}`);
    }
    return res;
  };
  const tool = async (name: string, args: Record<string, unknown>, wantErr: boolean) => {
    const res = await rpc<McpRes>('tools/call', { name, arguments: args });
    if (wantErr) expect(res.isError).toBe(true);
    else expect(res.isError).not.toBe(true);
    return res.content.find((c) => c.type === 'text')?.text ?? '';
  };
  const callOk = async <T = Record<string, unknown>>(n: string, a: Record<string, unknown> = {}) => {
    const t = await tool(n, a, false);
    if (!t) throw new Error(`Expected text in MCP result for ${n}`);
    return JSON.parse(t) as T;
  };
  const callErr = async (n: string, a: Record<string, unknown> = {}) => {
    const raw = await tool(n, a, true);
    const i = raw.indexOf(':');
    return { code: i > 0 ? raw.slice(0, i).trim() : '', message: i > 0 ? raw.slice(i + 1).trim() : raw, raw };
  };
  return { rawPost, rpcRaw, rpc, initialize, callOk, callErr };
}
export async function cleanAll(api: Pick<JsonApi, 'raw'>, items: CleanItem[], errors: unknown[]) {
  for (const [m, p, label, ok] of items) {
    const r = await api.raw(m, p).catch((e: unknown) => (errors.push(e), null));
    if (r && !ok.includes(r.status)) errors.push(new Error(`清理 ${label} 失败 ${r.status}: ${r.text}`));
  }
}
export function throwCollected(errors: unknown[], msg: string) {
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, msg);
}
type Args<F> = F extends (...a: infer A) => unknown ? A : never;
type Res<F> = F extends (...a: never[]) => infer R ? Awaited<R> : never;
const FX_RUNNER = Bun.fileURLToPath(new URL('./fixture-runner.ts', import.meta.url));
const FX_ROOT = Bun.fileURLToPath(new URL('../../', import.meta.url));
export function fixtureFor<S extends keyof FixtureOps>(scenario: S) {
  return async <A extends keyof FixtureOps[S]>(
    op: A,
    ...args: Args<FixtureOps[S][A]>
  ): Promise<Res<FixtureOps[S][A]>> => {
    const dbUrl = process.env.E2E_DATABASE_URL;
    if (!dbUrl) throw new Error('E2E_DATABASE_URL must identify the isolated E2E database');
    const { PATH, HOME, TMPDIR, E2E_REDIS_URL, E2E_WORKER_PAUSED } = process.env;
    const env = { PATH, HOME, TMPDIR, E2E_DATABASE_URL: dbUrl, E2E_REDIS_URL, E2E_WORKER_PAUSED };
    const child = Bun.spawn(['bun', '--no-env-file', FX_RUNNER], {
      cwd: FX_ROOT,
      env,
      stdin: new Blob([JSON.stringify({ scenario, operation: op, args })]),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const work = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        work.catch(() => undefined);
        child.kill('SIGKILL');
        reject(new Error(`Fixture ${scenario}/${String(op)} timed out after 60s`));
      }, 60_000);
    });
    const [out, serr, exitCode] = await Promise.race([work, timeout]).finally(() => clearTimeout(timer));
    if (exitCode !== 0) throw new Error(`Fixture ${scenario}/${String(op)} failed\n${serr}`);
    const parsed = parseJ<{ result: Res<FixtureOps[S][A]> }>(out);
    if (!parsed) throw new Error(`Fixture ${scenario}/${String(op)} returned invalid JSON`);
    return parsed.result;
  };
}
