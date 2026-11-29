import { readFile } from 'node:fs/promises';
import * as core from '@agentport/core';
import { repo } from '@agentport/db';
import { zipSync } from 'fflate';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { attachmentResponse } from '../../http/attachment.js';
import { requestBodyLimit } from '../../http/body-limit.js';
import type { HttpEnv } from '../../http/context.js';
import { requestContext } from '../../http/context.js';
import { PAYLOAD_TOO_LARGE_MESSAGE } from '../../http/errors.js';
import { access } from '../../http/middleware.js';
import { readZipUpload, zipDownloadResponse } from '../../http/route-helpers.js';
import { getVersionMarkdown, KNOWLEDGE_UPLOAD_BODY_LIMIT } from './documents.js';
import { FAQ_MAX_BYTES } from './faq.js';
import { exportFaqs } from './faqs.js';
import { exportKnowledgePackage, importKnowledgePackage } from './package/archive.js';
import { KNOWLEDGE_PACKAGE_MAX_BYTES } from './package/manifest.js';
import * as s from './shared.js';

const BATCH_DOWNLOAD_MAX_BYTES = 64 * 1024 * 1024;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const batchBodySchema = z.object({
  documentIds: z
    .array(z.string().min(1).max(128))
    .min(1)
    .max(200)
    .refine((ids) => new Set(ids).size === ids.length, 'documentIds 不能重复'),
});

function uniqueZipName(filename: string, usedLower: Set<string>) {
  const cleaned = [...filename]
    .map((ch) => (ch === '/' || ch === '\\' || (ch.codePointAt(0) ?? 0) < 0x20 ? '_' : ch))
    .join('')
    .trim();
  let name = !cleaned || cleaned === '.' || cleaned === '..' ? 'document' : cleaned;
  if (name === '__proto__') name = '___proto__';
  const dot = name.lastIndexOf('.');
  let stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  if (WINDOWS_RESERVED.test(stem)) {
    name = `_${name}`;
    stem = `_${stem}`;
  }
  let candidate = name;
  for (let i = 1; usedLower.has(candidate.toLowerCase()); i += 1)
    candidate = `${stem} (${i})${ext}`;
  usedLower.add(candidate.toLowerCase());
  return candidate;
}

async function getVersionContent(
  knowledgeDir: string,
  ver: { blobSha256: string; mimeType: string; originalFilename: string },
) {
  const data = await readFile(core.knowledgeBlobPath(knowledgeDir, ver.blobSha256)).catch(
    () => null,
  );
  if (!data) s.notFound('原件');
  return { data, mimeType: ver.mimeType, filename: ver.originalFilename };
}

const authVer = (c: Context<HttpEnv>) => {
  const ctx = requestContext(c);
  return s
    .authorizeVersion(ctx, c.req.param('versionId') ?? '', 'knowledge.read', 'read')
    .then((res) => ({ ctx, ...res }));
};

