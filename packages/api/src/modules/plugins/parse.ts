import type { repo as dbRepo } from '@agentport/db';
import * as S from '@agentport/shared';

import { MCP_JSON_INVALID_MESSAGE } from '../../http/errors.js';
import { omitIso } from '../../lib/iso.js';
import * as Z from '../../lib/package-zip.js';

const LSP_MSG = 'LSP server 暂不支持';
const WF_MSG = 'workflows 暂不支持';
const UNSUP_TOP: Record<string, string> = {
  '.lsp.json': LSP_MSG,
  lsp: LSP_MSG,
  workflows: WF_MSG,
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
  lspServers: LSP_MSG,
  workflows: WF_MSG,
  experimental: '实验性组件暂不支持',
  settings: '插件的 settings 暂不支持（可用 agent 接管主会话）',
  skills: 'manifest 自定义 skills 目录暂不支持，请使用默认 skills/',
  commands: 'manifest 自定义 commands 目录暂不支持，请使用默认 commands/',
};

export type PluginRow = NonNullable<Awaited<ReturnType<typeof dbRepo.servers.getPlugin>>>;
type PlgW = Parameters<typeof dbRepo.servers.createPluginWithFiles>[1];

export const toPluginWrite = (i: Omit<S.PluginInput, 'files'>, src?: string, owner?: string): PlgW => ({
  slug: i.slug,
  runtimeName: i.runtimeName ?? i.slug,
  name: i.name,
  description: i.description,
  version: i.version,
  manifest: i.capabilities,
  ...(src !== undefined ? { sourceId: src } : {}),
  ...(owner !== undefined ? { ownerBusinessId: owner } : {}),
});

export const toPluginApi = (row: PluginRow, files: S.PluginFileInput[]): S.Plugin =>
  omitIso(row, ['manifest', 'ownerBusinessId'], {
    capabilities: S.pluginInputSchema.shape.capabilities.parse(row.manifest),
    files,
  });

export function parsePluginFiles(p: { files: S.PluginFileInput[]; slug: string; name?: string; runtimeName?: string }) {
  const { files, slug } = p;
  if (!files.length) Z.invalid('插件目录为空');
  const warnings: string[] = [];
  const byPath = new Map<string, string>();
  for (const { path, content } of files) {
    if (byPath.has(path)) Z.invalid('插件目录存在重复路径', path);
    byPath.set(path, content);
    Z.parseSchemaOrFail(S.pluginFilePathSchema, path, (i) => ({ message: i?.message ?? '插件路径非法', path }));
    const segs = path.split('/');
    if (segs.includes('node_modules')) Z.invalid('插件不能包含 node_modules；运行时依赖暂不支持', path);
    const reason = UNSUP_TOP[segs[0] ?? path];
    if (reason !== undefined) Z.invalid(`插件包含不支持的组件：${reason}`, path);
  }
  const skills = new Set<string>();
  const agents: string[] = [];
  for (const path of byPath.keys()) {
    const segs = path.split('/');
    for (let i = 1; i < segs.length; i += 1) {
      const anc = segs.slice(0, i).join('/');
      if (byPath.has(anc)) Z.invalid(`插件路径「${anc}」是文件，不能同时作为「${path}」的目录`, anc);
    }
    const sk = /^skills\/([^/]+)\/SKILL\.md$/.exec(path)?.[1];
    if (sk !== undefined) skills.add(sk);
    if (/^agents\/.+\.md$/.test(path)) agents.push(path.slice(7, -3));
  }
  const pkg = byPath.get('package.json');
  if (pkg !== undefined) {
    const parsed = Z.parseJsonStrict(pkg, 'package.json 不是合法 JSON', 'package.json');
    if (Z.isRec(parsed))
      for (const f of ['dependencies', 'optionalDependencies'] as const)
        if (Z.isRec(parsed[f]) && Object.keys(parsed[f]).length)
          Z.invalid(`插件 package.json 声明了 ${f}，运行依赖暂不支持`, 'package.json');
  }
  const mfPath = '.claude-plugin/plugin.json';
  const mf = byPath.get(mfPath);
  let manifest: Record<string, unknown> = {};
  if (mf === undefined) warnings.push('插件没有 .claude-plugin/plugin.json，按目录名作为插件名');
  else {
    const parsed = Z.parseJsonStrict(mf, 'plugin.json 不是合法 JSON', mfPath);
    if (!Z.isObj(parsed)) Z.invalid('plugin.json 必须是 JSON 对象', mfPath);
    for (const k of Object.keys(parsed))
      if (UNSUP_KEYS[k] !== undefined) Z.invalid(`插件声明了不支持的字段：${UNSUP_KEYS[k]}`, mfPath);
    manifest = parsed;
  }
  const mName = typeof manifest.name === 'string' ? manifest.name : undefined;
  if (manifest.name !== undefined && mName === undefined) Z.invalid('plugin.json 的 name 必须是字符串', mfPath);
  const runtimeName = p.runtimeName ?? mName ?? slug;
  const slugified = runtimeName
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  if (slugified !== runtimeName) Z.invalid(`插件名 "${runtimeName}" 不能作为 SDK 插件命名空间`);

  const mcpNames = new Set<string>();
  if (manifest.mcpServers !== undefined) {
    if (!Z.isObj(manifest.mcpServers)) Z.invalid('manifest 的 mcpServers 只支持内联对象写法', mfPath);
    for (const k of Object.keys(manifest.mcpServers)) mcpNames.add(k);
  }
  const mcp = byPath.get('.mcp.json');
  if (mcp !== undefined) {
    if (/\$\{user_config\./.test(mcp)) Z.invalid('插件 MCP server 使用了 user_config 占位符，暂不支持', '.mcp.json');
    const parsed = Z.parseJsonStrict(mcp, MCP_JSON_INVALID_MESSAGE, '.mcp.json');
    if (!Z.isRec(parsed)) Z.invalid('.mcp.json 必须是 JSON 对象', '.mcp.json');
    const srvs = parsed.mcpServers ?? parsed;
    if (Z.isRec(srvs)) for (const k of Object.keys(srvs)) mcpNames.add(k);
  }
  const input = Z.parseSchemaOrFail(
    S.pluginInputSchema,
    {
      slug,
      runtimeName,
      name: mName ?? p.name ?? slug,
      description: p.name ?? (typeof manifest.description === 'string' ? manifest.description : ''),
      version: typeof manifest.version === 'string' ? manifest.version : '',
      capabilities: {
        skills: [...skills],
        agents,
        hasHooks: byPath.has('hooks/hooks.json') || manifest.hooks !== undefined,
        mcpServers: [...mcpNames],
      },
      files,
    },
    (i) => ({ message: `插件内容不合法：${i?.message ?? '字段校验失败'}`, path: i?.path.join('.') }),
  );
  return { input, warnings };
}
