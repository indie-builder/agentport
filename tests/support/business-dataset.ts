import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { access, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Browser } from '@e2e-dev/web';
import { encodePackage } from '../../packages/api/src/lib/package-zip.js';
import { browserFetch } from './browser-api.js';

export const DATASET_ID = 'devdata-qinghe-v1';
const projectRoot = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));

export const enc = encodeURIComponent;
export const sameIds = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((id) => b.includes(id));

export function must<T>(v: T | null | undefined, msg: string): T {
  if (v === null || v === undefined) throw new Error(msg);
  return v;
}

export function exactlyOne<T>(items: readonly T[], label: string): T {
  if (items.length !== 1 || items[0] === undefined) {
    throw new Error(`[${DATASET_ID}] 期望恰好 1 个${label}，实际 ${items.length} 个`);
  }
  return items[0];
}

export async function poll<T>(
  read: () => Promise<T>,
  done: (v: T) => boolean,
  label: string,
  timeoutMs = 20_000,
  intervalMs = 250,
): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await read();
    if (done(v)) return v;
    if (Date.now() > end) throw new Error(`等待超时：${label}`);
    await Bun.sleep(intervalMs);
  }
}

export function datasetPath(section: string): string {
  if (!/^[a-z]+$/.test(section)) throw new Error(`非法 manifest 分区：${section}`);
  const root = process.env.E2E_DEV_DATASET_DIR
    ? path.resolve(process.env.E2E_DEV_DATASET_DIR)
    : path.join(projectRoot, 'data', 'dev-dataset');
  return path.join(root, DATASET_ID, `${section}.json`);
}

export class DatasetApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function api<T>(
  browser: Browser,
  reqPath: string,
  init: { method?: string; body?: unknown } = {},
): Promise<T> {
  if (!reqPath.startsWith('/api/')) throw new Error(`api() 只接受同源 /api 路径：${reqPath}`);
  const method = init.method ?? 'GET';
  const res = await browserFetch(browser, method, reqPath, init.body);
  if (res.status < 200 || res.status >= 300) {
    throw new DatasetApiError(
      res.status,
      `API ${method} ${reqPath} 返回 ${res.status}：${res.text}`,
    );
  }
  return (res.text === '' ? undefined : JSON.parse(res.text)) as T;
}

export async function apiAllPages<T>(browser: Browser, reqPath: string): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | undefined;
  do {
    const sep = reqPath.includes('?') ? '&' : '?';
    const url = cursor === undefined ? reqPath : `${reqPath}${sep}cursor=${enc(cursor)}`;
    const page = await api<{ items: T[]; nextCursor: string | null }>(browser, url);
    items.push(...page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return items;
}

export function apiClient(b: Browser) {
  return {
    get: <T>(p: string) => api<T>(b, p),
    post: <T>(p: string, body?: unknown) => api<T>(b, p, { method: 'POST', body }),
    put: <T>(p: string, body?: unknown) => api<T>(b, p, { method: 'PUT', body }),
    patch: <T>(p: string, body?: unknown) => api<T>(b, p, { method: 'PATCH', body }),
    all: <T>(p: string) => apiAllPages<T>(b, p),
  };
}

export async function manifestExists(section: string): Promise<boolean> {
  try {
    await access(datasetPath(section));
    return true;
  } catch {
    return false;
  }
}

export async function readManifest<T>(section: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(datasetPath(section), 'utf8')) as T;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return fallback;
    throw err;
  }
}

export function writeManifest(section: string, value: unknown): void {
  const file = datasetPath(section);
  const tmp = `${file}.tmp-${crypto.randomUUID()}`;
  mkdirSync(path.dirname(file), { recursive: true });
  try {
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export async function writePluginZip(entries: Record<string, string>) {
  const dir = await mkdtemp(path.join(tmpdir(), `${DATASET_ID}-plugin-`));
  const file = path.join(dir, `${DATASET_ID}-plugin.zip`);
  await writeFile(file, encodePackage(entries));
  return { dir, file };
}
