import { lstat, mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, sep } from 'node:path';
import * as s from '@agentport/shared';
import * as Bun from 'bun';
import { isEntryPoint } from './ndjson-stream.js';
import { readTask } from './stdin-lines.js';

const TMP_DIR = (Bun.env.TMPDIR || '/tmp').replace(/\/+$/, '');
const CLI_MAX_BUFFER = 8 * 1024 * 1024;
const require = createRequire(import.meta.url);

class ActionFailure extends Error {
  constructor(
    readonly phase: string,
    message: string,
  ) {
    super(sanitize(message));
  }
}
const sanitize = (message: string) => message.replace(/\s+/g, ' ').trim().slice(0, 500);
const fail = (phase: string, message: string): never => {
  throw new ActionFailure(phase, message);
};
async function realDir(path: string, missingMsg: string) {
  try {
    return await realpath(path);
  } catch {
    return fail('读取', missingMsg);
  }
}
function decodeText(buffer: Uint8Array, path: string) {
  try {
    const content = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    if (content.includes('\0')) return fail('读取', `插件文件是二进制：${path}`);
    return content;
  } catch (err) {
    if (err instanceof ActionFailure) throw err;
    return fail('读取', `插件文件不是有效 UTF-8 文本：${path}`);
  }
}

async function snapshotPlugin(
  pluginCacheDir: string,
  installPath: string,
): Promise<s.PluginFileInput[]> {
  const root = await realDir(pluginCacheDir, '插件缓存目录不存在');
  const target = await realDir(installPath, '插件目录不存在或无法访问');
  if (target === root || !target.startsWith(`${root}${sep}`))
    return fail('读取', '插件目录不在平台缓存内');
  if (!(await lstat(target)).isDirectory()) return fail('读取', '插件 installPath 不是目录');
  const files: s.PluginFileInput[] = [];
  let totalBytes = 0;

  async function walk(dir: string, prefix: string) {
    for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (entry.name === '.git' || entry.name === '.orphaned_at') continue;
      const abs = join(dir, entry.name);
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      const info = await lstat(abs);
      if (info.isSymbolicLink()) return fail('读取', `插件包含符号链接：${rel}`);
      if (entry.name === 'node_modules')
        return fail('读取', `插件包含 node_modules，文本快照不支持：${rel}`);
      if (info.isDirectory()) {
        await walk(abs, rel);
        continue;
      }
      if (!info.isFile()) return fail('读取', `插件包含非普通文件：${rel}`);
      if (files.length >= s.AGENT_PACKAGE_MAX_ENTRIES)
        return fail('读取', `插件文件数超过 ${s.AGENT_PACKAGE_MAX_ENTRIES} 个`);
      const buffer = await Bun.file(abs).bytes();
      totalBytes += buffer.byteLength;
      if (totalBytes > s.AGENT_PACKAGE_MAX_UNCOMPRESSED_BYTES)
        return fail('读取', `插件文件总大小超过 ${s.AGENT_PACKAGE_MAX_UNCOMPRESSED_BYTES} 字节`);
      const content = decodeText(buffer, rel);
      if (content.length > s.PLUGIN_FILE_MAX_CODE_UNITS)
        return fail('读取', `插件文件超过 ${s.PLUGIN_FILE_MAX_CODE_UNITS} 字符：${rel}`);
      const parsed = s.pluginFileInputSchema.safeParse({
        path: rel,
        content,
        executable: (info.mode & 0o111) !== 0,
      });
      if (!parsed.success) return fail('读取', `插件路径或内容不合法：${rel}`);
      files.push(parsed.data);
    }
  }
  await walk(target, '');
  return files;
}

