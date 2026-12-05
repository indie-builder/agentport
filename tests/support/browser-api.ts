import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser } from '@e2e-dev/web';
import type { App } from 'e2e';

export const TERMINAL_RUN = new Set(['succeeded', 'failed', 'cancelled', 'timeout']);
export const uid = () => `${Date.now().toString(36)}${crypto.randomUUID().slice(0, 4)}`;

export function browserFetch(
  browser: Browser,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; text: string }> {
  return browser.evaluate(
    async (i: { method: string; path: string; body: string | null }) => {
      const r = await fetch(i.path, {
        method: i.method,
        ...(i.body === null
          ? {}
          : { headers: { 'content-type': 'application/json' }, body: i.body }),
      });
      return { status: r.status, text: await r.text() };
    },
    { method, path, body: body === undefined ? null : JSON.stringify(body) },
  );
}

async function apiRes<T>(
  browser: Browser,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: T | null; text: string }> {
  const r = await browserFetch(browser, method, path, body);
  let json: T | null = null;
  try {
    json = r.text === '' ? null : (JSON.parse(r.text) as T);
  } catch {
    json = null;
  }
  return { status: r.status, json, text: r.text };
}

export async function apiOk<T>(
  browser: Browser,
  method: string,
  path: string,
  body?: unknown,
  expected?: number | number[],
): Promise<T> {
  const r = await apiRes<T>(browser, method, path, body);
  const ok =
    expected === undefined
      ? r.status >= 200 && r.status < 300
      : (Array.isArray(expected) ? expected : [expected]).includes(r.status);
  if (!ok) throw new Error(`${method} ${path} ${r.status}: ${r.text}`);
  return r.json as T;
}

export async function waitUntil<T>(
  label: string,
  timeoutMs: number,
  read: () => Promise<T | null | undefined | false>,
  intervalMs = 1_000,
): Promise<T> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const v = await read();
    if (v) return v;
    await Bun.sleep(intervalMs);
  }
  throw new Error(`等待超时：${label}`);
}

export async function saveShot(app: App, dir: string, label: string): Promise<string> {
  mkdirSync(dir, { recursive: true });
  const target = join(dir, `${label}.png`);
  copyFileSync(await app.screenshot(label), target);
  return target;
}
