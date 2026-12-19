import { mkdir, rm, utimes } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { knowledgeContract } from '@agentport/contract/knowledge';
import * as C from '@agentport/core';
import type { Logger } from '@agentport/core/logger';
import { type Database, repo, schema, type Transaction } from '@agentport/db';
import {
  KNOWLEDGE_EMBEDDING_DIMENSIONS,
  knowledgeEnqueueOptions,
  type KnowledgeJobPayload,
  type KnowledgeProcessOverrides,
  type PermissionId,
  type ResourceAccessLevel,
} from '@agentport/shared';
import { eq } from 'drizzle-orm';

import { requireResource, requireUser } from '../../http/access.js';
import { actorOf, type RequestContext as Ctx } from '../../http/context.js';
import { PAYLOAD_TOO_LARGE_MESSAGE } from '../../http/errors.js';
import { routerFor } from '../../http/orpc.js';
import { collectPages } from '../../http/pagination.js';
import { getKnowledgeQueue } from '../../queue/producer.js';

const K = repo.knowledge;
export const os: ReturnType<typeof routerFor<typeof knowledgeContract>> = routerFor(knowledgeContract);
export const VERSION_NOT_IN_DOCUMENT_MESSAGE = '版本不存在或不属于该文档';
export const CHUNK_OVERLAP_INVALID_MESSAGE = '分块重叠必须小于分块长度';

export type BaseRow = NonNullable<Awaited<ReturnType<typeof K.getBase>>>;
export type DocumentRow = typeof schema.knowledgeDocuments.$inferSelect;
export type VersionRow = typeof schema.knowledgeDocumentVersions.$inferSelect;

const nfMsg = (w: string) => `${w}不存在，可能已被删除；请刷新后重试`;
export function notFound(w: string): never {
  C.fail('NOT_FOUND', nfMsg(w));
}
export function bad(m: string): never {
  C.fail('INVALID_INPUT', m);
}
export function conf(m: string): never {
  C.fail('CONFLICT', m);
}
export function stale(m: string): never {
  C.fail('CONFLICT_STALE', m);
}
export const assertBodyBytes = (v: string, limit: number) => {
  if (Buffer.byteLength(v, 'utf8') > limit) C.fail('PAYLOAD_TOO_LARGE', PAYLOAD_TOO_LARGE_MESSAGE);
};
export const fileTitle = (f: string) => (basename(f).replace(/\.[^.]+$/, '') || f).slice(0, 300);

export function defined<T extends Record<string, unknown>>(obj: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
  return out as { [K in keyof T]?: Exclude<T[K], undefined> };
}

export const auditEntry = (c: Ctx, action: string, target?: string, input?: unknown) => ({
  actor: actorOf(c),
  action,
  ...(target !== undefined && { target }),
  ...(input !== undefined && { input }),
  requestId: c.requestId,
});

export const writeAuditTx = (
  tx: Parameters<typeof repo.audit.writeAuditInTx>[0],
  c: Ctx,
  action: string,
  target: string,
  input?: unknown,
) => repo.audit.writeAuditInTx(tx, { ...auditEntry(c, action, target, input), target, status: 'ok' });

export const failItem = (documentId: string, err: unknown) => ({
  documentId,
  status: 'failed' as const,
  code: C.isAppError(err) ? err.code : 'INTERNAL_ERROR',
  message: C.isAppError(err) ? err.message : '操作失败',
});

const READ_PERMS = new Set<PermissionId>(['knowledge.read', 'knowledge.execute', 'knowledge.export']);
const authBaseId = async (c: Ctx, id: string, perm: PermissionId, msg: string) =>
  requireResource(
    c,
    await K.getBase(c.db, id),
    perm,
    'knowledge_base',
    (READ_PERMS.has(perm) ? 'read' : 'manage') as ResourceAccessLevel,
    msg,
  );

export const authBase = (c: Ctx, id: string, perm: PermissionId = 'knowledge.read') =>
  authBaseId(c, id, perm, nfMsg('知识库'));

const childAuth =
  <T extends { baseId: string }>(get: (db: Database, id: string) => Promise<T | null>, label: string) =>
  async (c: Ctx, id: string, perm: PermissionId = 'knowledge.read') => {
    const row = (await get(c.db, id)) ?? notFound(label);
    await authBaseId(c, row.baseId, perm, nfMsg(label));
    return row;
  };

export const authDoc = childAuth(K.getDocument, '文档');
export const authChunk = childAuth(K.getChunk, '分块');
export const authFolder = childAuth(K.getFolder, '文件夹');
export const authTag = childAuth(K.getTag, '标签');
export const authSource = childAuth(K.getSource, '来源');
export const authWiki = childAuth(K.getWikiPage, 'Wiki 页面');

export async function authVer(c: Ctx, id: string, perm: PermissionId = 'knowledge.read') {
  const version = await K.getVersion(c.db, id);
  const document = version ? await K.getDocument(c.db, version.documentId) : null;
  if (!version || !document) notFound('版本');
  await authBaseId(c, document.baseId, perm, nfMsg('版本'));
  return { version, document };
}

