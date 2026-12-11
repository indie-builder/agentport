import { mkdir, utimes } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { knowledgeContract } from '@agentport/contract/knowledge';
import * as C from '@agentport/core';
import type { Logger } from '@agentport/core/logger';
import { type CursorPage, type Database, repo, type schema } from '@agentport/db';
import {
  knowledgeEnqueueOptions,
  type KnowledgeJobPayload,
  type PermissionId,
  type ResourceAccessLevel,
} from '@agentport/shared';
import { implement } from '@orpc/server';

import type { Config } from '../../config.js';
import { authorizeResourceAccess, requireUser } from '../../http/access.js';
import { actorOf, type RequestContext } from '../../http/context.js';
import { PAYLOAD_TOO_LARGE_MESSAGE } from '../../http/errors.js';
import { collectPages, requireCursorPage } from '../../http/pagination.js';
import { getKnowledgeQueue } from '../../queue/producer.js';

export const os = implement(knowledgeContract).$context<RequestContext>();
export const VERSION_NOT_IN_DOCUMENT_MESSAGE = '版本不存在或不属于该文档';
export const CHUNK_OVERLAP_INVALID_MESSAGE = '分块重叠必须小于分块长度';

export type BaseRow = NonNullable<Awaited<ReturnType<typeof repo.knowledge.getBase>>>;
export type DocumentRow = typeof schema.knowledgeDocuments.$inferSelect;
export type VersionRow = typeof schema.knowledgeDocumentVersions.$inferSelect;
export type KnowledgeDeps = {
  db: Database;
  config: Config;
  log: Logger;
  requestId: string;
  actor: string;
  businessId: string;
};

export const depsOf = (c: RequestContext): KnowledgeDeps => ({
  db: c.db,
  config: c.config,
  log: c.log,
  requestId: c.requestId,
  actor: actorOf(c),
  businessId: requireUser(c).businessId,
});

const nfMsg = (w: string) => `${w}不存在，可能已被删除；请刷新后重试`;
export function notFound(w: string): never {
  C.fail('NOT_FOUND', nfMsg(w));
}
export function assertBodyBytes(v: string, limit: number) {
  if (Buffer.byteLength(v, 'utf8') > limit) C.fail('PAYLOAD_TOO_LARGE', PAYLOAD_TOO_LARGE_MESSAGE);
}
export const fileTitle = (f: string) => (basename(f).replace(/\.[^.]+$/, '') || f).slice(0, 300);
export const pageOf = <T, R>(page: CursorPage<T> | null, map: (x: T) => R) => {
  const v = requireCursorPage(page);
  return { items: v.items.map(map), nextCursor: v.nextCursor };
};
export const withCreated = <T extends { createdAt: Date }>({ createdAt, ...r }: T) => ({
  ...r,
  createdAt: createdAt.toISOString(),
});
export const withDates = <T extends { createdAt: Date; updatedAt: Date }>({ createdAt, updatedAt, ...r }: T) => ({
  ...r,
  createdAt: createdAt.toISOString(),
  updatedAt: updatedAt.toISOString(),
});
export function defined<T extends Record<string, unknown>>(obj: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
  return out as { [K in keyof T]?: Exclude<T[K], undefined> };
}
export const auditEntry = (
  d: KnowledgeDeps,
  action: string,
  target?: string,
  input?: unknown,
): repo.knowledge.KnowledgeAuditEntry => ({
  actor: d.actor,
  action,
  ...(target === undefined ? {} : { target }),
  ...(input === undefined ? {} : { input }),
  requestId: d.requestId,
});

export const writeAuditTx = (
  tx: Parameters<typeof repo.audit.writeAuditInTx>[0],
  d: KnowledgeDeps,
  action: string,
  target: string,
  input?: unknown,
) =>
  repo.audit.writeAuditInTx(tx, {
    actor: d.actor,
    action,
    target,
    ...(input === undefined ? {} : { input }),
    status: 'ok',
    requestId: d.requestId,
  });

const READ_PERMS = new Set<PermissionId>(['knowledge.read', 'knowledge.execute', 'knowledge.export']);
const levelOf = (p: PermissionId): ResourceAccessLevel => (READ_PERMS.has(p) ? 'read' : 'manage');

async function authBaseId(c: RequestContext, id: string, perm: PermissionId, msg: string) {
  const base = await repo.knowledge.getBase(c.db, id);
  if (!base) C.fail('NOT_FOUND', msg);
  await authorizeResourceAccess(
    c,
    perm,
    {
      kind: 'knowledge_base',
      resourceId: base.id,
      ownerBusinessId: base.ownerBusinessId,
      level: levelOf(perm),
    },
    msg,
  );
  return base;
}

export const authBase = (c: RequestContext, id: string, perm: PermissionId = 'knowledge.read') =>
  authBaseId(c, id, perm, nfMsg('知识库'));
const childAuth =
  <T extends { baseId: string }>(get: (db: Database, id: string) => Promise<T | null>, label: string) =>
  async (c: RequestContext, id: string, perm: PermissionId = 'knowledge.read') => {
    const row = await get(c.db, id);
    if (!row) notFound(label);
    await authBaseId(c, row.baseId, perm, nfMsg(label));
    return row;
  };

