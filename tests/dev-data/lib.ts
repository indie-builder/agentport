import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { access, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Browser } from '@e2e-dev/web';
import type { App, Screen } from 'e2e';
import { encodePackage } from '../../packages/api/src/lib/package-zip.js';
import {
  ApiError,
  apiClient,
  type Client,
  dlgBtn,
  fillForm,
  must,
  pickSel,
  pollNonNull,
  pollUntil,
  TERMINAL_RUNS,
  tapBtn,
  vis,
} from '../support/fixture.js';

export {
  ApiError as DatasetApiError,
  apiClient,
  type Client,
  dlgBtn,
  fillForm,
  must,
  pickSel,
  pollNonNull,
  pollUntil,
  TERMINAL_RUNS,
  tapBtn,
  vis,
};

export const DATASET_ID = 'devdata-qinghe-v1';
export const DISPLAY = '【青禾演示】';
const rootDir = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));

export const nowIso = () => new Date().toISOString();
export const enc = (v: string) => encodeURIComponent(v);
export const failer =
  (prefix: string): ((msg: string) => never) =>
  (msg) => {
    throw new Error(`${prefix}${msg}`);
  };

export function datasetPath(section: string): string {
  if (!/^[a-z]+$/.test(section)) throw new Error(`非法 manifest 分区：${section}`);
  const dir = process.env.E2E_DEV_DATASET_DIR
    ? path.resolve(process.env.E2E_DEV_DATASET_DIR)
    : path.join(rootDir, 'data', 'dev-dataset');
  return path.join(dir, DATASET_ID, `${section}.json`);
}

export const originOf = (u: string | undefined): string | null => {
  if (!u) return null;
  try {
    return new URL(u).origin;
  } catch {
    return null;
  }
};
export const requireOrigin = async (app: App, browser: Browser) =>
  must(originOf(app.baseUrl ?? (await browser.url())), '无法解析 origin');
export async function manifestExists(section: string) {
  try {
    await access(datasetPath(section));
    return true;
  } catch {
    return false;
  }
}
export function readJsonSync<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}
export async function readManifest<T>(section: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(datasetPath(section), 'utf8')) as T;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return fallback;
    throw e;
  }
}
export function writeManifest(section: string, value: unknown): void {
  const file = datasetPath(section);
  const temp = `${file}.tmp-${crypto.randomUUID()}`;
  mkdirSync(path.dirname(file), { recursive: true });
  try {
    writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}
export async function writePluginZip(entries: Record<string, string>) {
  const dir = await mkdtemp(path.join(tmpdir(), `${DATASET_ID}-plugin-`));
  const file = path.join(dir, `${DATASET_ID}-plugin.zip`);
  await writeFile(file, encodePackage(entries));
  return { dir, file };
}
export async function requireAdminSession(client: Client) {
  const me = await client.get<{
    authenticated: boolean;
    user?: { businessId: string; username: string };
  }>('/api/auth/me');
  if (!me.authenticated || !me.user) throw new Error('E2E 管理员会话未生效');
  return me.user;
}

export function ownBy<T extends { id: string }>(
  items: readonly T[],
  recId: string | undefined,
  key: keyof T & string,
  expected: T[keyof T],
  label: string,
  fail: (msg: string) => never,
): T | null {
  if (recId !== undefined) {
    const owned = items.find((i) => i.id === recId);
    if (!owned) return fail(`${label} 已归属 ${DATASET_ID}，但当前不存在`);
    if (owned[key] !== expected) return fail(`${label} 名称已被改为 ${String(owned[key])}`);
    return owned;
  }
  if (items.some((i) => i[key] === expected))
    return fail(`${label} 已存在但不在 ${DATASET_ID} manifest 中`);
  return null;
}

export const pollFast = <T>(
  label: string,
  read: () => Promise<T>,
  accept: (v: T) => boolean,
  timeoutMs = 20_000,
) => pollUntil(label, read, accept, { timeoutMs, intervalMs: 250 });
export const poll2s = <T>(
  label: string,
  read: () => Promise<T>,
  accept: (v: T) => boolean,
  timeoutMs = 60_000,
) => pollUntil(label, read, accept, { timeoutMs, intervalMs: 2_000 });

export function one<T>(items: readonly T[], pred: (item: T) => boolean, label: string): T {
  const m = items.filter(pred);
  if (m.length !== 1) throw new Error(`${label} 应恰好一条（实际 ${m.length}）`);
  return must(m[0], `${label} 缺失`);
}
export function singleOrNull<T>(
  items: readonly T[],
  pred: (i: T) => boolean,
  dupMsg: string,
  fail: (m: string) => never,
) {
  const m = items.filter(pred);
  if (m.length > 1) return fail(dupMsg);
  return m[0] ?? null;
}

export function createVerifier(title: string, initial: string[] = []) {
  const problems = [...initial];
  return {
    problems,
    check(cond: unknown, msg: string) {
      if (!cond) problems.push(msg);
    },
    failIfAny() {
      if (problems.length > 0)
        throw new Error(`${title}：\n- ${[...new Set(problems)].join('\n- ')}`);
    },
  };
}

export const sameIds = (a: string[], b: string[]) =>
  a.length === b.length && a.every((id) => b.includes(id));

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}
export const sameSchema = (actual: Record<string, unknown>, text: string) =>
  canonical(actual) === canonical(JSON.parse(text));