export async function authJob(c: Ctx, id: string, perm: PermissionId = 'knowledge.read') {
  const job = (await K.getJob(c.db, id)) ?? notFound('任务');
  if (job.baseId === null) {
    if (!requireUser(c).grants.some((g) => g.permissionId === perm && g.scope === 'platform')) notFound('任务');
    return job;
  }
  await authBaseId(c, job.baseId, perm, nfMsg('任务'));
  return job;
}

export const documentWire = (r: DocumentRow, tags: string[], chunkCount = 0) => ({
  ...r,
  ...C.visibleDocumentSummary(r),
  customMetadata: r.customMetadata ?? {},
  tags,
  chunkCount,
});
export const documentWithTags = async (db: Database, row: DocumentRow) =>
  documentWire(row, (await K.getDocumentTagNames(db, [row.id])).get(row.id) ?? []);

export function assertEffectiveChunkSettings(
  base: Pick<BaseRow, 'settings'>,
  overrides?: KnowledgeProcessOverrides,
): void {
  if (!overrides) return;
  const chunkTokens = overrides.chunkTokens ?? base.settings.chunkTokens;
  const chunkOverlap = overrides.chunkOverlap ?? base.settings.chunkOverlap;
  if (chunkOverlap >= chunkTokens) bad(CHUNK_OVERLAP_INVALID_MESSAGE);
}

export async function enqueueAfterCommit(log: Pick<Logger, 'warn'>, jobs: { id: string } | { id: string }[]) {
  const list = Array.isArray(jobs) ? jobs : [jobs];
  const [first] = list;
  if (!first) return;
  try {
    const q = getKnowledgeQueue();
    if (list.length === 1) await q.add('knowledge', { jobId: first.id }, knowledgeEnqueueOptions(first.id));
    else
      await q.addBulk(
        list.map((j) => ({ name: 'knowledge', data: { jobId: j.id }, opts: knowledgeEnqueueOptions(j.id) })),
      );
  } catch (err) {
    log.warn({ err, jobCount: list.length }, 'knowledge job enqueue failed; awaiting reconcile');
  }
}

export const createJob = (
  db: Parameters<typeof K.createJob>[0],
  payload: KnowledgeJobPayload,
  baseId: string | null,
  documentId: string | null,
  sourceId: string | null = null,
) => K.createJob(db, { type: payload.type, baseId, documentId, sourceId, payload });

export async function enqueue(
  c: Ctx,
  payload: KnowledgeJobPayload,
  baseId: string | null,
  documentId: string | null,
  sourceId: string | null = null,
) {
  const job = await createJob(c.db, payload, baseId, documentId, sourceId);
  await enqueueAfterCommit(c.log, job);
  return job;
}

export async function enqueueSourceSync(c: Ctx, sourceId: string, audit?: Parameters<typeof K.createSyncJob>[2]) {
  const created = await K.createSyncJob(c.db, sourceId, audit);
  if (created.status === 'not_found') notFound('来源');
  if (created.status === 'not_active') conf('来源未启用，无法同步');
  if (created.status === 'in_progress') conf('该来源已有同步任务在进行中');
  await enqueueAfterCommit(c.log, created.job);
  return created;
}

export async function lockBaseForQuotaTx(tx: Transaction, baseId: string): Promise<void> {
  const B = schema.knowledgeBases;
  const [base] = await tx.select({ id: B.id }).from(B).where(eq(B.id, baseId)).limit(1).for('update');
  if (!base) notFound('知识库');
}

export async function withTrackedCleanup<T>(run: (track: (path: string) => void) => Promise<T>): Promise<T> {
  const createdPaths: string[] = [];
  const track = (path: string) => {
    createdPaths.push(path);
  };
  try {
    return await run(track);
  } catch (err) {
    await Promise.all(createdPaths.map((p) => rm(p, { recursive: true, force: true }).catch(() => undefined)));
    throw err;
  }
}

export async function storeBlob(dir: string, data: Uint8Array): Promise<string> {
  const sha = C.sha256Hex(data);
  await C.writeKnowledgeBlob(dir, sha, data);
  return sha;
}

export async function touchOrStoreBlob(dir: string, sha: string, data: Uint8Array) {
  const now = new Date();
  try {
    await utimes(C.knowledgeBlobPath(dir, sha), now, now);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    await C.writeKnowledgeBlob(dir, sha, data);
  }
}