/** SDK 自己按 platform/arch 选原生 CLI，Alpine 须优先 musl，否则缺动态加载器会启动失败。 */
export function resolveNativeCli(): string {
  const fromSdk = createRequire(require.resolve('@anthropic-ai/claude-agent-sdk'));
  const base = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`;
  const musl =
    process.platform === 'linux' &&
    (process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined)
      ?.header?.glibcVersionRuntime === undefined;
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

type RunnerOpts = { cliPath?: string; cacheRoot?: string };
const resolvePaths = (options: RunnerOpts) => {
  const cacheRoot = options.cacheRoot ?? s.PLUGIN_CACHE_CONTAINER_DIR;
  return {
    cliPath: options.cliPath ?? resolveNativeCli(),
    configDir: join(cacheRoot, 'config'),
    pluginCacheDir: join(cacheRoot, 'plugins'),
  };
};
const parseJson = (text: string, phase: string, message: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return fail(phase, message);
  }
};

/** cwd 用独立空目录：CLI 不会把临时目录里的 marketplace 文件当成项目插件加载；不传 -y。 */
async function runCli(resolved: ReturnType<typeof resolvePaths>, args: string[]) {
  const cwd = await mkdtemp(join(TMP_DIR, 'native-plugin-run-'));
  try {
    let proc: Bun.Subprocess<'ignore', 'pipe', 'pipe'>;
    try {
      proc = Bun.spawn([resolved.cliPath, ...args], {
        cwd,
        env: {
          PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
          HOME: '/tmp',
          TMPDIR: '/tmp',
          LANG: 'C.UTF-8',
          CLAUDE_CONFIG_DIR: resolved.configDir,
          CLAUDE_CODE_PLUGIN_CACHE_DIR: resolved.pluginCacheDir,
          CLAUDE_CODE_PLUGIN_PREFER_HTTPS: '1',
          DISABLE_AUTOUPDATER: '1',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: CLI_MAX_BUFFER,
      });
    } catch (error) {
      return fail('执行 CLI', s.errorText(error));
    }
    const [stdout, stderr, exitCode] = await Promise.all([
      Bun.readableStreamToText(proc.stdout).catch(() => ''),
      Bun.readableStreamToText(proc.stderr).catch(() => ''),
      proc.exited,
    ]);
    return { code: proc.signalCode === null ? exitCode : 1, stdout, stderr };
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

async function listRaw(
  resolved: ReturnType<typeof resolvePaths>,
): Promise<(s.NativeInstalledPlugin & { installPath: string })[]> {
  const result = await runCli(resolved, ['plugin', 'list', '--json']);
  if (result.code !== 0)
    fail(
      '列表',
      `CLI 退出码 ${result.code}：${result.stderr.trim().split('\n').at(-1)?.slice(0, 300) || '没有更多信息'}`,
    );
  const raw = parseJson(result.stdout.trim(), '列表', 'CLI 返回的插件目录不是合法 JSON');
  if (!Array.isArray(raw)) return fail('列表', 'CLI 插件目录格式无效');
  return raw.flatMap((entry: unknown) => {
    if (typeof entry !== 'object' || entry === null) return fail('列表', '插件条目格式无效');
    const { id, version, installPath } = entry as Record<string, unknown>;
    if (typeof id === 'string' && id.endsWith('@builtin') && installPath === undefined) return [];
    if (typeof id !== 'string' || typeof installPath !== 'string')
      return fail('列表', '插件条目缺少 id 或 installPath');
    const parsed = s.nativeInstalledPluginSchema.safeParse({
      pluginId: id,
      version: typeof version === 'string' ? version : '',
    });
    if (!parsed.success) return fail('列表', `插件标识无效：${id}`);
    return [{ ...parsed.data, installPath }];
  });
}

function parseInstallLine(stdout: string, code: number) {
  const line = stdout
    .trim()
    .split('\n')
    .filter((v) => v.trim().length > 0)
    .at(-1);
  const raw = line === undefined ? null : parseJson(line, '安装', 'CLI 安装结果不是合法 JSON');
  if (typeof raw !== 'object' || raw === null) return fail('安装', 'CLI 安装结果格式无效');
  const { outcome, pluginId, message, failureCode, shownCommand } = raw as Record<string, unknown>;
  if (outcome !== 'ok' || code !== 0) {
    const detail = typeof message === 'string' && message.length > 0 ? message : 'CLI 未说明原因';
    return fail(
      '安装',
      `${detail}${typeof failureCode === 'string' ? `（${failureCode}）` : ''}${shownCommand === undefined ? '' : '；市场要求执行的命令需要人工确认，未自动执行'}`,
    );
  }
  return typeof pluginId === 'string' ? pluginId : fail('安装', 'CLI 安装结果缺少 pluginId');
}

async function readSnapshot(
  resolved: ReturnType<typeof resolvePaths>,
  pluginId: string,
  phase: string,
  missingMsg: string,
): Promise<s.NativePluginOutput> {
  const entry = (await listRaw(resolved)).find((c) => c.pluginId === pluginId);
  if (entry === undefined) return fail(phase, missingMsg);
  return {
    ok: true,
    plugin: { pluginId: entry.pluginId, version: entry.version },
    files: await snapshotPlugin(resolved.pluginCacheDir, entry.installPath),
  };
}

async function guard(run: () => Promise<s.NativePluginOutput>): Promise<s.NativePluginOutput> {
  try {
    return await run();
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof ActionFailure
          ? `${err.phase}失败：${err.message}`
          : `执行失败：${sanitize(s.errorText(err))}`,
    };
  }
}

export const listNativePlugins = (options: RunnerOpts = {}) =>
  guard(async () => ({
    ok: true,
    installed: [
      ...new Map((await listRaw(resolvePaths(options))).map((e) => [e.pluginId, e])).values(),
    ].map(({ pluginId, version }) => ({ pluginId, version })),
  }));
export const readPlugin = (pluginId: string, options: RunnerOpts = {}) =>
  guard(() => readSnapshot(resolvePaths(options), pluginId, '读取', `插件未安装：${pluginId}`));
export const installPlugin = (
  input: { marketplace: string; plugin: string },
  options: RunnerOpts = {},
) =>
  guard(async () => {
    const resolved = resolvePaths(options);
    const args = [
      ...['plugin', 'install', input.plugin, '--marketplace', input.marketplace],
      ...['--scope', 'user', '--json'],
    ];
    const res = await runCli(resolved, args);
    const pluginId = parseInstallLine(res.stdout, res.code);
    return readSnapshot(resolved, pluginId, '安装', `安装后未在目录中找到插件：${pluginId}`);
  });
export const runNativePluginAction = (action: s.NativePluginAction, options: RunnerOpts = {}) =>
  action.action === 'list'
    ? listNativePlugins(options)
    : action.action === 'install'
      ? installPlugin({ marketplace: action.marketplace, plugin: action.plugin }, options)
      : readPlugin(action.pluginId, options);

if (isEntryPoint(import.meta.url)) {
  let output: s.NativePluginOutput;
  try {
    const parsed = s.nativePluginActionSchema.safeParse(await readTask('native plugin task'));
    if (!parsed.success) throw new Error('原生插件任务格式无效');
    output = await runNativePluginAction(parsed.data);
  } catch (err) {
    output = { ok: false, error: `任务失败：${sanitize(s.errorText(err))}` };
  }
  process.stdout.write(`${JSON.stringify(output)}\n`);
}