export async function pickOption(screen: Screen, browser: Browser, label: string, option: string) {
  await screen.getByRole('combobox', label).tap();
  await browser.locator('[role="option"]').filter({ hasText: option }).first().click();
  await browser.keyboard.press('Escape');
}
export async function rowMenu(
  screen: Screen,
  browser: Browser,
  rowText: string,
  action: string,
  item: string,
) {
  const row = browser.locator('tr').filter({ hasText: rowText }).first();
  await row.getByRole('button', { name: action }).tap();
  await screen.getByRole('menuitem', item, { exact: true }).tap();
  return row;
}

export async function uiCreate(
  ctx: Ctx,
  url: string,
  openBtn: string,
  fields: Record<string, string>,
  submitBtn: string,
  inDlg = false,
) {
  await ctx.app.open(url);
  await ctx.screen.getByRole('button', openBtn).first().tap();
  await fillForm(ctx.browser, fields);
  await (inDlg ? dlgBtn(ctx.screen, submitBtn) : tapBtn(ctx.screen, submitBtn));
}

export type AgentRef = { id: string; slug: string; name: string };
export type AgentSummary = AgentRef & {
  enabled: boolean;
  role: string;
  model: string;
  uiFormat: 'markdown' | 'openui';
  parentId: string | null;
  createdAt: string;
};
export type AgentDetail = AgentSummary & {
  systemPrompt: string;
  runtimeEnvironmentId: string | null;
  serverIds: string[];
  skillIds: string[];
  subAgentIds: string[];
  pluginBindings: Array<{ pluginId: string }>;
  timeoutMs: number;
  updatedAt: string;
};
export type RunDetail = {
  run: { id: string; agentId: string; status: string; trigger: string; error: string | null };
  conversation: { id: string } | null;
};
export type ConversationDetail = {
  conversation: { id: string; agentId: string; title: string };
  messages: Array<{
    id: string;
    role: string;
    content: unknown;
    runId: string | null;
    uiFormat: 'markdown' | 'openui';
    uiProgram: string | null;
  }>;
};
export type ScheduleItem = {
  id: string;
  agentId: string;
  name: string;
  cron: string;
  prompt: string;
  enabled: boolean;
  lastRunAt: string | null;
};
export type FilesInfo = {
  mcpJson: string;
  subAgents: Array<{ slug: string }>;
  skills: Array<{ slug: string }>;
  workflows: Array<{ slug: string; content: string }>;
  hookFiles: Array<{ path: string; content: string; executable: boolean }>;
  rules: Array<{ slug: string }>;
  outputStyles: Array<{ slug: string }>;
  selectedOutputStyle: string | null;
  plugins: Array<{ slug: string }>;
};
export type Ctx = { app: App; screen: Screen; browser: Browser; client: Client };
