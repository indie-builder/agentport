import { fail } from '@agentport/core';
import { type Database, repo as pluginRepo, type plugins } from '@agentport/db';
import {
  idParams,
  NATIVE_PLUGIN_WAIT_TIMEOUT_MS,
  NATIVE_PLUGINS_QUEUE,
  type NativePluginAction,
  type NativePluginOutput,
  nativePluginOutputSchema,
  type Plugin,
  type PluginFileInput,
  type PluginInput,
  pluginFilePathSchema,
  pluginInputSchema,
} from '@agentport/shared';
import type { Hono } from 'hono';
import type { z } from 'zod';
import { auditOk, requireUser } from '../../http/access.js';
import { requestBodyLimit } from '../../http/body-limit.js';
import { type HttpEnv, requestContext } from '../../http/context.js';
import { isPgCode, MCP_JSON_INVALID_MESSAGE } from '../../http/errors.js';
import { access } from '../../http/middleware.js';
import { PLUGIN_ZIP_MAX_BYTES, pluginImportQuerySchema } from '../../http/native-schemas.js';
import {
  loadAuthorizedResource,
  readZipUpload,
  zipDownloadResponse,
} from '../../http/route-helpers.js';
import { encodeZipArchive, readZipArchive } from '../../lib/package-zip.js';
import { type QueueJobLogger, runQueueJobAndWait } from '../../queue/job-wait.js';

const strictUtf8 = new TextDecoder('utf-8', { fatal: true });
const repo = pluginRepo.plugins;
export type PluginRow = typeof plugins.$inferSelect;

export const toPluginWrite = (
  input: Omit<PluginInput, 'files'>,
  sourceId?: string,
  ownerBusinessId?: string,
) => ({
  slug: input.slug,
  runtimeName: input.runtimeName ?? input.slug,
  name: input.name,
  description: input.description,
  version: input.version,
  manifest: input.capabilities,
  ...(sourceId === undefined ? {} : { sourceId }),
  ...(ownerBusinessId === undefined ? {} : { ownerBusinessId }),
});

export const toApi = (row: PluginRow, files: PluginFileInput[]): Plugin => ({
  id: row.id,
  slug: row.slug,
  runtimeName: row.runtimeName,
  name: row.name,
  description: row.description,
  version: row.version,
  capabilities: pluginInputSchema.shape.capabilities.parse(row.manifest),
  files,
  sourceId: row.sourceId,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

export async function pluginFiles(db: Database, pluginId: string): Promise<PluginFileInput[]> {
  return (await repo.listPluginFiles(db, pluginId)).map(({ path, content, executable }) => ({
    path,
    content,
    executable,
  }));
}

export async function runNativePluginAction(
  redisUrl: string,
  logger: QueueJobLogger,
  action: NativePluginAction,
  timeoutMs: number = NATIVE_PLUGIN_WAIT_TIMEOUT_MS,
): Promise<NativePluginOutput> {
  const result = await runQueueJobAndWait({
    redisUrl,
    queueName: NATIVE_PLUGINS_QUEUE,
    jobName: action.action,
    payload: action,
    timeoutMs,
    logger: { warn: (obj: object) => logger.warn(obj, 'native plugin queue error') },
  });
  if (result.status === 'timeout') {
    logger.warn({ action: action.action, timeoutMs }, 'native plugin action timed out');
    return fail(
      'SERVICE_UNAVAILABLE',
      `插件安装等待超时（${Math.round(timeoutMs / 1000)} 秒），请确认 worker 与 Docker 正常`,
    );
  }
  if (result.status === 'failed' || result.status === 'error') {
    logger.warn(
      {
        err: result.status === 'failed' ? new Error(result.message) : result.error,
        action: action.action,
      },
      'native plugin queue failed',
    );
    return fail('SERVICE_UNAVAILABLE', '插件安装队列不可用，请确认 worker 正在运行后重试');
  }
  const parsed = nativePluginOutputSchema.safeParse(result.value);
  if (!parsed.success) {
    logger.warn(
      { action: action.action, issues: parsed.error.issues },
      'native plugin worker returned invalid output',
    );
    return fail('UPSTREAM_FAILED', '插件安装器返回了无法识别的结果，请稍后重试');
  }
  return parsed.data;
}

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
    return nonObjectMessage !== undefined
      ? fail('INVALID_INPUT', nonObjectMessage, { path: file.path })
      : null;
  }
  return parsed as Record<string, unknown>;
}