export async function ingestNewDocument(
  c: Ctx,
  i: {
    baseId: string;
    folderId: string | null;
    title: string;
    sourceType: 'upload' | 'manual' | 'url';
    sourceUrl?: string | null;
    mimeType: string;
    originalFilename: string;
    relativePath?: string;
    data: Uint8Array;
    tags?: string[];
    overrides?: KnowledgeProcessOverrides | undefined;
    publish?: 'draft' | 'automatic';
    withInput: boolean;
    auditAction: string;
    auditInput: Record<string, unknown>;
  },
) {
  await repo.governance.assertKnowledgeDocumentQuota(c.db, i.baseId);
  const sha = await storeBlob(c.config.KNOWLEDGE_DIR, i.data);
  const overrides = i.overrides && Object.keys(i.overrides).length ? i.overrides : undefined;
  const { doc, job } = await c.db.transaction(async (tx) => {
    await lockBaseForQuotaTx(tx, i.baseId);
    await repo.governance.assertKnowledgeDocumentQuota(tx, i.baseId);
    const doc = await K.createDocument(tx, {
      baseId: i.baseId,
      folderId: i.folderId,
      title: i.title,
      sourceType: i.sourceType,
      sourceUrl: i.sourceUrl ?? null,
      mimeType: i.mimeType,
      sizeBytes: i.data.length,
      contentHash: sha,
      metadata: {
        originalFilename: i.originalFilename,
        ...(i.relativePath !== undefined && { relativePath: i.relativePath }),
        ...(overrides !== undefined && { processOverrides: overrides }),
      },
    });
    if (i.tags?.length)
      await K.setDocumentTags(
        tx,
        doc.id,
        (await K.upsertTags(tx, i.baseId, i.tags)).map((t) => t.id),
      );
    const input = {
      blobSha256: sha,
      filename: i.originalFilename,
      mimeType: i.mimeType,
      expectedCurrentVersionId: null,
    };
    const job = await createJob(
      tx,
      {
        type: 'ingest',
        documentId: doc.id,
        publish: i.publish ?? 'automatic',
        ...(i.withInput && { input }),
        ...(overrides !== undefined && { overrides }),
      },
      i.baseId,
      doc.id,
    );
    await writeAuditTx(tx, c, i.auditAction, doc.id, i.auditInput);
    return { doc, job };
  });
  await enqueueAfterCommit(c.log, job);
  await repo.governance.notifyKnowledgeDocumentQuota(c.db, i.baseId);
  return { documentId: doc.id, jobId: job.id };
}

export const collectChunks = (db: Database, versionId: string) => collectPages((o) => K.listChunks(db, versionId, o));
export const readVersionMarkdown = (dir: string, docId: string, verId: string) =>
  Bun.file(C.knowledgeVersionMarkdownPath(dir, docId, verId))
    .text()
    .catch(() => null);

export async function copyVersionImages(src: string, dst: string, images: Array<{ name: string }>) {
  if (!images.length) return;
  await mkdir(dst, { recursive: true });
  for (const img of images) {
    try {
      await Bun.write(join(dst, img.name), Bun.file(join(src, img.name)));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') conf(`版本图片文件缺失：${img.name}`);
      throw err;
    }
  }
}

export async function assertFolderInBase(db: Database, baseId: string, folderId: string | null) {
  if (!folderId) return;
  const f = await K.getFolder(db, folderId);
  if (!f || f.baseId !== baseId) bad('文件夹不存在或属于其他知识库');
}

export async function requireBase(db: Database, id: string, inactiveMsg?: string) {
  const base = (await K.getBase(db, id)) ?? notFound('知识库');
  if (inactiveMsg && base.status !== 'active') conf(inactiveMsg);
  return base;
}

export async function reembedChunksBestEffort(
  c: Ctx,
  base: Pick<BaseRow, 'id' | 'embeddingProfileId'>,
  items: ReadonlyArray<{ id: string; text: string }>,
): Promise<boolean> {
  if (!items.length) return true;
  const prof = await K.getModelProfileWithSecret(c.db, base.embeddingProfileId);
  if (!prof || prof.kind !== 'embedding' || !prof.enabled) {
    c.log.warn({ baseId: base.id, profileId: base.embeddingProfileId }, 'skip chunk re-embedding: profile unavailable');
    return false;
  }
  const apiKey = prof.secretsEncrypted
    ? (await C.decryptSecrets(prof.secretsEncrypted, c.config.APP_SECRET_KEY)).apiKey
    : undefined;
  const nonEmpty = items.filter((it) => it.text.trim().length > 0);
  const emptyIds = items.filter((it) => it.text.trim().length === 0).map((it) => it.id);
  try {
    const updates: Array<{ id: string; embedding: number[] | null }> = emptyIds.map((id) => ({ id, embedding: null }));
    if (nonEmpty.length) {
      const vecs = await C.embedTexts(
        { ...prof, dimensions: KNOWLEDGE_EMBEDDING_DIMENSIONS, ...(apiKey && { apiKey }) },
        nonEmpty.map((it) => it.text),
        undefined,
        'search_document',
      );
      for (const [i, it] of nonEmpty.entries()) updates.push({ id: it.id, embedding: vecs[i] ?? null });
    }
    if (updates.length) await K.patchChunkEmbeddings(c.db, updates);
    return true;
  } catch (err) {
    c.log.warn({ err, baseId: base.id, chunkIds: items.map((it) => it.id) }, 'chunk re-embedding failed');
    return false;
  }
}
