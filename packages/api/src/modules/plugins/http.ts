import { fail } from '@agentport/core';
import { repo } from '@agentport/db';
import { idParams } from '@agentport/shared';
import type { Hono } from 'hono';
import { requireUser } from '../../http/access.js';
import { requestBodyLimit } from '../../http/body-limit.js';
import { actorOf, type HttpEnv, requestContext } from '../../http/context.js';
import { isPgCode } from '../../http/errors.js';
import { access } from '../../http/middleware.js';
import { PLUGIN_ZIP_MAX_BYTES, pluginImportQuerySchema } from '../../http/native-schemas.js';
import {
  loadAuthorizedResource,
  readZipUpload,
  zipDownloadResponse,
} from '../../http/route-helpers.js';
import { encodeZipArchive, readZipArchive } from '../../lib/package-zip.js';
import { toApi, toPluginWrite } from './api.js';
import { parsePluginFiles } from './parse.js';

const strictUtf8 = new TextDecoder('utf-8', { fatal: true });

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
      const query = pluginImportQuerySchema.parse(c.req.query());
      const parsed = parsePluginFiles({ files: filesInput, slug: query.slug });
      const { files, ...input } = parsed.input;
      try {
        const row = await repo.plugins.createPluginWithFiles(
          context.db,
          toPluginWrite(input, undefined, requireUser(context).businessId),
          files,
        );
        await repo.audit.writeAudit(context.db, context.log, {
          actor: actorOf(context),
          action: 'plugin.imported',
          target: row.id,
          input: { slug: row.slug, files: files.length },
          status: 'ok',
          requestId: context.requestId,
        });
        return c.json({ plugin: toApi(row, files), warnings: parsed.warnings }, 201);
      } catch (error) {
        if (isPgCode(error, '23505')) {
          fail('CONFLICT', '已有同名插件，请换一个 slug 或先删除原插件');
        }
        throw error;
      }
    },
  );

  app.get(
    '/api/plugins/:id/export',
    access({ kind: 'permission', permissionId: 'plugins.export' }),
    async (c) => {
      const context = requestContext(c);
      const { id } = idParams.parse(c.req.param());
      const row = await loadAuthorizedResource({
        context,
        load: () => repo.plugins.getPlugin(context.db, id),
        permissionId: 'plugins.export',
        kind: 'plugin',
        level: 'read',
        resource: 'plugin',
      });
      const files = await repo.plugins.listPluginFiles(context.db, row.id);
      const bytes = await encodeZipArchive(
        files.map((file) => ({
          path: file.path,
          data: file.content,
          executable: file.executable,
        })),
      );
      return zipDownloadResponse(new Uint8Array(bytes), `${row.slug}.zip`);
    },
  );
}
