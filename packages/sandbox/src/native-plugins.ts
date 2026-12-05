import { lstat, mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, sep } from 'node:path';
import * as S from '@agentport/shared';
import * as Bun from 'bun';
import { isEntry, readTask } from './ndjson.js';

const TMP_DIR = (Bun.env.TMPDIR || '/tmp').replace(/\/+$/, '');
const require = createRequire(import.meta.url);
const sanitize = (msg: string) => msg.replace(/\s+/g, ' ').trim().slice(0, 500);
class ActionFailure extends Error {
  constructor(
    readonly phase: string,
    msg: string,
  ) {
    super(sanitize(msg));
  }
}
const fail = (phase: string, msg: string): never => {
  throw new ActionFailure(phase, msg);
};
const parseJson = (text: string, phase: string, msg: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return fail(phase, msg);
  }
};

export function resolveNativeCli(): string {
  const fromSdk = createRequire(require.resolve('@anthropic-ai/claude-agent-sdk'));
  const base = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`;
  const rep = process.report?.getReport() as
    | { header?: { glibcVersionRuntime?: string } }
    | undefined;
  const musl = process.platform === 'linux' && rep?.header?.glibcVersionRuntime === undefined;
  const names =
    process.platform !== 'linux' ? [base] : musl ? [`${base}-musl`, base] : [base, `${base}-musl`];
  const exe = process.platform === 'win32' ? '.exe' : '';
  for (const name of names) {
    try {
      return fromSdk.resolve(`${name}/claude${exe}`);
    } catch {}
  }
  return fail('启动', `沙盒缺少 ${process.platform}-${process.arch} 的官方 CLI 依赖`);
}

type Opts = { cliPath?: string; cacheRoot?: string };
type Paths = { cliPath: string; configDir: string; pluginCacheDir: string };

async function runCli(p: Paths, args: string[]) {
  const cwd = await mkdtemp(join(TMP_DIR, 'native-plugin-run-'));
  try {
    const env = {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      HOME: '/tmp',
      TMPDIR: '/tmp',
      LANG: 'C.UTF-8',
      CLAUDE_CONFIG_DIR: p.configDir,
      CLAUDE_CODE_PLUGIN_CACHE_DIR: p.pluginCacheDir,
      CLAUDE_CODE_PLUGIN_PREFER_HTTPS: '1',
      DISABLE_AUTOUPDATER: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    };
    let proc: Bun.Subprocess<'ignore', 'pipe', 'pipe'>;
    try {
      proc = Bun.spawn([p.cliPath, ...args], {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 8 * 1024 * 1024,
      });
    } catch (err) {
      return fail('执行 CLI', S.errorText(err));
    }
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text().catch(() => ''),
      new Response(proc.stderr).text().catch(() => ''),
      proc.exited,
    ]);
    return { code: proc.signalCode === null ? code : 1, stdout, stderr };
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

async function listRaw(p: Paths) {
  const res = await runCli(p, ['plugin', 'list', '--json']);
  if (res.code !== 0)
    fail(
      '列表',
      `CLI 退出码 ${res.code}：${res.stderr.trim().split('\n').at(-1)?.slice(0, 300) || '没有更多信息'}`,
    );
  const raw = parseJson(res.stdout.trim(), '列表', 'CLI 返回的插件目录不是合法 JSON');
  if (!Array.isArray(raw)) return fail('列表', 'CLI 插件目录格式无效');
  return raw.flatMap((entry: unknown) => {
    if (typeof entry !== 'object' || entry === null) return fail('列表', '插件条目格式无效');
    const { id, version, installPath } = entry as Record<string, unknown>;
    if (typeof id === 'string' && id.endsWith('@builtin') && installPath === undefined) return [];
    if (typeof id !== 'string' || typeof installPath !== 'string')
      return fail('列表', '插件条目缺少 id 或 installPath');
    const parsed = S.nativeInstalledPluginSchema.safeParse({
      pluginId: id,
      version: typeof version === 'string' ? version : '',
    });
    return parsed.success ? [{ ...parsed.data, installPath }] : fail('列表', `插件标识无效：${id}`);
  });
}

async function snapshotPlugin(cacheDir: string, installPath: string): Promise<S.PluginFileInput[]> {
  const rf = (msg: string): never => fail('读取', msg);
  const root = await realpath(cacheDir).catch(() => rf('插件缓存目录不存在'));
  const target = await realpath(installPath).catch(() => rf('插件目录不存在或无法访问'));
  if (target === root || !target.startsWith(`${root}${sep}`)) rf('插件目录不在平台缓存内');
  if (!(await lstat(target)).isDirectory()) rf('插件 installPath 不是目录');
  const dec = new TextDecoder('utf-8', { fatal: true });
  const files: S.PluginFileInput[] = [];
  let totalBytes = 0;
  const walk = async (dir: string, prefix: string): Promise<void> => {
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === '.orphaned_at') continue;
      const abs = join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const info = await lstat(abs);
      if (info.isSymbolicLink()) rf(`插件包含符号链接：${rel}`);
      if (entry.name === 'node_modules') rf(`插件包含 node_modules，文本快照不支持：${rel}`);
      if (info.isDirectory()) {
        await walk(abs, rel);
        continue;
      }
      if (!info.isFile()) rf(`插件包含非普通文件：${rel}`);
      if (files.length >= S.AGENT_PACKAGE_MAX_ENTRIES)
        rf(`插件文件数超过 ${S.AGENT_PACKAGE_MAX_ENTRIES} 个`);
      const buf = await Bun.file(abs).bytes();
      totalBytes += buf.byteLength;
      if (totalBytes > S.AGENT_PACKAGE_MAX_UNCOMPRESSED_BYTES)
        rf(`插件文件总大小超过 ${S.AGENT_PACKAGE_MAX_UNCOMPRESSED_BYTES} 字节`);
      let content: string;
      try {
        content = dec.decode(buf);
      } catch {
        return rf(`插件文件不是有效 UTF-8 文本：${rel}`);
      }
      if (content.includes('\0')) rf(`插件文件是二进制：${rel}`);
      if (content.length > S.PLUGIN_FILE_MAX_CODE_UNITS)
        rf(`插件文件超过 ${S.PLUGIN_FILE_MAX_CODE_UNITS} 字符：${rel}`);
      const parsed = S.pluginFileInputSchema.safeParse({
        path: rel,
        content,
        executable: (info.mode & 0o111) !== 0,
      });
      if (!parsed.success) return rf(`插件路径或内容不合法：${rel}`);
      files.push(parsed.data);
    }
  };
  await walk(target, '');
  return files;
}

export async function runNativePluginAction(
  action: S.NativePluginAction,
  opts: Opts = {},
): Promise<S.NativePluginOutput> {
  try {
    const root = opts.cacheRoot ?? S.PLUGIN_CACHE_CONTAINER_DIR;
    const p: Paths = {
      cliPath: opts.cliPath ?? resolveNativeCli(),
      configDir: join(root, 'config'),
      pluginCacheDir: join(root, 'plugins'),
    };
    if (action.action === 'list') {
      const map = new Map((await listRaw(p)).map((e) => [e.pluginId, e]));
      const installed = [...map.values()].map(({ pluginId, version }) => ({ pluginId, version }));
      return { ok: true, installed };
    }
    let pluginId: string;
    let phase = '读取';
    if (action.action === 'install') {
      phase = '安装';
      const args = ['plugin', 'install', action.plugin, '--marketplace', action.marketplace];
      args.push('--scope', 'user', '--json');
      const res = await runCli(p, args);
      const line = res.stdout
        .trim()
        .split('\n')
        .filter((v) => v.trim())
        .at(-1);
      const raw = line === undefined ? null : parseJson(line, '安装', 'CLI 安装结果不是合法 JSON');
      if (typeof raw !== 'object' || raw === null) return fail('安装', 'CLI 安装结果格式无效');
      const {
        outcome,
        pluginId: pid,
        message,
        failureCode,
        shownCommand,
      } = raw as Record<string, unknown>;
      if (outcome !== 'ok' || res.code !== 0) {
        const detail = typeof message === 'string' && message ? message : 'CLI 未说明原因';
        const reason = typeof failureCode === 'string' ? `（${failureCode}）` : '';
        const cmd =
          shownCommand === undefined ? '' : '；市场要求执行的命令需要人工确认，未自动执行';
        return fail('安装', `${detail}${reason}${cmd}`);
      }
      if (typeof pid !== 'string') return fail('安装', 'CLI 安装结果缺少 pluginId');
      pluginId = pid;
    } else pluginId = action.pluginId;
    const entry = (await listRaw(p)).find((e) => e.pluginId === pluginId);
    if (!entry)
      return fail(
        phase,
        phase === '安装' ? `安装后未在目录中找到插件：${pluginId}` : `插件未安装：${pluginId}`,
      );
    const files = await snapshotPlugin(p.pluginCacheDir, entry.installPath);
    return { ok: true, plugin: { pluginId: entry.pluginId, version: entry.version }, files };
  } catch (err) {
    return err instanceof ActionFailure
      ? { ok: false, error: `${err.phase}失败：${err.message}` }
      : { ok: false, error: `执行失败：${sanitize(S.errorText(err))}` };
  }
}

export const listNativePlugins = (o?: Opts) => runNativePluginAction({ action: 'list' }, o);
export const readPlugin = (pluginId: string, o?: Opts) =>
  runNativePluginAction({ action: 'read', pluginId }, o);
export const installPlugin = (i: { marketplace: string; plugin: string }, o?: Opts) =>
  runNativePluginAction({ action: 'install', ...i }, o);

if (isEntry(import.meta.url)) {
  let output: S.NativePluginOutput;
  try {
    const parsed = S.nativePluginActionSchema.safeParse(await readTask('native plugin task'));
    if (!parsed.success) throw new Error('原生插件任务格式无效');
    output = await runNativePluginAction(parsed.data);
  } catch (err) {
    output = { ok: false, error: `任务失败：${sanitize(S.errorText(err))}` };
  }
  process.stdout.write(`${JSON.stringify(output)}\n`);
}
