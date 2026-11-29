import { pluginsContract } from '@agentport/contract/plugins';
import { fail, NOT_FOUND_MESSAGES } from '@agentport/core';
import { repo as pluginRepo } from '@agentport/db';
import type {
  NativePluginAction,
  PermissionId,
  PluginFileInput,
  PluginWithAgentCount,
  ResourceAccessLevel,
} from '@agentport/shared';
import { implement } from '@orpc/server';
import {
  auditOk,
  authorizeResourceAccess,
  requireUser,
  resourceAccessFilter,
} from '../../http/access.js';
import type { RequestContext } from '../../http/context.js';
import { isPgCode } from '../../http/errors.js';
import { loadAuthorizedResource, loadOrNotFound, mapCursorPage } from '../../http/route-helpers.js';
import {
  type PluginRow,
  parsePluginFiles,
  pluginFiles,
  runNativePluginAction,
  toApi,
  toPluginWrite,
} from './http.js';

const repo = pluginRepo.plugins;

const requirePlugin = (
  context: RequestContext,
  id: string,
  permissionId: PermissionId,
  level: ResourceAccessLevel,
) =>
  loadAuthorizedResource({
    context,
    load: () => repo.getPlugin(context.db, id),
    permissionId,
    kind: 'plugin',
    level,
    resource: 'plugin',
  });

const authorizePlugin = (
  context: RequestContext,
  row: PluginRow,
  permissionId: PermissionId,
  level: ResourceAccessLevel,
) =>
  authorizeResourceAccess(
    context,
    permissionId,
    { kind: 'plugin', resourceId: row.id, ownerBusinessId: row.ownerBusinessId, level },
    NOT_FOUND_MESSAGES.plugin,
  );

const reusedPlugin = async (context: RequestContext, row: PluginRow, warnings: string[] = []) => ({
  plugin: toApi(row, await pluginFiles(context.db, row.id)),
  warnings,
  reused: true,
});

function sameFiles(current: PluginFileInput[], next: PluginFileInput[]): boolean {
  if (current.length !== next.length) return false;
  const byPath = new Map(current.map((f) => [f.path, f]));
  return next.every((f) => {
    const stored = byPath.get(f.path);
    return (
      stored !== undefined &&
      stored.content === f.content &&
      (stored.executable ?? false) === (f.executable ?? false)
    );
  });
}

function nativeFailure(error: string): never {
  return fail(
    /无法启动|沙盒|安装缓存|docker|Docker|镜像|worker/i.test(error)
      ? 'SERVICE_UNAVAILABLE'
      : 'INVALID_INPUT',
    error,
  );
}

async function fetchAndAdoptNativePlugin(
  context: RequestContext,
  action: Extract<NativePluginAction, { action: 'install' | 'read' }>,
  slug: string | undefined,
  auditAction: string,
  missingFilesMessage: string,
) {
  const output = await runNativePluginAction(context.config.REDIS_URL, context.log, action);
  if (!output.ok) return nativeFailure(output.error);
  if (!('files' in output)) return fail('UPSTREAM_FAILED', missingFilesMessage);
  const pluginId = output.plugin.pluginId;
  const existing = await repo.getPluginBySourceId(context.db, pluginId);
  const parsed = parsePluginFiles({
    files: output.files,
    slug: slug ?? pluginId.split('@')[0] ?? pluginId,
  });
  const { files: parsedFiles, ...input } = parsed.input;
  let body: Awaited<ReturnType<typeof reusedPlugin>>;
  if (existing) {
    await authorizePlugin(context, existing, 'plugins.read', 'read');
    const current = await pluginFiles(context.db, existing.id);
    if (existing.version === parsed.input.version && sameFiles(current, parsedFiles)) {
      body = await reusedPlugin(context, existing);
    } else {
      await authorizePlugin(context, existing, 'plugins.update', 'manage');
      const updated = await repo.replacePluginWithFiles(
        context.db,
        existing.id,
        toPluginWrite(input, pluginId),
        parsedFiles,
      );
      if (!updated) return fail('NOT_FOUND', '插件已被删除，请重试');
      await auditOk(context, 'plugin.updated', updated.id, {
        slug: updated.slug,
        sourceId: pluginId,
        files: parsedFiles.length,
      });
      body = { plugin: toApi(updated, parsedFiles), warnings: parsed.warnings, reused: true };
    }
  } else {
    try {
      const row = await repo.createPluginWithFiles(
        context.db,
        toPluginWrite(input, pluginId, requireUser(context).businessId),
        parsedFiles,
      );
      await auditOk(context, auditAction, row.id, {
        slug: row.slug,
        sourceId: pluginId,
        files: parsedFiles.length,
      });
      body = { plugin: toApi(row, parsedFiles), warnings: parsed.warnings, reused: false };
    } catch (err) {
      if (!isPgCode(err, '23505')) throw err;
      const raced = await repo.getPluginBySourceId(context.db, pluginId);
      if (!raced) return fail('CONFLICT', '已有同名插件占用该 slug 或名称，请先删除或换一个 slug');
      await authorizePlugin(context, raced, 'plugins.read', 'read');
      body = await reusedPlugin(context, raced);
    }
  }
  return { status: body.reused ? (200 as const) : (201 as const), body };
}

