import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import {
  errorText,
  type NativeInstalledPlugin,
  type NativePluginAction,
  type NativePluginOutput,
  nativeInstalledPluginSchema,
  nativePluginActionSchema,
  PLUGIN_CACHE_CONTAINER_DIR,
} from '@agentport/shared';
import * as Bun from 'bun';
import { isEntryPoint } from './ndjson-stream.js';
import { ActionFailure, fail, sanitize, snapshotPlugin } from './plugin-snapshot.js';
import { readTask } from './stdin-task.js';

const TMP_DIR = (Bun.env.TMPDIR || '/tmp').replace(/\/+$/, '');
const CLI_MAX_BUFFER = 8 * 1024 * 1024;
const require = createRequire(import.meta.url);

/**
 * SDK 自己按 platform/arch 从可选依赖里找原生 CLI，并按 libc 选变体：沙盒镜像是
 * Alpine，必须优先 musl；glibc 二进制在 musl 上会因为缺动态加载器直接启动失败。
 */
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

interface RunnerOpts {
  cliPath?: string;
  cacheRoot?: string;
}

interface ListedPlugin extends NativeInstalledPlugin {
  installPath: string;
}

const resolvePaths = (options: RunnerOpts) => {
  const cacheRoot = options.cacheRoot ?? PLUGIN_CACHE_CONTAINER_DIR;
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
      return fail('执行 CLI', errorText(error));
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

async function listRaw(resolved: ReturnType<typeof resolvePaths>): Promise<ListedPlugin[]> {
  const result = await runCli(resolved, ['plugin', 'list', '--json']);
  if (result.code !== 0) {
    const tail = result.stderr.trim().split('\n').at(-1)?.slice(0, 300) ?? '';
    fail('列表', `CLI 退出码 ${result.code}：${tail || '没有更多信息'}`);
  }
  const raw = parseJson(result.stdout.trim(), '列表', 'CLI 返回的插件目录不是合法 JSON');
  if (!Array.isArray(raw)) return fail('列表', 'CLI 插件目录格式无效');
  return raw.flatMap((entry: unknown) => {
    if (typeof entry !== 'object' || entry === null) return fail('列表', '插件条目格式无效');
    const { id, version, installPath } = entry as Record<string, unknown>;
    if (typeof id === 'string' && id.endsWith('@builtin') && installPath === undefined) return [];
    if (typeof id !== 'string' || typeof installPath !== 'string')
      return fail('列表', '插件条目缺少 id 或 installPath');
    const parsed = nativeInstalledPluginSchema.safeParse({
      pluginId: id,
      version: typeof version === 'string' ? version : '',
    });
    if (!parsed.success) return fail('列表', `插件标识无效：${id}`);
    return [{ ...parsed.data, installPath }];
  });
}

function parseInstallLine(stdout: string, code: number): string {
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
    const reason = typeof failureCode === 'string' ? `（${failureCode}）` : '';
    const cmd = shownCommand === undefined ? '' : '；市场要求执行的命令需要人工确认，未自动执行';
    return fail('安装', `${detail}${reason}${cmd}`);
  }
  return typeof pluginId === 'string' ? pluginId : fail('安装', 'CLI 安装结果缺少 pluginId');
}

async function readSnapshot(
  resolved: ReturnType<typeof resolvePaths>,
  pluginId: string,
  phase: string,
  missingMsg: string,
): Promise<NativePluginOutput> {
  const entry = (await listRaw(resolved)).find((c) => c.pluginId === pluginId);
  if (entry === undefined) return fail(phase, missingMsg);
  return {
    ok: true,
    plugin: { pluginId: entry.pluginId, version: entry.version },
    files: await snapshotPlugin(resolved.pluginCacheDir, entry.installPath),
  };
}

async function guard(run: () => Promise<NativePluginOutput>): Promise<NativePluginOutput> {
  try {
    return await run();
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof ActionFailure
          ? `${err.phase}失败：${err.message}`
          : `执行失败：${sanitize(errorText(err))}`,
    };
  }
}

export const listNativePlugins = (options: RunnerOpts = {}): Promise<NativePluginOutput> =>
  guard(async () => ({
    ok: true,
    installed: [
      ...new Map((await listRaw(resolvePaths(options))).map((e) => [e.pluginId, e])).values(),
    ].map(({ pluginId, version }) => ({ pluginId, version })),
  }));

export const readPlugin = (
  pluginId: string,
  options: RunnerOpts = {},
): Promise<NativePluginOutput> =>
  guard(() => readSnapshot(resolvePaths(options), pluginId, '读取', `插件未安装：${pluginId}`));

export const installPlugin = (
  input: { marketplace: string; plugin: string },
  options: RunnerOpts = {},
): Promise<NativePluginOutput> =>
  guard(async () => {
    const resolved = resolvePaths(options);
    const res = await runCli(resolved, [
      'plugin',
      'install',
      input.plugin,
      '--marketplace',
      input.marketplace,
      '--scope',
      'user',
      '--json',
    ]);
    const pluginId = parseInstallLine(res.stdout, res.code);
    return readSnapshot(resolved, pluginId, '安装', `安装后未在目录中找到插件：${pluginId}`);
  });

export const runNativePluginAction = (
  action: NativePluginAction,
  options: RunnerOpts = {},
): Promise<NativePluginOutput> =>
  action.action === 'list'
    ? listNativePlugins(options)
    : action.action === 'install'
      ? installPlugin({ marketplace: action.marketplace, plugin: action.plugin }, options)
      : readPlugin(action.pluginId, options);

if (isEntryPoint(import.meta.url)) {
  let output: NativePluginOutput;
  try {
    const parsed = nativePluginActionSchema.safeParse(await readTask('native plugin task'));
    if (!parsed.success) throw new Error('原生插件任务格式无效');
    output = await runNativePluginAction(parsed.data);
  } catch (err) {
    output = { ok: false, error: `任务失败：${sanitize(errorText(err))}` };
  }
  process.stdout.write(`${JSON.stringify(output)}\n`);
}