export const authDoc = childAuth(repo.knowledge.getDocument, '文档');
export const authChunk = childAuth(repo.knowledge.getChunk, '分块');
export const authFolder = childAuth(repo.knowledge.getFolder, '文件夹');
export const authTag = childAuth(repo.knowledge.getTag, '标签');
export const authSource = childAuth(repo.knowledge.getSource, '来源');
export const authWiki = childAuth(repo.knowledge.getWikiPage, 'Wiki 页面');

export async function authVer(c: RequestContext, id: string, perm: PermissionId = 'knowledge.read') {
  const version = await repo.knowledge.getVersion(c.db, id);
  const document = version ? await repo.knowledge.getDocument(c.db, version.documentId) : null;
  if (!version || !document) notFound('版本');
  await authBaseId(c, document.baseId, perm, nfMsg('版本'));
  return { version, document };
}

export async function authJob(c: RequestContext, id: string, perm: PermissionId = 'knowledge.read') {
  const job = await repo.knowledge.getJob(c.db, id);
  if (!job) notFound('任务');
  if (job.baseId === null) {
    if (!requireUser(c).grants.some((g) => g.permissionId === perm && g.scope === 'platform'))
      C.fail('NOT_FOUND', nfMsg('任务'));
    return job;
  }
  await authBaseId(c, job.baseId, perm, nfMsg('任务'));
  return job;
}

export const documentWire = (r: DocumentRow, tags: string[]) => {
  const {
    sourceId: _si,
    contentHash: _ch,
    metadata: _m,
    summary: _s,
    summaryStatus: _ss,
    summaryVersionId: _sv,
    summaryGeneratedAt: _sg,
    summaryError: _se,
    lastSyncedAt,
    ...rest
  } = r;
  return withDates({
    ...rest,
    ...C.visibleDocumentSummary(r),
    tags,
    lastSyncedAt: lastSyncedAt?.toISOString() ?? null,
  });
};

export const documentWithTags = async (d: KnowledgeDeps, row: DocumentRow) =>
  documentWire(row, (await repo.knowledge.getDocumentTagNames(d.db, [row.id])).get(row.id) ?? []);

export async function enqueueAfterCommit(log: Pick<Logger, 'warn'>, jobs: { id: string } | { id: string }[]) {
  const list = Array.isArray(jobs) ? jobs : [jobs];
  if (!list.length) return;
  try {
    const q = getKnowledgeQueue();
    if (list.length === 1 && list[0])
      await q.add('knowledge', { jobId: list[0].id }, knowledgeEnqueueOptions(list[0].id));
    else
      await q.addBulk(
        list.map((j) => ({
          name: 'knowledge',
          data: { jobId: j.id },
          opts: knowledgeEnqueueOptions(j.id),
        })),
      );
  } catch (err) {
    log.warn({ err, jobCount: list.length }, 'knowledge job enqueue failed; awaiting reconcile');
  }
}

export const createJob = (
  db: Parameters<typeof repo.knowledge.createJob>[0],
  i: {
    baseId: string | null;
    documentId: string | null;
    sourceId?: string | null;
    payload: KnowledgeJobPayload;
  },
) =>
  repo.knowledge.createJob(db, {
    type: i.payload.type,
    baseId: i.baseId,
    documentId: i.documentId,
    sourceId: i.sourceId ?? null,
    payload: i.payload,
  });

export async function enqueue(
  d: KnowledgeDeps,
  payload: KnowledgeJobPayload,
  refs: { baseId: string | null; documentId: string | null; sourceId?: string | null },
) {
  const job = await createJob(d.db, { ...refs, payload });
  await enqueueAfterCommit(d.log, job);
  return job;
}

export async function enqueueSourceSync(d: KnowledgeDeps, sourceId: string) {
  const created = await repo.knowledge.createSyncJob(d.db, sourceId);
  if (created.status === 'not_found') notFound('来源');
  if (created.status === 'not_active') C.fail('CONFLICT', '来源未启用，无法同步');
  if (created.status === 'in_progress') C.fail('CONFLICT', '该来源已有同步任务在进行中');
  await enqueueAfterCommit(d.log, created.job);
  return created;
}

export async function storeBlob(dir: string, data: Uint8Array) {
  const sha = C.sha256Hex(data);
  await C.writeKnowledgeBlob(dir, sha, data);
  return sha;
}

export async function touchOrStoreBlob(dir: string, sha: string, data: Uint8Array) {
  const target = C.knowledgeBlobPath(dir, sha);
  const now = new Date();
  try {
    await utimes(target, now, now);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    await C.writeKnowledgeBlob(dir, sha, data);
  }
}

export const collectChunks = (db: Database, versionId: string) =>
  collectPages((o) => repo.knowledge.listChunks(db, versionId, o));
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
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') C.fail('CONFLICT', `版本图片文件缺失：${img.name}`);
      throw err;
    }
  }
}

export async function assertFolderInBase(d: KnowledgeDeps, baseId: string, folderId: string | null) {
  if (!folderId) return;
  const f = await repo.knowledge.getFolder(d.db, folderId);
  if (!f || f.baseId !== baseId) C.fail('INVALID_INPUT', '文件夹不存在或属于其他知识库');
}

export async function requireBase(d: KnowledgeDeps, id: string, inactiveMsg?: string) {
  const base = await repo.knowledge.getBase(d.db, id);
  if (!base) notFound('知识库');
  if (inactiveMsg && base.status !== 'active') C.fail('CONFLICT', inactiveMsg);
  return base;
}