const slugify = (v: string) =>
  v
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);

export function parsePluginFiles(params: {
  files: PluginFileInput[];
  slug: string;
  name?: string;
  runtimeName?: string;
}): { input: z.infer<typeof pluginInputSchema>; warnings: string[] } {
  if (params.files.length === 0) fail('INVALID_INPUT', '插件目录为空');
  const warnings: string[] = [];
  const seen = new Set<string>();
  for (const file of params.files) {
    if (seen.has(file.path)) fail('INVALID_INPUT', '插件目录存在重复路径', { path: file.path });
    seen.add(file.path);
    const result = pluginFilePathSchema.safeParse(file.path);
    if (!result.success)
      fail('INVALID_INPUT', result.error.issues[0]?.message ?? '插件路径非法', { path: file.path });
    if (file.path.split('/').includes('node_modules'))
      fail('INVALID_INPUT', '插件不能包含 node_modules；运行时依赖暂不支持', { path: file.path });
    const reason = UNSUPPORTED_TOP_LEVEL[file.path.split('/')[0] ?? file.path];
    if (reason !== undefined)
      fail('INVALID_INPUT', `插件包含不支持的组件：${reason}`, { path: file.path });
  }
  for (const file of params.files) {
    const segments = file.path.split('/');
    for (let i = 1; i < segments.length; i += 1) {
      const ancestor = segments.slice(0, i).join('/');
      if (seen.has(ancestor))
        fail('INVALID_INPUT', `插件路径「${ancestor}」是文件，不能同时作为「${file.path}」的目录`, {
          path: ancestor,
        });
    }
  }
  const pkg = params.files.find((f) => f.path === 'package.json');
  if (pkg !== undefined) {
    const parsed = parseJsonObject(pkg, 'package.json 不是合法 JSON');
    for (const field of ['dependencies', 'optionalDependencies'] as const) {
      const value = parsed?.[field];
      if (typeof value === 'object' && value !== null && Object.keys(value).length > 0) {
        fail('INVALID_INPUT', `插件 package.json 声明了 ${field}，运行依赖暂不支持`, {
          path: pkg.path,
        });
      }
    }
  }
  const manifestFile = params.files.find((f) => f.path === '.claude-plugin/plugin.json');
  let manifest: Record<string, unknown> = {};
  if (manifestFile === undefined)
    warnings.push('插件没有 .claude-plugin/plugin.json，按目录名作为插件名');
  else {
    manifest =
      parseJsonObject(manifestFile, 'plugin.json 不是合法 JSON', 'plugin.json 必须是 JSON 对象') ??
      {};
    for (const key of Object.keys(manifest)) {
      const reason = UNSUPPORTED_MANIFEST_KEYS[key];
      if (reason !== undefined)
        fail('INVALID_INPUT', `插件声明了不支持的字段：${reason}`, { path: manifestFile.path });
    }
  }
  const manifestName = typeof manifest.name === 'string' ? manifest.name : undefined;
  if (manifest.name !== undefined && manifestName === undefined)
    fail('INVALID_INPUT', 'plugin.json 的 name 必须是字符串', {
      path: '.claude-plugin/plugin.json',
    });
  const runtimeName = params.runtimeName ?? manifestName ?? params.slug;
  if (slugify(runtimeName) !== runtimeName)
    fail('INVALID_INPUT', `插件名 "${runtimeName}" 不能作为 SDK 插件命名空间`);
  const declared = manifest.mcpServers;
  if (
    declared !== undefined &&
    (typeof declared !== 'object' || declared === null || Array.isArray(declared))
  ) {
    return fail('INVALID_INPUT', 'manifest 的 mcpServers 只支持内联对象写法', {
      path: '.claude-plugin/plugin.json',
    });
  }
  const mcpServers = new Set(declared ? Object.keys(declared) : []);
  const mcpFile = params.files.find((f) => f.path === '.mcp.json');
  if (mcpFile !== undefined) {
    if (/\$\{user_config\./.test(mcpFile.content))
      fail('INVALID_INPUT', '插件 MCP server 使用了 user_config 占位符，暂不支持', {
        path: mcpFile.path,
      });
    const parsedMcp = parseJsonObject(
      mcpFile,
      MCP_JSON_INVALID_MESSAGE,
      '.mcp.json 必须是 JSON 对象',
    );
    const servers = (parsedMcp as { mcpServers?: unknown } | null)?.mcpServers ?? parsedMcp;
    if (typeof servers === 'object' && servers !== null)
      for (const name of Object.keys(servers)) mcpServers.add(name);
  }
  const skills = new Set<string>();
  for (const f of params.files) {
    const match = /^skills\/([^/]+)\/SKILL\.md$/.exec(f.path);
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
        .filter((f) => /^agents\/.+\.md$/.test(f.path))
        .map((f) => f.path.slice(7, -3)),
      hasHooks:
        params.files.some((f) => f.path === 'hooks/hooks.json') || manifest.hooks !== undefined,
      mcpServers: [...mcpServers],
    },
    files: params.files,
  });
  if (!input.success) {
    const issue = input.error.issues[0];
    const path = issue?.path.join('.');
    fail(
      'INVALID_INPUT',
      `插件内容不合法：${issue?.message ?? '字段校验失败'}`,
      path === undefined ? undefined : { path },
    );
  }
  return { input: input.data, warnings };
}

