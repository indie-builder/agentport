import { lstat, readdir, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import {
  AGENT_PACKAGE_MAX_ENTRIES,
  AGENT_PACKAGE_MAX_UNCOMPRESSED_BYTES,
  PLUGIN_FILE_MAX_CODE_UNITS,
  type PluginFileInput,
  pluginFileInputSchema,
} from '@agentport/shared';
import * as Bun from 'bun';

export class ActionFailure extends Error {
  constructor(
    readonly phase: string,
    message: string,
  ) {
    super(sanitize(message));
  }
}

export const sanitize = (message: string): string =>
  message.replace(/\s+/g, ' ').trim().slice(0, 500);
export const fail = (phase: string, message: string): never => {
  throw new ActionFailure(phase, message);
};

async function realDir(path: string, missingMsg: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return fail('读取', missingMsg);
  }
}

function decodeText(buffer: Uint8Array, path: string): string {
  try {
    const content = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    if (content.includes('\0')) return fail('读取', `插件文件是二进制：${path}`);
    return content;
  } catch (err) {
    if (err instanceof ActionFailure) throw err;
    return fail('读取', `插件文件不是有效 UTF-8 文本：${path}`);
  }
}

export async function snapshotPlugin(
  pluginCacheDir: string,
  installPath: string,
): Promise<PluginFileInput[]> {
  const root = await realDir(pluginCacheDir, '插件缓存目录不存在');
  const target = await realDir(installPath, '插件目录不存在或无法访问');
  if (target === root || !target.startsWith(`${root}${sep}`))
    return fail('读取', '插件目录不在平台缓存内');
  if (!(await lstat(target)).isDirectory()) return fail('读取', '插件 installPath 不是目录');

  const files: PluginFileInput[] = [];
  let totalBytes = 0;

  async function walk(dir: string, prefix: string): Promise<void> {
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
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
      if (files.length >= AGENT_PACKAGE_MAX_ENTRIES)
        return fail('读取', `插件文件数超过 ${AGENT_PACKAGE_MAX_ENTRIES} 个`);
      const buffer = await Bun.file(abs).bytes();
      totalBytes += buffer.byteLength;
      if (totalBytes > AGENT_PACKAGE_MAX_UNCOMPRESSED_BYTES) {
        return fail('读取', `插件文件总大小超过 ${AGENT_PACKAGE_MAX_UNCOMPRESSED_BYTES} 字节`);
      }
      const content = decodeText(buffer, rel);
      if (content.length > PLUGIN_FILE_MAX_CODE_UNITS)
        return fail('读取', `插件文件超过 ${PLUGIN_FILE_MAX_CODE_UNITS} 字符：${rel}`);
      const parsed = pluginFileInputSchema.safeParse({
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
