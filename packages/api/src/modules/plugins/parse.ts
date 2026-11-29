import { fail } from '@agentport/core';
import type { PluginFileInput } from '@agentport/shared';
import { pluginFilePathSchema, pluginInputSchema } from '@agentport/shared';
import type { z } from 'zod';
import { MCP_JSON_INVALID_MESSAGE } from '../../http/errors.js';

const UNSUPPORTED_TOP_LEVEL: Record<string, string> = {
  '.lsp.json': 'LSP server 暂不支持',
  lsp: 'LSP server 暂不支持',
  workflows: 'workflows 暂不支持',
  monitors: 'monitors 暂不支持',
  bin: 'bin/ 可执行目录暂不支持',
  themes: '主题暂不支持',
  'settings.json': '插件根 settings.json（可用 agent 接管主会话）暂不支持',
  '.claude': '插件内的 .claude/ 配置暂不支持',
};

const UNSUPPORTED_MANIFEST_KEYS: Record<string, string> = {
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

const RUNTIME_DEPENDENCY_FIELDS = ['dependencies', 'optionalDependencies'] as const;
const UNSUPPORTED_MCP_PLACEHOLDERS = /\$\{user_config\./;

export interface ParsedPlugin {
  input: z.infer<typeof pluginInputSchema>;
  warnings: string[];
}

interface ManifestShape {
  name?: unknown;
  version?: unknown;
  description?: unknown;
  hooks?: unknown;
  mcpServers?: unknown;
}

function parseJsonObject(
  file: PluginFileInput,
  invalidJsonMessage: string,
  nonObjectMessage?: string,
): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(file.content);
  } catch {
    return fail('INVALID_INPUT', invalidJsonMessage, { path: file.path });
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    if (nonObjectMessage !== undefined) {
      return fail('INVALID_INPUT', nonObjectMessage, { path: file.path });
    }
    return null;
  }
  return parsed as Record<string, unknown>;
}

function rejectUnsupported(path: string): void {
  if (path.split('/').includes('node_modules')) {
    fail('INVALID_INPUT', '插件不能包含 node_modules；运行时依赖暂不支持', { path });
  }
  const reason = UNSUPPORTED_TOP_LEVEL[path.split('/')[0] ?? path];
  if (reason !== undefined) fail('INVALID_INPUT', `插件包含不支持的组件：${reason}`, { path });
}

