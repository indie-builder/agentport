import { lstat } from 'node:fs/promises';

import {
  fail,
  KNOWLEDGE_DOCUMENT_MISSING_MESSAGE,
  knowledgeBlobPath,
  knowledgeVersionImagePath,
  knowledgeVersionMarkdownPath,
} from '@agentport/core';
import { repo } from '@agentport/db';
import type { PermissionId } from '@agentport/shared';
import { zipSync } from 'fflate';
import type { Hono } from 'hono';
import { z } from 'zod';

import { hasPermission, requireUser } from '../../http/access.js';
import { attachmentResponse } from '../../http/attachment.js';
import { requestBodyLimit } from '../../http/body-limit.js';
import { actorOf, type HttpEnv, requestContext } from '../../http/context.js';
import { PAYLOAD_TOO_LARGE_MESSAGE } from '../../http/errors.js';
import { access } from '../../http/middleware.js';
import { isSafeSingleSegment } from '../../lib/package-zip.js';
import * as M from './common.js';
import { KNOWLEDGE_UPLOAD_BODY_LIMIT } from './documents.js';
import { FAQ_MAX_BYTES } from './faq-io.js';
import { exportFaqs } from './faq.js';
import { exportKnowledgePackage, importKnowledgePackage, KNOWLEDGE_PACKAGE_MAX_BYTES } from './package.js';

const BATCH_MAX = 64 * 1024 * 1024;
const WIN_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const batchBodySchema = z.object({
  documentIds: z
    .array(z.string().min(1).max(128))
    .min(1)
    .max(200)
    .refine((ids) => new Set(ids).size === ids.length, 'documentIds 不能重复'),
});
const perm = (permissionId: PermissionId) => access({ kind: 'permission', permissionId });