export function registerKnowledgeHttp(app: Hono<HttpEnv>): void {
  app.on(
    'PUT',
    '/api/knowledge/bases/:id/documents/upload',
    requestBodyLimit(KNOWLEDGE_UPLOAD_BODY_LIMIT),
  );
  app.on(
    'POST',
    '/api/knowledge/bases/:id/faqs/import',
    requestBodyLimit(FAQ_MAX_BYTES * 8 + 1024),
  );
  app.on('POST', '/api/knowledge/bases/import', requestBodyLimit(KNOWLEDGE_PACKAGE_MAX_BYTES));
  app.on('POST', '/api/knowledge/bases/:id/documents/download', requestBodyLimit(64 * 1024));

  const permRead = access({ kind: 'permission', permissionId: 'knowledge.read' });
  const permExp = access({ kind: 'permission', permissionId: 'knowledge.export' });

  app.get('/api/knowledge/versions/:versionId/images/:name', permRead, async (c) => {
    const { ctx, version } = await authVer(c);
    const name = c.req.param('name');
    const badName =
      !name ||
      name.length > 255 ||
      name === '.' ||
      name === '..' ||
      name.includes('/') ||
      name.includes('\\') ||
      [...name].some((ch) => (ch.codePointAt(0) ?? 0) < 0x20);
    if (badName) core.fail('INVALID_INPUT', '图片名不合法');
    const img = version.images.find((e) => e.name === name);
    if (!img) core.fail('NOT_FOUND', '图片不存在或不属于该版本');
    const path = core.knowledgeVersionImagePath(
      ctx.config.KNOWLEDGE_DIR,
      version.documentId,
      version.id,
      img.name,
    );
    const data = await readFile(path).catch(() => null);
    if (!data) core.fail('NOT_FOUND', '图片文件缺失，请重新解析该版本');
    const mime = /^image\/[a-z0-9][a-z0-9.+-]*$/i.test(img.mimeType)
      ? img.mimeType
      : 'application/octet-stream';
    const res = attachmentResponse(new Uint8Array(data), name, mime);
    res.headers.set('cache-control', 'private');
    return res;
  });

  app.get('/api/knowledge/versions/:versionId/content', permRead, async (c) => {
    const { ctx, version } = await authVer(c);
    const content = await getVersionContent(ctx.config.KNOWLEDGE_DIR, version);
    return attachmentResponse(new Uint8Array(content.data), content.filename, content.mimeType);
  });

  app.get('/api/knowledge/versions/:versionId/markdown', permRead, async (c) => {
    const { ctx, version, document } = await authVer(c);
    const md = await getVersionMarkdown(s.depsOf(ctx), version, document);
    return new Response(md.markdown, {
      headers: {
        'content-type': 'text/markdown; charset=utf-8',
        'x-knowledge-document-status': md.status,
      },
    });
  });

  app.get('/api/knowledge/bases/:id/export', permExp, async (c) => {
    const ctx = requestContext(c);
    const id = c.req.param('id');
    await s.authorizeBase(ctx, id, 'knowledge.export', 'read');
    const pkg =
      (await exportKnowledgePackage(ctx.db, ctx.config.KNOWLEDGE_DIR, id)) ?? s.notFound('知识库');
    return zipDownloadResponse(new Uint8Array(pkg.body), pkg.filename);
  });

  app.post('/api/knowledge/bases/:id/documents/download', permRead, async (c) => {
    const ctx = requestContext(c);
    const id = c.req.param('id');
    const base = await s.authorizeBase(ctx, id, 'knowledge.read', 'read');
    const parsed = batchBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) core.fail('INVALID_INPUT', 'documentIds 需包含 1-200 个不重复的文档 ID');
    const docs = await repo.knowledge.getDocumentsByIds(ctx.db, parsed.data.documentIds);
    const verIds: string[] = [];
    for (const docId of parsed.data.documentIds) {
      const doc = docs.get(docId);
      if (!doc || doc.baseId !== id)
        core.fail('NOT_FOUND', core.KNOWLEDGE_DOCUMENT_MISSING_MESSAGE);
      if (doc.currentVersionId && doc.status !== 'disabled' && doc.disabledReason === null)
        verIds.push(doc.currentVersionId);
    }
    const versions = await repo.knowledge.getVersionsByIds(ctx.db, verIds);
    const downloadable = verIds.flatMap((vid) => {
      const v = versions.get(vid);
      return v ? [v] : [];
    });
    if (!downloadable.length) core.fail('INVALID_INPUT', '所选文档没有可下载的原件');
    if (downloadable.reduce((sum, v) => sum + v.sizeBytes, 0) > BATCH_DOWNLOAD_MAX_BYTES)
      core.fail('PAYLOAD_TOO_LARGE', '所选文档原件合计超过 64MiB 上限');
    const entries: Record<string, Uint8Array> = Object.create(null);
    const usedLower = new Set<string>();
    let actual = 0;
    for (const item of downloadable) {
      const content = await getVersionContent(ctx.config.KNOWLEDGE_DIR, item);
      actual += content.data.length;
      if (actual > BATCH_DOWNLOAD_MAX_BYTES)
        core.fail('PAYLOAD_TOO_LARGE', '所选文档原件合计超过 64MiB 上限');
      entries[uniqueZipName(content.filename, usedLower)] = new Uint8Array(content.data);
    }
    return zipDownloadResponse(zipSync(entries, { level: 6 }), `${base.slug}-documents.zip`);
  });

  app.post(
    '/api/knowledge/bases/import',
    access({ kind: 'permission', permissionId: 'knowledge.import' }),
    async (c) => {
      const ctx = requestContext(c);
      const archive = await readZipUpload(c.req.raw, KNOWLEDGE_PACKAGE_MAX_BYTES);
      if (archive.length > KNOWLEDGE_PACKAGE_MAX_BYTES)
        core.fail('PAYLOAD_TOO_LARGE', PAYLOAD_TOO_LARGE_MESSAGE);
      const deps = s.depsOf(ctx);
      const result = await importKnowledgePackage(
        deps.db,
        deps.config.KNOWLEDGE_DIR,
        archive,
        deps.businessId,
      );
      await repo.governance.notifyKnowledgeDocumentQuota(deps.db, result.baseId);
      await s.auditKnowledge(deps, 'knowledge.base.imported', result.baseId, result.counts);
      return c.json(result, 201);
    },
  );

  app.get('/api/knowledge/bases/:id/faqs/export', permExp, async (c) => {
    const ctx = requestContext(c);
    const id = c.req.param('id');
    await s.authorizeBase(ctx, id, 'knowledge.export', 'read');
    const format = c.req.query('format') === 'csv' ? 'csv' : 'json';
    const version = c.req.query('version') === 'draft' ? 'draft' : 'published';
    const exp = await exportFaqs(s.depsOf(ctx), id, { format, version });
    return attachmentResponse(exp.content, exp.filename, exp.contentType);
  });
}
