import { lstat, mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, sep } from 'node:path';

import * as S from '@agentport/shared';
import * as Bun from 'bun';

import { isEntry, readTask, writeJson } from './ndjson.js';

const TMP_DIR = (Bun.env.TMPDIR || '/tmp').replace(/\/+$/, '');
const MAX_PLUGIN_OUTPUT_BYTES = S.SUPERVISOR_INPUT_MAX_BYTES - 1;
const sanitize = (msg: string) => msg.replace(/\s+/g, ' ').trim().slice(0, 500);
class ActionFailure extends Error {}
const fail = (phase: string, msg: string): never => {
  throw new ActionFailure(`${phase}失败：${sanitize(msg)}`);
};
const parseJson = (text: string, phase: string, msg: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return fail(phase, msg);
  }
};

export function resolveNativeCli(): string {
  const fromSdk = createRequire(createRequire(import.meta.url).resolve('@anthropic-ai/claude-agent-sdk'));
  const base = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`;
  const rep = process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined;
  const musl = process.platform === 'linux' && rep?.header?.glibcVersionRuntime === undefined;
  const names = process.platform !== 'linux' ? [base] : musl ? [`${base}-musl`, base] : [base, `${base}-musl`];
  const exe = process.platform === 'win32' ? '.exe' : '';
  for (const name of names) {
    try {
      return fromSdk.resolve(`${name}/claude${exe}`);
    } catch {}
  }
  return fail('启动', `沙盒缺少 ${process.platform}-${process.arch} 的官方 CLI 依赖`);
}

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
    const proc = (() => {
      try {
        return Bun.spawn([p.cliPath, ...args], {
          cwd,
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
          maxBuffer: 8 * 1024 * 1024,
        });
      } catch (err) {
        return fail('执行 CLI', S.errorText(err));
      }
    })();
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
    fail('列表', `CLI 退出码 ${res.code}：${res.stderr.trim().split('\n').at(-1)?.slice(0, 300) || '没有更多信息'}`);
  const raw = parseJson(res.stdout.trim(), '列表', 'CLI 返回的插件目录不是合法 JSON');
  if (!Array.isArray(raw)) return fail('列表', 'CLI 插件目录格式无效');
  return raw.flatMap((entry: unknown) => {
    if (typeof entry !== 'object' || entry === null) return fail('列表', '插件条目格式无效');
    const { id, version, installPath } = entry as Record<string, unknown>;
    if (typeof id === 'string' && id.endsWith('@builtin') && installPath === undefined) return [];
    if (typeof id !== 'string' || typeof installPath !== 'string')
      return fail('列表', '插件条目缺少 id 或 installPath');
    const ver = typeof version === 'string' ? version : '';
    const parsed = S.nativeInstalledPluginSchema.safeParse({ pluginId: id, version: ver });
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
  let serializedBytes = 0;
  const walk = async (dir: string, prefix: string): Promise<void> => {
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === '.orphaned_at') continue;
      const [abs, rel] = [join(dir, entry.name), prefix ? `${prefix}/${entry.name}` : entry.name];
      const info = await lstat(abs);
      if (info.isSymbolicLink()) rf(`插件包含符号链接：${rel}`);
      if (entry.name === 'node_modules') rf(`插件包含 node_modules，文本快照不支持：${rel}`);
      if (info.isDirectory()) {
        await walk(abs, rel);
        continue;
      }
      if (!info.isFile()) rf(`插件包含非普通文件：${rel}`);
      if (files.length >= S.AGENT_PACKAGE_MAX_ENTRIES) rf(`插件文件数超过 ${S.AGENT_PACKAGE_MAX_ENTRIES} 个`);
      const buf = await Bun.file(abs).bytes();
      if ((totalBytes += buf.byteLength) > S.AGENT_PACKAGE_MAX_UNCOMPRESSED_BYTES)
        rf(`插件文件总大小超过 ${S.AGENT_PACKAGE_MAX_UNCOMPRESSED_BYTES} 字节`);
      let content = '';
      try {
        content = dec.decode(buf);
      } catch {
        rf(`插件文件不是有效 UTF-8 文本：${rel}`);
      }
      if (content.includes('\0')) rf(`插件文件是二进制：${rel}`);
      if (content.length > S.PLUGIN_FILE_MAX_CODE_UNITS)
        rf(`插件文件超过 ${S.PLUGIN_FILE_MAX_CODE_UNITS} 字符：${rel}`);
      const parsed = S.pluginFileInputSchema.safeParse({ path: rel, content, executable: (info.mode & 0o111) !== 0 });
      if (!parsed.success) return rf(`插件路径或内容不合法：${rel}`);
      serializedBytes += Buffer.byteLength(JSON.stringify(parsed.data), 'utf8');
      if (serializedBytes >= MAX_PLUGIN_OUTPUT_BYTES) {
        rf(`插件序列化大小超过 ${S.SUPERVISOR_INPUT_MAX_BYTES} 字节上限`);
      }
      files.push(parsed.data);
    }
  };
  await walk(target, '');
  return files;
}

export function enforcePluginOutputCap(
  output: S.NativePluginOutput,
  phase = '输出',
  maxBytes = MAX_PLUGIN_OUTPUT_BYTES,
): S.NativePluginOutput {
  if (!output.ok) return output;
  const bytes = Buffer.byteLength(JSON.stringify(output), 'utf8');
  if (bytes <= maxBytes) return output;
  return {
    ok: false,
    error: `${phase}失败：${sanitize(`序列化输出（${bytes} 字节）超过 ${S.SUPERVISOR_INPUT_MAX_BYTES} 字节上限`)}`,
  };
}

export async function runNativePluginAction(action: S.NativePluginAction): Promise<S.NativePluginOutput> {
  try {
    const root = S.PLUGIN_CACHE_CONTAINER_DIR;
    const p: Paths = {
      cliPath: resolveNativeCli(),
      configDir: join(root, 'config'),
      pluginCacheDir: join(root, 'plugins'),
    };
    if (action.action === 'list') {
      const uniq = new Map((await listRaw(p)).map((e) => [e.pluginId, { pluginId: e.pluginId, version: e.version }]));
      return enforcePluginOutputCap({ ok: true, installed: [...uniq.values()] }, '列表');
    }
    const phase = action.action === 'install' ? '安装' : '读取';
    let pluginId: string;
    if (action.action === 'install') {
      const { plugin, marketplace } = action;
      const args = ['plugin', 'install', plugin, '--marketplace', marketplace, '--scope', 'user', '--json'];
      const res = await runCli(p, args);
      const line = res.stdout.split('\n').findLast((v) => v.trim());
      const raw = line === undefined ? null : parseJson(line, '安装', 'CLI 安装结果不是合法 JSON');
      if (typeof raw !== 'object' || raw === null) return fail('安装', 'CLI 安装结果格式无效');
      const { outcome, pluginId: pid, message, failureCode, shownCommand } = raw as Record<string, unknown>;
      if (outcome !== 'ok' || res.code !== 0) {
        const detail = typeof message === 'string' && message ? message : 'CLI 未说明原因';
        const reason = typeof failureCode === 'string' ? `（${failureCode}）` : '';
        const cmd = shownCommand === undefined ? '' : '；市场要求执行的命令需要人工确认，未自动执行';
        return fail('安装', `${detail}${reason}${cmd}`);
      }
      if (typeof pid !== 'string') return fail('安装', 'CLI 安装结果缺少 pluginId');
      pluginId = pid;
    } else pluginId = action.pluginId;
    const entry = (await listRaw(p)).find((e) => e.pluginId === pluginId);
    if (!entry)
      return fail(phase, phase === '安装' ? `安装后未在目录中找到插件：${pluginId}` : `插件未安装：${pluginId}`);
    const files = await snapshotPlugin(p.pluginCacheDir, entry.installPath);
    return enforcePluginOutputCap(
      { ok: true, plugin: { pluginId: entry.pluginId, version: entry.version }, files },
      phase,
    );
  } catch (err) {
    const error = err instanceof ActionFailure ? err.message : `执行失败：${sanitize(S.errorText(err))}`;
    return { ok: false, error };
  }
}

if (isEntry(import.meta.url)) {
  try {
    const act = await readTask('native plugin task', S.nativePluginActionSchema, '原生插件任务格式无效');
    writeJson(await runNativePluginAction(act));
  } catch (err) {
    writeJson({ ok: false, error: `任务失败：${sanitize(S.errorText(err))}` });
  }
}