function assertNoRuntimeDependencies(files: PluginFileInput[]): void {
  const pkg = files.find((file) => file.path === 'package.json');
  if (pkg === undefined) return;
  const parsed = parseJsonObject(pkg, 'package.json 不是合法 JSON');
  if (parsed === null) return;
  for (const field of RUNTIME_DEPENDENCY_FIELDS) {
    const value = parsed[field];
    if (typeof value === 'object' && value !== null && Object.keys(value).length > 0) {
      fail('INVALID_INPUT', `插件 package.json 声明了 ${field}，运行依赖暂不支持`, {
        path: pkg.path,
      });
    }
  }
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

function parseManifest(files: PluginFileInput[], warnings: string[]): ManifestShape {
  const manifest = files.find((file) => file.path === '.claude-plugin/plugin.json');
  if (manifest === undefined) {
    warnings.push('插件没有 .claude-plugin/plugin.json，按目录名作为插件名');
    return {};
  }
  const parsed = parseJsonObject(
    manifest,
    'plugin.json 不是合法 JSON',
    'plugin.json 必须是 JSON 对象',
  );
  if (parsed === null) return {};
  for (const key of Object.keys(parsed)) {
    const reason = UNSUPPORTED_MANIFEST_KEYS[key];
    if (reason !== undefined) {
      fail('INVALID_INPUT', `插件声明了不支持的字段：${reason}`, { path: manifest.path });
    }
  }
  return parsed as ManifestShape;
}

function detectMcpServers(files: PluginFileInput[], manifest: ManifestShape): string[] {
  const declared = manifest.mcpServers;
  if (
    declared !== undefined &&
    (typeof declared !== 'object' || declared === null || Array.isArray(declared))
  ) {
    return fail('INVALID_INPUT', 'manifest 的 mcpServers 只支持内联对象写法', {
      path: '.claude-plugin/plugin.json',
    });
  }
  const names = new Set(declared ? Object.keys(declared) : []);
  const mcpFile = files.find((file) => file.path === '.mcp.json');
  if (mcpFile === undefined) return [...names];
  if (UNSUPPORTED_MCP_PLACEHOLDERS.test(mcpFile.content)) {
    fail('INVALID_INPUT', '插件 MCP server 使用了 user_config 占位符，暂不支持', {
      path: mcpFile.path,
    });
  }
  const parsed = parseJsonObject(mcpFile, MCP_JSON_INVALID_MESSAGE, '.mcp.json 必须是 JSON 对象');
  const servers = (parsed as { mcpServers?: unknown } | null)?.mcpServers ?? parsed;
  if (typeof servers === 'object' && servers !== null) {
    for (const name of Object.keys(servers)) names.add(name);
  }
  return [...names];
}

export function parsePluginFiles(params: {
  files: PluginFileInput[];
  slug: string;
  name?: string;
  runtimeName?: string;
}): ParsedPlugin {
  if (params.files.length === 0) fail('INVALID_INPUT', '插件目录为空');
  const warnings: string[] = [];
  const seen = new Set<string>();
  for (const file of params.files) {
    if (seen.has(file.path)) fail('INVALID_INPUT', '插件目录存在重复路径', { path: file.path });
    seen.add(file.path);
    const result = pluginFilePathSchema.safeParse(file.path);
    if (!result.success) {
      fail('INVALID_INPUT', result.error.issues[0]?.message ?? '插件路径非法', { path: file.path });
    }
    rejectUnsupported(file.path);
  }
  for (const file of params.files) {
    const segments = file.path.split('/');
    for (let index = 1; index < segments.length; index += 1) {
      const ancestor = segments.slice(0, index).join('/');
      if (seen.has(ancestor)) {
        fail('INVALID_INPUT', `插件路径「${ancestor}」是文件，不能同时作为「${file.path}」的目录`, {
          path: ancestor,
        });
      }
    }
  }
  assertNoRuntimeDependencies(params.files);
  const manifest = parseManifest(params.files, warnings);
  const manifestName = typeof manifest.name === 'string' ? manifest.name : undefined;
  if (manifest.name !== undefined && manifestName === undefined) {
    fail('INVALID_INPUT', 'plugin.json 的 name 必须是字符串', {
      path: '.claude-plugin/plugin.json',
    });
  }
  const runtimeName = params.runtimeName ?? manifestName ?? params.slug;
  if (slugify(runtimeName) !== runtimeName) {
    fail('INVALID_INPUT', `插件名 "${runtimeName}" 不能作为 SDK 插件命名空间`);
  }
  const skills = new Set<string>();
  for (const file of params.files) {
    const match = /^skills\/([^/]+)\/SKILL\.md$/.exec(file.path);
    if (match?.[1] !== undefined) skills.add(match[1]);
  }
  const input = pluginInputSchema.safeParse({
    slug: params.slug,
    runtimeName,
    name: manifestName ?? params.name ?? params.slug,
    description:
      params.name ?? (typeof manifest.description === 'string' ? manifest.description : ''),
    version: typeof manifest.version === 'string' ? manifest.version : '',
    capabilities: {
      skills: [...skills],
      agents: params.files
        .filter((file) => /^agents\/.+\.md$/.test(file.path))
        .map((file) => file.path.slice('agents/'.length, -'.md'.length)),
      hasHooks:
        params.files.some((file) => file.path === 'hooks/hooks.json') ||
        manifest.hooks !== undefined,
      mcpServers: detectMcpServers(params.files, manifest),
    },
    files: params.files,
  });
  if (!input.success) {
    const issue = input.error.issues[0];
    const path = issue?.path.join('.');
    fail('INVALID_INPUT', `插件内容不合法：${issue?.message ?? '字段校验失败'}`, {
      ...(path === undefined ? {} : { path }),
    });
  }
  return { input: input.data, warnings };
}