export function registerPluginsHttp(app: Hono<HttpEnv>): void {
  app.post(
    '/api/plugins/import',
    access({ kind: 'permission', permissionId: 'plugins.import' }),
    requestBodyLimit(PLUGIN_ZIP_MAX_BYTES),
    async (c) => {
      const context = requestContext(c);
      const bytes = await readZipUpload(c.req.raw, PLUGIN_ZIP_MAX_BYTES);
      const archive = await readZipArchive(bytes, {
        maxEntries: 500,
        maxUncompressedBytes: 10 * 1024 * 1024,
        maxArchiveBytes: PLUGIN_ZIP_MAX_BYTES,
      });
      const filesInput = [...archive.entries()].map(([path, entry]) => {
        try {
          return { path, content: strictUtf8.decode(entry.data), executable: entry.executable };
        } catch {
          return fail('INVALID_INPUT', `「${path}」不是 UTF-8 文本；插件包只支持文本资源`, {
            path,
          });
        }
      });
      const parsed = parsePluginFiles({
        files: filesInput,
        slug: pluginImportQuerySchema.parse(c.req.query()).slug,
      });
      const { files, ...input } = parsed.input;
      try {
        const row = await repo.createPluginWithFiles(
          context.db,
          toPluginWrite(input, undefined, requireUser(context).businessId),
          files,
        );
        await auditOk(context, 'plugin.imported', row.id, { slug: row.slug, files: files.length });
        return c.json({ plugin: toApi(row, files), warnings: parsed.warnings }, 201);
      } catch (error) {
        if (isPgCode(error, '23505'))
          fail('CONFLICT', '已有同名插件，请换一个 slug 或先删除原插件');
        throw error;
      }
    },
  );

  app.get(
    '/api/plugins/:id/export',
    access({ kind: 'permission', permissionId: 'plugins.export' }),
    async (c) => {
      const context = requestContext(c);
      const row = await loadAuthorizedResource({
        context,
        load: () => repo.getPlugin(context.db, idParams.parse(c.req.param()).id),
        permissionId: 'plugins.export',
        kind: 'plugin',
        level: 'read',
        resource: 'plugin',
      });
      const files = await repo.listPluginFiles(context.db, row.id);
      const bytes = await encodeZipArchive(
        files.map((f) => ({ path: f.path, data: f.content, executable: f.executable })),
      );
      return zipDownloadResponse(new Uint8Array(bytes), `${row.slug}.zip`);
    },
  );
}
