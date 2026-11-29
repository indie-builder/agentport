import { execFile } from 'node:child_process';
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { Browser } from '@e2e-dev/web';
import { type App, expect, type Locator, type Screen } from 'e2e';
import type { scenarios } from './scenarios.js';

type Scenarios = { [K in keyof typeof scenarios]: Awaited<ReturnType<(typeof scenarios)[K]>> };
type Args<F> = F extends (...args: infer A) => unknown ? A : never;
type Result<F> = F extends (...args: never[]) => infer R ? Awaited<R> : never;

const runner = fileURLToPath(new URL('./fixtures/run.ts', import.meta.url));
const root = fileURLToPath(new URL('../../', import.meta.url));

export const TERMINAL_RUNS = new Set(['succeeded', 'failed', 'cancelled', 'timeout']);
export const vis = (loc: Locator, timeout = 30_000) => expect(loc).toBeVisible({ timeout });
export const tapBtn = (screen: Screen, name: string, exact = true) =>
  screen.getByRole('button', { name, exact }).tap();
export const dlgBtn = (screen: Screen, name: string) =>
  screen.getByRole('dialog').getByRole('button', { name, exact: true }).tap();
export async function fillForm(browser: Browser, fields: Record<string, string>) {
  for (const [sel, val] of Object.entries(fields)) await browser.locator(sel).fill(val);
}
export async function pickSel(browser: Browser, sel: string, opt: string) {
  await browser.locator(sel).click();
  await browser.locator('[role="option"]').filter({ hasText: opt }).first().click();
}

export async function fixture<S extends keyof Scenarios, A extends keyof Scenarios[S]>(
  scenario: S,
  operation: A,
  ...args: Args<Scenarios[S][A]>
): Promise<Result<Scenarios[S][A]>> {
  const E2E_DATABASE_URL = process.env.E2E_DATABASE_URL;
  if (!E2E_DATABASE_URL)
    throw new Error('E2E_DATABASE_URL must identify the isolated E2E database');
  const { PATH, HOME, TMPDIR, E2E_REDIS_URL, E2E_WORKER_PAUSED } = process.env;
  return new Promise((resolve, reject) => {
    const child = execFile(
      'bun',
      ['--no-env-file', runner],
      {
        cwd: root,
        env: { PATH, HOME, TMPDIR, E2E_DATABASE_URL, E2E_REDIS_URL, E2E_WORKER_PAUSED },
        timeout: 60_000,
        maxBuffer: 8 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err)
          return reject(
            new Error(`Fixture ${scenario}/${String(operation)} failed\n${stderr}`, { cause: err }),
          );
        try {
          resolve(JSON.parse(stdout).result);
        } catch (cause) {
          reject(
            new Error(`Fixture ${scenario}/${String(operation)} returned invalid JSON`, { cause }),
          );
        }
      },
    );
    child.stdin?.on('error', reject);
    child.stdin?.end(JSON.stringify({ scenario, operation, args }));
  });
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function browserFetch(
  browser: Browser,
  method: string,
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
) {
  return browser.evaluate(
    async (i: {
      method: string;
      path: string;
      body: string | null;
      headers: Record<string, string> | null;
    }) => {
      const hasBody = i.body !== null;
      const reqHeaders =
        !hasBody && !i.headers
          ? undefined
          : { ...(hasBody ? { 'content-type': 'application/json' } : {}), ...i.headers };
      const res = await fetch(i.path, {
        method: i.method,
        ...(reqHeaders ? { headers: reqHeaders } : {}),
        ...(hasBody && i.body !== null ? { body: i.body } : {}),
      });
      return { status: res.status, text: await res.text() };
    },
    {
      method,
      path,
      body: body === undefined ? null : JSON.stringify(body),
      headers: headers ?? null,
    },
  );
}

export async function api<T>(
  browser: Browser,
  requestPath: string,
  init: {
    method?: string | undefined;
    body?: unknown;
    expected?: number | number[] | undefined;
    headers?: Record<string, string> | undefined;
  } = {},
): Promise<T> {
  if (!requestPath.startsWith('/api/'))
    throw new Error(`api() 只接受同源 /api 路径：${requestPath}`);
  const method = init.method ?? 'GET';
  const res = await browserFetch(browser, method, requestPath, init.body, init.headers);
  const ok =
    init.expected === undefined
      ? res.status >= 200 && res.status < 300
      : (Array.isArray(init.expected) ? init.expected : [init.expected]).includes(res.status);
  if (!ok)
    throw new ApiError(res.status, `API ${method} ${requestPath} 返回 ${res.status}：${res.text}`);
  return (res.text === '' ? undefined : JSON.parse(res.text)) as T;
}

