import { fail } from '@agentport/core';
import type { repo as dbRepo } from '@agentport/db';
import * as S from '@agentport/shared';
import { MCP_JSON_INVALID_MESSAGE } from '../../http/errors.js';
import { omitIso } from '../../lib/iso.js';

const UNSUP_TOP: Record<string, string> = {
  '.lsp.json': 'LSP server 暂不支持',
  lsp: 'LSP server 暂不支持',
  workflows: 'workflows 暂不支持',
  monitors: 'monitors 暂不支持',
  bin: 'bin/ 可执行目录暂不支持',
  themes: '主题暂不支持',
  'settings.json': '插件根 settings.json（可用 agent 接管主会话）暂不支持',
  '.claude': '插件内的 .claude/ 配置暂不支持',
};
const UNSUP_KEYS: Record<string, string> = {
  userConfig: '需要交互式配置的插件暂不支持',
  channels: 'channel 插件暂不支持',
  dependencies: '插件依赖暂不支持',
  lspServers: 'LSP server 暂不支持',
  workflows: 'workflows 暂不支持',
  experimental: '实验性组件暂不支持',
  settings: '插件的 settings 暂不支持（可用 agent 接管主会话）',
  skills: 'manifest 自定义 skills 目录暂不支持，请使用默认 skills/',
  commands: 'manifest 自定义 commands 目录暂不支持，请使用默认 commands/',
};
export type PluginRow = NonNullable<Awaited<ReturnType<typeof dbRepo.servers.getPlugin>>>;
type PlgW = Parameters<typeof dbRepo.servers.createPluginWithFiles>[1];
type PlgIn = Omit<S.PluginInput, 'files'>;
export const toPluginWrite = (i: PlgIn, src?: string, owner?: string): PlgW => {
  const { slug, name, description, version, capabilities: manifest } = i;
  const b = { slug, runtimeName: i.runtimeName ?? slug, name, description, version, manifest };
  const s = src !== undefined ? { sourceId: src } : {};
  const o = owner !== undefined ? { ownerBusinessId: owner } : {};
  return { ...b, ...s, ...o };
};
export const toPluginApi = (row: PluginRow, files: S.PluginFileInput[]): S.Plugin => {
  const capabilities = S.pluginInputSchema.shape.capabilities.parse(row.manifest);
  return omitIso(row, ['manifest', 'ownerBusinessId'], { capabilities, files });
};
const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const isObj = (v: unknown): v is Record<string, unknown> => isRec(v) && !Array.isArray(v);
const bad: (m: string, path?: string) => never = (m, path) =>
  fail('INVALID_INPUT', m, path === undefined ? undefined : { path });
function parseJson(raw: string, m: string, path: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    bad(m, path);
  }
}

type ParseIn = { files: S.PluginFileInput[]; slug: string; name?: string; runtimeName?: string };
export function parsePluginFiles(p: ParseIn) {
  const { files, slug } = p;
  if (files.length === 0) bad('插件目录为空');
  const warnings: string[] = [];
  const seen = new Set<string>();
  for (const { path } of files) {
    if (seen.has(path)) bad('插件目录存在重复路径', path);
    seen.add(path);
    const chk = S.pluginFilePathSchema.safeParse(path);
    if (!chk.success) bad(chk.error.issues[0]?.message ?? '插件路径非法', path);
    const segs = path.split('/');
    if (segs.includes('node_modules')) bad('插件不能包含 node_modules；运行时依赖暂不支持', path);
    const reason = UNSUP_TOP[segs[0] ?? path];
    if (reason !== undefined) bad(`插件包含不支持的组件：${reason}`, path);
  }
  for (const { path } of files) {
    const segs = path.split('/');
    for (let i = 1; i < segs.length; i += 1) {
      const anc = segs.slice(0, i).join('/');
      if (seen.has(anc)) bad(`插件路径「${anc}」是文件，不能同时作为「${path}」的目录`, anc);
    }
  }
  const pkg = files.find((f) => f.path === 'package.json');
  if (pkg) {
    const parsed = parseJson(pkg.content, 'package.json 不是合法 JSON', pkg.path);
    if (isRec(parsed))
      for (const f of ['dependencies', 'optionalDependencies'] as const) {
        const val = parsed[f];
        if (isRec(val) && Object.keys(val).length > 0)
          bad(`插件 package.json 声明了 ${f}，运行依赖暂不支持`, pkg.path);
      }
  }
  const mfPath = '.claude-plugin/plugin.json';
  const mf = files.find((f) => f.path === mfPath);
  let manifest: Record<string, unknown> = {};
  if (!mf) warnings.push('插件没有 .claude-plugin/plugin.json，按目录名作为插件名');
  else {
    const parsed = parseJson(mf.content, 'plugin.json 不是合法 JSON', mfPath);
    if (!isObj(parsed)) bad('plugin.json 必须是 JSON 对象', mfPath);
    for (const k of Object.keys(parsed))
      if (UNSUP_KEYS[k] !== undefined) bad(`插件声明了不支持的字段：${UNSUP_KEYS[k]}`, mfPath);
    manifest = parsed;
  }
  const mName = typeof manifest.name === 'string' ? manifest.name : undefined;
  if (manifest.name !== undefined && mName === undefined)
    bad('plugin.json 的 name 必须是字符串', mfPath);
  const runtimeName = p.runtimeName ?? mName ?? slug;
  const slugified = runtimeName
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  if (slugified !== runtimeName) bad(`插件名 "${runtimeName}" 不能作为 SDK 插件命名空间`);
  const mcpNames = new Set<string>();
  if (manifest.mcpServers !== undefined) {
    if (!isObj(manifest.mcpServers)) bad('manifest 的 mcpServers 只支持内联对象写法', mfPath);
    for (const k of Object.keys(manifest.mcpServers)) mcpNames.add(k);
  }
  const mcpFile = files.find((f) => f.path === '.mcp.json');
  if (mcpFile) {
    if (/\$\{user_config\./.test(mcpFile.content))
      bad('插件 MCP server 使用了 user_config 占位符，暂不支持', mcpFile.path);
    const parsed = parseJson(mcpFile.content, MCP_JSON_INVALID_MESSAGE, mcpFile.path);
    if (!isRec(parsed)) bad('.mcp.json 必须是 JSON 对象', mcpFile.path);
    const srvs = parsed.mcpServers ?? parsed;
    if (isRec(srvs)) for (const k of Object.keys(srvs)) mcpNames.add(k);
  }
  const skills = new Set<string>();
  const agents: string[] = [];
  for (const { path } of files) {
    const sk = /^skills\/([^/]+)\/SKILL\.md$/.exec(path)?.[1];
    if (sk !== undefined) skills.add(sk);
    if (/^agents\/.+\.md$/.test(path)) agents.push(path.slice(7, -3));
  }
  const hasHooks = files.some((f) => f.path === 'hooks/hooks.json') || manifest.hooks !== undefined;
  const capabilities = { skills: [...skills], agents, hasHooks, mcpServers: [...mcpNames] };
  const description =
    p.name ?? (typeof manifest.description === 'string' ? manifest.description : '');
  const version = typeof manifest.version === 'string' ? manifest.version : '';
  const name = mName ?? p.name ?? slug;
  const res = S.pluginInputSchema.safeParse({
    slug,
    runtimeName,
    name,
    description,
    version,
    capabilities,
    files,
  });
  if (!res.success) {
    const iss = res.error.issues[0];
    bad(`插件内容不合法：${iss?.message ?? '字段校验失败'}`, iss?.path.join('.'));
  }
  return { input: res.data, warnings };
}
