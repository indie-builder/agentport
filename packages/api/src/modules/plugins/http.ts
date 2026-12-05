import { fail, NOT_FOUND_MESSAGES } from '@agentport/core';
import { repo } from '@agentport/db';
import { idParams } from '@agentport/shared';
import type { Hono } from 'hono';
import { requireResource, requireUser } from '../../http/access.js';
import { attachmentResponse } from '../../http/attachment.js';
import { domainAudit } from '../../http/audit.js';
import { requestBodyLimit } from '../../http/body-limit.js';
import { type HttpEnv, requestContext } from '../../http/context.js';
import { isPgCode } from '../../http/errors.js';
import { access } from '../../http/middleware.js';
import { PLUGIN_ZIP_MAX_BYTES, pluginImportQuerySchema } from '../../http/native-schemas.js';
import { encodePackageEntries, readZipUpload } from '../../lib/package-zip.js';
import { parsePluginFiles, toPluginApi, toPluginWrite } from './parse.js';

const audit = domainAudit('plugin');
const srv = repo.servers;
const NF = NOT_FOUND_MESSAGES.plugin;
const perm = (permissionId: 'plugins.import' | 'plugins.export') =>
  access({ kind: 'permission', permissionId });

export function registerPluginsHttp(app: Hono<HttpEnv>): void {
  const lim = requestBodyLimit(PLUGIN_ZIP_MAX_BYTES);
  app.post('/api/plugins/import', perm('plugins.import'), lim, async (c) => {
    const ctx = requestContext(c);
    const entries = await readZipUpload(c.req.raw, '插件包无法解析');
    const { slug } = pluginImportQuerySchema.parse(c.req.query());
    const inFiles = [...entries].map(([path, f]) => ({
      path,
      content: f.content,
      executable: f.executable,
    }));
    const parsed = parsePluginFiles({ files: inFiles, slug });
    const { files, ...inp } = parsed.input;
    try {
      const uid = requireUser(ctx).businessId;
      const r = await srv.createPluginWithFiles(ctx.db, toPluginWrite(inp, undefined, uid), files);
      await audit(ctx, 'imported', r.id, { slug: r.slug, files: files.length });
      return c.json({ plugin: toPluginApi(r, files), warnings: parsed.warnings }, 201);
    } catch (err) {
      if (isPgCode(err, '23505')) fail('CONFLICT', '已有同名插件，请换一个 slug 或先删除原插件');
      throw err;
    }
  });
  app.get('/api/plugins/:id/export', perm('plugins.export'), async (c) => {
    const ctx = requestContext(c);
    const { id } = idParams.parse(c.req.param());
    const raw = await srv.getPlugin(ctx.db, id);
    const r = await requireResource(ctx, raw, 'plugins.export', 'plugin', 'read', NF);
    const zip = new Uint8Array(encodePackageEntries(await srv.listPluginFiles(ctx.db, r.id)));
    return attachmentResponse(zip, `${r.slug}.zip`, 'application/zip');
  });
}