const os = implement(pluginsContract).$context<RequestContext>();
export const pluginsRouter = os.router({
  list: os.list.handler(async ({ context, input }) => {
    const access = await resourceAccessFilter(context, 'plugins.read', 'plugin', 'read');
    return mapCursorPage(
      await repo.listPlugins(context.db, {
        access,
        limit: input.query.limit,
        cursor: input.query.cursor,
      }),
      (row): PluginWithAgentCount => ({ ...toApi(row, []), agentCount: row.agentCount }),
    );
  }),
  native: os.native.handler(async ({ context }) => {
    const output = await runNativePluginAction(context.config.REDIS_URL, context.log, {
      action: 'list',
    });
    if (!output.ok) return nativeFailure(output.error);
    if (!('installed' in output))
      return fail('UPSTREAM_FAILED', '安装器没有返回已安装列表，请稍后重试');
    const importedSourceIds = await repo.getImportedPluginSourceIds(
      context.db,
      output.installed.map((p) => p.pluginId),
    );
    return {
      installed: output.installed.map((p) => ({
        ...p,
        imported: importedSourceIds.has(p.pluginId),
      })),
    };
  }),
  install: os.install.handler(({ context, input }) =>
    fetchAndAdoptNativePlugin(
      context,
      { action: 'install', marketplace: input.body.marketplace, plugin: input.body.plugin },
      input.body.slug,
      'plugin.installed',
      '安装器没有返回插件文件，请稍后重试',
    ),
  ),
  importNative: os.importNative.handler(async ({ context, input }) => {
    const { pluginId, slug } = input.body;
    const existing = await repo.getPluginBySourceId(context.db, pluginId);
    if (existing) {
      await authorizePlugin(context, existing, 'plugins.read', 'read');
      return { status: 200 as const, body: await reusedPlugin(context, existing) };
    }
    return fetchAndAdoptNativePlugin(
      context,
      { action: 'read', pluginId },
      slug,
      'plugin.adopted',
      '读取器没有返回插件文件，请稍后重试',
    );
  }),
  get: os.get.handler(async ({ context, input }) => {
    await requirePlugin(context, input.params.id, 'plugins.read', 'read');
    const row = loadOrNotFound(
      await repo.getPluginWithAgentCount(context.db, input.params.id),
      'plugin',
    );
    return { ...toApi(row, await pluginFiles(context.db, row.id)), agentCount: row.agentCount };
  }),
  update: os.update.handler(async ({ context, input }) => {
    await requirePlugin(context, input.params.id, 'plugins.update', 'manage');
    const { expectedUpdatedAt, ...patch } = input.body;
    try {
      const row = loadOrNotFound(
        await repo.updatePluginMeta(
          context.db,
          input.params.id,
          {
            ...(patch.name === undefined ? {} : { name: patch.name }),
            ...(patch.description === undefined ? {} : { description: patch.description }),
            ...(patch.version === undefined ? {} : { version: patch.version }),
          },
          expectedUpdatedAt === undefined ? undefined : new Date(expectedUpdatedAt),
        ),
        'plugin',
      );
      await auditOk(context, 'plugin.updated', row.id, patch);
      return toApi(row, await pluginFiles(context.db, row.id));
    } catch (err) {
      if (isPgCode(err, '23505')) return fail('CONFLICT', '插件名或版本与已有插件冲突');
      throw err;
    }
  }),
  delete: os.delete.handler(async ({ context, input }) => {
    await requirePlugin(context, input.params.id, 'plugins.delete', 'manage');
    if (!(await repo.deletePlugin(context.db, input.params.id)))
      return fail('NOT_FOUND', NOT_FOUND_MESSAGES.plugin);
    await auditOk(context, 'plugin.deleted', input.params.id, {});
    return undefined;
  }),
});