async function apiAllPages<T>(
  browser: Browser,
  requestPath: string,
  params: Record<string, string> = {},
): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | null = null;
  const [base, existingQuery = ''] = requestPath.split('?');
  do {
    const search = new URLSearchParams(existingQuery);
    for (const [k, v] of Object.entries(params)) search.set(k, v);
    if (cursor !== null) search.set('cursor', cursor);
    const qs = search.toString();
    const page = await api<{ items: T[]; nextCursor: string | null }>(
      browser,
      qs ? `${base}?${qs}` : (base ?? requestPath),
    );
    items.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor !== null);
  return items;
}

export function apiClient(browser: Browser) {
  return {
    get: <T>(p: string, expected?: number | number[]) =>
      api<T>(browser, p, { method: 'GET', expected }),
    items: <T>(p: string, expected?: number | number[]) =>
      api<{ items: T[] }>(browser, p, { method: 'GET', expected }).then((r) => r.items),
    post: <T>(
      p: string,
      body?: unknown,
      expected?: number | number[],
      headers?: Record<string, string>,
    ) => api<T>(browser, p, { method: 'POST', body, expected, headers }),
    put: <T>(p: string, body?: unknown, expected?: number | number[]) =>
      api<T>(browser, p, { method: 'PUT', body, expected }),
    patch: <T>(p: string, body?: unknown, expected?: number | number[]) =>
      api<T>(browser, p, { method: 'PATCH', body, expected }),
    del: <T = void>(p: string, expected?: number | number[]) =>
      api<T>(browser, p, { method: 'DELETE', expected }),
    pages: <T>(p: string, params?: Record<string, string>) => apiAllPages<T>(browser, p, params),
  };
}
export type Client = ReturnType<typeof apiClient>;

export async function pollUntil<T>(
  label: string,
  read: () => Promise<T>,
  accept: (v: T) => boolean,
  opts: { timeoutMs?: number | undefined; intervalMs?: number | undefined } = {},
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const intervalMs = opts.intervalMs ?? 1_000;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const last = await read();
    if (accept(last)) return last;
    if (Date.now() >= deadline)
      throw new Error(
        `等待超时（${Math.round(timeoutMs / 1000)}s）：${label}（${JSON.stringify(last)}）`,
      );
    await sleep(intervalMs);
  }
}

export function pollNonNull<T>(
  label: string,
  read: () => Promise<T | null>,
  accept: (v: T) => boolean = () => true,
  opts: { timeoutMs?: number | undefined; intervalMs?: number | undefined } = {},
): Promise<T> {
  return pollUntil(label, read, (v) => v !== null && accept(v), opts).then((v) =>
    must(v, `${label} 为空`),
  );
}

export const uniqueSuffix = () => `${Date.now().toString(36)}${crypto.randomUUID().slice(0, 4)}`;
export function assertOk(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
export function must<T>(value: T | null | undefined, message: string): T {
  if (value === null || value === undefined) throw new Error(message);
  return value;
}
export const login = (browser: Browser, account: { username: string; password: string }) =>
  api<void>(browser, '/api/auth/login', { method: 'POST', body: account, expected: 200 });
export const adminLogin = (browser: Browser) =>
  login(browser, {
    username: process.env.E2E_ADMIN_USER ?? 'admin',
    password: process.env.E2E_ADMIN_PASSWORD ?? '',
  });
export function createShot(app: App, dir: string) {
  return async (label: string, msg?: string) => {
    mkdirSync(dir, { recursive: true });
    const target = join(dir, `${label}.png`);
    copyFileSync(await app.screenshot(label), target);
    assertOk(target.length > 0, msg ?? `截图未生成：${label}`);
    return target;
  };
}
export const createAgent = (browser: Browser, body: Record<string, unknown>, expected = 201) =>
  api<{ id: string }>(browser, '/api/agents', { method: 'POST', expected, body });