function uniqueZipName(filename: string, usedLower: Set<string>): string {
  const cleaned = Array.from(filename, (ch) =>
    ch === '/' || ch === '\\' || (ch.codePointAt(0) ?? 0) < 0x20 ? '_' : ch,
  )
    .join('')
    .trim();
  let name =
    !cleaned || cleaned === '.' || cleaned === '..' ? 'document' : cleaned === '__proto__' ? '___proto__' : cleaned;
  const dot = name.lastIndexOf('.');
  let [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  if (WIN_RESERVED.test(stem)) [name, stem] = [`_${name}`, `_${stem}`];
  let cand = name;
  for (let i = 1; usedLower.has(cand.toLowerCase()); i += 1) cand = `${stem} (${i})${ext}`;
  usedLower.add(cand.toLowerCase());
  return cand;
}

const readBlob = async (dir: string, sha: string) =>
  (await Bun.file(knowledgeBlobPath(dir, sha))
    .bytes()
    .catch(() => null)) ?? M.notFound('原件');

async function openRegularFile(fullPath: string) {
  const info = await lstat(fullPath).catch(() => null);
  return info && !info.isSymbolicLink() && info.isFile() ? Bun.file(fullPath) : null;
}

export function registerKnowledgeHttp(app: Hono<HttpEnv>): void {
  app.on('PUT', '/api/knowledge/bases/:id/documents/upload', requestBodyLimit(KNOWLEDGE_UPLOAD_BODY_LIMIT));
  app.on('POST', '/api/knowledge/bases/:id/faqs/import', requestBodyLimit(FAQ_MAX_BYTES * 8 + 1024));
  app.on('POST', '/api/knowledge/bases/import', requestBodyLimit(KNOWLEDGE_PACKAGE_MAX_BYTES));
  app.on('POST', '/api/knowledge/bases/:id/documents/download', requestBodyLimit(64 * 1024));

  app.get('/api/knowledge/versions/:versionId/images/:name', perm('knowledge.read'), async (c) => {
    const ctx = requestContext(c);
    const { version: v } = await M.authVer(ctx, c.req.param('versionId'));
    const name = c.req.param('name');
    if (!isSafeSingleSegment(name)) M.bad('图片名不合法');
    const img = v.images.find((e) => e.name === name) ?? fail('NOT_FOUND', '图片不存在或不属于该版本');
    const file =
      (await openRegularFile(knowledgeVersionImagePath(ctx.config.KNOWLEDGE_DIR, v.documentId, v.id, img.name))) ??
      fail('NOT_FOUND', '图片文件缺失，请重新解析该版本');
    const mime = /^image\/[a-z0-9][a-z0-9.+-]*$/i.test(img.mimeType) ? img.mimeType : 'application/octet-stream';
    const res = attachmentResponse(file, name, mime);
    res.headers.set('cache-control', 'private');
    return res;
  });

  app.get('/api/knowledge/versions/:versionId/content', perm('knowledge.read'), async (c) => {
    const ctx = requestContext(c);
    const { version: v } = await M.authVer(ctx, c.req.param('versionId'));
    const file =
      (await openRegularFile(knowledgeBlobPath(ctx.config.KNOWLEDGE_DIR, v.blobSha256))) ?? M.notFound('原件');
    return attachmentResponse(file, v.originalFilename, v.mimeType);
  });

  app.get('/api/knowledge/versions/:versionId/markdown', perm('knowledge.read'), async (c) => {
    const ctx = requestContext(c);
    const { version: v, document: doc } = await M.authVer(ctx, c.req.param('versionId'));
    const file =
      (await openRegularFile(knowledgeVersionMarkdownPath(ctx.config.KNOWLEDGE_DIR, v.documentId, v.id))) ??
      M.notFound('解析正文');
    return new Response(file, {
      headers: { 'content-type': 'text/markdown; charset=utf-8', 'x-knowledge-document-status': doc.status },
    });
  });

  app.get('/api/knowledge/bases/:id/export', perm('knowledge.export'), async (c) => {
    const ctx = requestContext(c);
    const id = c.req.param('id');
    await M.authBase(ctx, id, 'knowledge.export');
    const pkg = (await exportKnowledgePackage(ctx.db, ctx.config.KNOWLEDGE_DIR, id)) ?? M.notFound('知识库');
    return attachmentResponse(new Uint8Array(pkg.body), pkg.filename, 'application/zip');
  });

  app.post('/api/knowledge/bases/:id/documents/download', perm('knowledge.read'), async (c) => {
    const ctx = requestContext(c);
    const id = c.req.param('id');
    const base = await M.authBase(ctx, id);
    const parsed = batchBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) M.bad('documentIds 需包含 1-200 个不重复的文档 ID');

    const docs = await repo.knowledge.getDocumentsByIds(ctx.db, parsed.data.documentIds);
    const vIds: string[] = [];
    for (const docId of parsed.data.documentIds) {
      const doc = docs.get(docId);
      if (!doc || doc.baseId !== id) fail('NOT_FOUND', KNOWLEDGE_DOCUMENT_MISSING_MESSAGE);
      if (doc.currentVersionId && doc.status !== 'disabled' && doc.disabledReason === null)
        vIds.push(doc.currentVersionId);
    }
    const vers = await repo.knowledge.getVersionsByIds(ctx.db, vIds);
    const items = vIds.flatMap((vId) => {
      const v = vers.get(vId);
      return v ? [v] : [];
    });
    if (!items.length) M.bad('所选文档没有可下载的原件');
    if (items.reduce((s, v) => s + v.sizeBytes, 0) > BATCH_MAX)
      fail('PAYLOAD_TOO_LARGE', '所选文档原件合计超过 64MiB 上限');

    const [entries, usedLower] = [Object.create(null) as Record<string, Uint8Array>, new Set<string>()];
    let total = 0;
    for (const item of items) {
      const data = await readBlob(ctx.config.KNOWLEDGE_DIR, item.blobSha256);
      if ((total += data.length) > BATCH_MAX) fail('PAYLOAD_TOO_LARGE', '所选文档原件合计超过 64MiB 上限');
      entries[uniqueZipName(item.originalFilename, usedLower)] = data;
    }
    return attachmentResponse(zipSync(entries, { level: 6 }), `${base.slug}-documents.zip`, 'application/zip');
  });

  app.post('/api/knowledge/bases/import', perm('knowledge.import'), async (c) => {
    const ctx = requestContext(c);
    const archive = Buffer.from(await c.req.arrayBuffer());
    if (archive.length > KNOWLEDGE_PACKAGE_MAX_BYTES) fail('PAYLOAD_TOO_LARGE', PAYLOAD_TOO_LARGE_MESSAGE);
    const result = await importKnowledgePackage(ctx.db, ctx.config.KNOWLEDGE_DIR, archive, {
      ownerBusinessId: requireUser(ctx).businessId,
      canPublish: hasPermission(ctx, 'knowledge.publish'),
      audit: { actor: actorOf(ctx), requestId: ctx.requestId },
    });
    await repo.governance.notifyKnowledgeDocumentQuota(ctx.db, result.baseId);
    return c.json(result, 201);
  });

  app.get('/api/knowledge/bases/:id/faqs/export', perm('knowledge.export'), async (c) => {
    const ctx = requestContext(c);
    const id = c.req.param('id');
    await M.authBase(ctx, id, 'knowledge.export');
    const exp = await exportFaqs(ctx.db, id, {
      format: c.req.query('format') === 'csv' ? 'csv' : 'json',
      version: c.req.query('version') === 'draft' ? 'draft' : 'published',
    });
    return attachmentResponse(exp.content, exp.filename, exp.contentType);
  });
}
