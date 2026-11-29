import { mkdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { KnowledgeContract } from '@agentport/contract/knowledge';
import * as core from '@agentport/core';
import { type Database, repo, type schema } from '@agentport/db';
import * as sp from '@agentport/shared';
import type { ContractProcedure, InferSchemaOutput } from '@orpc/contract';
import type { Logger } from 'pino';
import type { Config } from '../../config.js';
import { authorizeResourceAccess, requireUser } from '../../http/access.js';
import { actorOf, type RequestContext } from '../../http/context.js';
import { PAYLOAD_TOO_LARGE_MESSAGE } from '../../http/errors.js';
import { collectPages } from '../../http/pagination.js';
import { getKnowledgeQueue } from '../../queue/producer.js';

export const VERSION_NOT_IN_DOCUMENT_MESSAGE = '版本不存在或不属于该文档';
export const CHUNK_OVERLAP_INVALID_MESSAGE = '分块重叠必须小于分块长度';
export const FAQ_DISABLED_BASE_MESSAGE = '知识库已禁用，启用后再编辑 FAQ';
export const VERSION_PUBLISH_REQUIRED_MESSAGE = '发布需要 versionId 与 expectedVersionId';
export const DOCUMENT_NOT_IN_BASE_MESSAGE = '文档不属于该知识库';
export const FAQ_NOT_IN_BASE_MESSAGE = 'FAQ 不存在或不属于该知识库';
export const BATCH_ITEM_FAILED_MESSAGE = '操作失败';

type ProcIn<T> =
  T extends ContractProcedure<infer I, infer _O, infer _E, infer _M>
    ? InferSchemaOutput<I>
    : { [K in keyof T]: ProcIn<T[K]> };
export type KIn = ProcIn<KnowledgeContract>;

type OptK<T> = { [K in keyof T]-?: undefined extends T[K] ? K : never }[keyof T];
type StripUndef<T> = Omit<T, OptK<T>> & { [K in OptK<T>]?: Exclude<T[K], undefined> };
export const compactPatch = <T extends Record<string, unknown>>(obj: T): StripUndef<T> =>
  Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as StripUndef<T>;

export const omitKeys = <T extends object, K extends readonly (keyof T)[]>(
  obj: T,
  ...keys: K
): Omit<T, K[number]> => {
  const drop = new Set<string>(keys as readonly string[]);
  return Object.fromEntries(Object.entries(obj).filter(([k]) => !drop.has(k))) as Omit<
    T,
    K[number]
  >;
};

type Iso<T> = {
  [K in keyof T]: T[K] extends Date ? string : T[K] extends Date | null ? string | null : T[K];
};
export const isoDates = <T extends object>(row: T): Iso<T> =>
  Object.fromEntries(
    Object.entries(row).map(([k, v]) => [k, v instanceof Date ? v.toISOString() : v]),
  ) as Iso<T>;

export type KnowledgeDeps = {
  db: Database;
  config: Config;
  log: Logger;
  requestId: string;
  actor: string;
  businessId: string;
};
export type DocumentRow = typeof schema.knowledgeDocuments.$inferSelect;
export type VersionRow = typeof schema.knowledgeDocumentVersions.$inferSelect;
export type BaseRow = NonNullable<Awaited<ReturnType<typeof repo.knowledge.getBase>>>;
type ChunkSummaryRow = NonNullable<
  Awaited<ReturnType<typeof repo.knowledge.listChunkSummaries>>
>['items'][number];

const rk = repo.knowledge;
type Ctx = RequestContext;
type Perm = sp.PermissionId;
type Lvl = sp.ResourceAccessLevel;

export const depsOf = (c: Ctx): KnowledgeDeps => ({
  db: c.db,
  config: c.config,
  log: c.log,
  requestId: c.requestId,
  actor: actorOf(c),
  businessId: requireUser(c).businessId,
});

const missingMsg = (what: string) => `${what}不存在，可能已被删除；请刷新后重试`;
export function notFound(what: string): never {
  core.fail('NOT_FOUND', missingMsg(what));
}
export function assertBodyBytes(value: string, limit: number) {
  if (Buffer.byteLength(value, 'utf8') > limit)
    core.fail('PAYLOAD_TOO_LARGE', PAYLOAD_TOO_LARGE_MESSAGE);
}
export const auditKnowledge = (
  deps: KnowledgeDeps,
  action: string,
  target: string,
  input?: unknown,
) =>
  repo.audit.writeAudit(deps.db, deps.log, {
    actor: deps.actor,
    action,
    target,
    ...(input === undefined ? {} : { input }),
    status: 'ok',
    requestId: deps.requestId,
  });

async function authBaseId(c: Ctx, baseId: string, p: Perm, l: Lvl, message: string) {
  const base = await rk.getBase(c.db, baseId);
  if (!base) core.fail('NOT_FOUND', message);
  const res = {
    kind: 'knowledge_base' as const,
    resourceId: base.id,
    ownerBusinessId: base.ownerBusinessId,
    level: l,
  };
  await authorizeResourceAccess(c, p, res, message);
  return base;
}

async function authChild<T extends { baseId: string }>(
  c: Ctx,
  load: Promise<T | null | undefined>,
  what: string,
  p: Perm,
  l: Lvl,
) {
  const row = await load;
  if (!row) notFound(what);
  await authBaseId(c, row.baseId, p, l, missingMsg(what));
  return row;
}

export const authorizeBase = (c: Ctx, id: string, p: Perm, l: Lvl) =>
  authBaseId(c, id, p, l, missingMsg('知识库'));
export const authorizeDocument = (c: Ctx, id: string, p: Perm, l: Lvl) =>
  authChild(c, rk.getDocument(c.db, id), '文档', p, l);
export const authorizeChunk = (c: Ctx, id: string, p: Perm, l: Lvl) =>
  authChild(c, rk.getChunk(c.db, id), '分块', p, l);
export const authorizeFolder = (c: Ctx, id: string, p: Perm, l: Lvl) =>
  authChild(c, rk.getFolder(c.db, id), '文件夹', p, l);
export const authorizeTag = (c: Ctx, id: string, p: Perm, l: Lvl) =>
  authChild(c, rk.getTag(c.db, id), '标签', p, l);
export const authorizeSource = (c: Ctx, id: string, p: Perm, l: Lvl) =>
  authChild(c, rk.getSource(c.db, id), '来源', p, l);
export const authorizeWikiPage = (c: Ctx, id: string, p: Perm, l: Lvl) =>
  authChild(c, rk.getWikiPage(c.db, id), 'Wiki 页面', p, l);

export async function authorizeVersion(c: Ctx, versionId: string, p: Perm, l: Lvl) {
  const version = await rk.getVersion(c.db, versionId);
  const document = version ? await rk.getDocument(c.db, version.documentId) : null;
  if (!version || !document) notFound('版本');
  await authBaseId(c, document.baseId, p, l, missingMsg('版本'));
  return { version, document };
}

export async function authorizeJob(c: Ctx, jobId: string, p: Perm, l: Lvl) {
  const job = await rk.getJob(c.db, jobId);
  if (!job) notFound('任务');
  if (job.baseId === null) {
    if (!requireUser(c).grants.some((g) => g.permissionId === p && g.scope === 'platform'))
      core.fail('NOT_FOUND', missingMsg('任务'));
    return job;
  }
  await authBaseId(c, job.baseId, p, l, missingMsg('任务'));
  return job;
}

const DOC_DROP = [
  'sourceId',
  'contentHash',
  'metadata',
  'summary',
  'summaryStatus',
  'summaryVersionId',
  'summaryGeneratedAt',
  'summaryError',
] as const;

export const documentWire = (r: DocumentRow, tags: string[]) =>
  isoDates({ ...omitKeys(r, ...DOC_DROP), ...core.visibleDocumentSummary(r), tags });
export const toBase = ({ ownerBusinessId: _, ...rest }: BaseRow) => isoDates(rest);
export const toChunk = ({ tokenCount: _, ...rest }: ChunkSummaryRow) => rest;
export const toWikiPage = isoDates<typeof schema.knowledgeWikiPages.$inferSelect>;
export const toWikiVersion = isoDates<typeof schema.knowledgeWikiVersions.$inferSelect>;
export const toDocumentVersion = (r: VersionRow, curId: string | null) =>
  isoDates({
    ...omitKeys(r, 'blobSha256', 'markdownSha256', 'embeddingProfileId', 'pageMap', 'images'),
    isCurrent: r.id === curId,
  });
export const toVersionDetails = (r: VersionRow) =>
  isoDates({
    ...omitKeys(
      r,
      'blobSha256',
      'markdownSha256',
      'embeddingProfileId',
      'faq',
      'metadata',
      'origin',
      'parentVersionId',
    ),
    pageMap: r.pageMap as Array<Record<string, unknown>>,
  });
export const toFaqDocument = (r: DocumentRow, tags: string[]) =>
  isoDates({
    ...omitKeys(
      r,
      ...DOC_DROP,
      'sourceType',
      'sourceUrl',
      'sourcePath',
      'mimeType',
      'sizeBytes',
      'sourceConnectionId',
      'lastSyncedAt',
    ),
    tags,
  });
export const toFaqVersion = (r: VersionRow, isCurrent: boolean) =>
  isoDates({
    ...omitKeys(
      r,
      'blobSha256',
      'markdownSha256',
      'originalFilename',
      'mimeType',
      'sizeBytes',
      'sourceRevision',
      'parseStatus',
      'pageMap',
      'images',
      'embeddingProfileId',
    ),
    isCurrent,
  });

export async function enqueueKnowledgeJobs(log: Logger, jobs: Array<{ id: string }>) {
  if (!jobs.length) return;
  try {
    const q = getKnowledgeQueue();
    if (jobs.length === 1 && jobs[0])
      await q.add('knowledge', { jobId: jobs[0].id }, sp.knowledgeEnqueueOptions(jobs[0].id));
    else
      await q.addBulk(
        jobs.map((j) => ({
          name: 'knowledge',
          data: { jobId: j.id },
          opts: sp.knowledgeEnqueueOptions(j.id),
        })),
      );
  } catch (err) {
    log.warn({ err, jobCount: jobs.length }, 'knowledge jobs enqueue failed; awaiting reconcile');
  }
}

export const createJob = (
  db: Parameters<typeof rk.createJob>[0],
  input: {
    baseId: string | null;
    documentId: string | null;
    sourceId?: string | null;
    payload: sp.KnowledgeJobPayload;
  },
) =>
  rk.createJob(db, {
    type: input.payload.type,
    baseId: input.baseId,
    documentId: input.documentId,
    sourceId: input.sourceId ?? null,
    payload: input.payload,
  });

export async function storeBlob(knowledgeDir: string, data: Uint8Array) {
  const sha = core.sha256Hex(data);
  await core.writeKnowledgeBlob(knowledgeDir, sha, data);
  return sha;
}

export async function enqueue(
  deps: KnowledgeDeps,
  payload: sp.KnowledgeJobPayload,
  refs: { baseId: string | null; documentId: string | null; sourceId?: string | null },
) {
  const job = await createJob(deps.db, { ...refs, payload });
  await enqueueKnowledgeJobs(deps.log, [job]);
  return job;
}

export async function enqueueSourceSync(deps: KnowledgeDeps, sourceId: string) {
  const created = await rk.createSyncJob(deps.db, sourceId);
  if (created.status === 'not_found') notFound('来源');
  if (created.status === 'not_active') core.fail('CONFLICT', '来源未启用，无法同步');
  if (created.status === 'in_progress') core.fail('CONFLICT', '该来源已有同步任务在进行中');
  await enqueueKnowledgeJobs(deps.log, [created.job]);
  return created;
}

export const fileTitle = (filename: string) => {
  const stripped =
    filename
      .split('/')
      .at(-1)
      ?.replace(/\.[^.]+$/, '') ?? '';
  return (stripped.length > 0 ? stripped : filename).slice(0, 300);
};

export const collectChunks = (db: Database, versionId: string) =>
  collectPages((o) => rk.listChunks(db, versionId, o));

export async function assertFolderInBase(
  deps: KnowledgeDeps,
  baseId: string,
  folderId: string | null,
) {
  if (!folderId) return;
  const folder = await rk.getFolder(deps.db, folderId);
  if (!folder || folder.baseId !== baseId)
    core.fail('INVALID_INPUT', '文件夹不存在或属于其他知识库');
}

export async function requireActiveBase(deps: KnowledgeDeps, id: string, disabledMessage: string) {
  const base = await rk.getBase(deps.db, id);
  if (!base) notFound('知识库');
  if (base.status !== 'active') core.fail('CONFLICT', disabledMessage);
  return base;
}

export async function assignDocumentTags(
  db: Database,
  baseId: string,
  docId: string,
  tags: string[],
) {
  const tagIds = tags.length ? (await rk.upsertTags(db, baseId, tags)).map((t) => t.id) : [];
  await rk.setDocumentTags(db, docId, tagIds);
}

export async function stageVersionFiles(
  knowledgeDir: string,
  documentId: string,
  versionId: string,
  markdown: string,
  source?: { documentId: string; versionId: string; images: Array<{ name: string }> },
) {
  const dir = core.knowledgeVersionDir(knowledgeDir, documentId, versionId);
  try {
    await mkdir(dir, { recursive: true });
    await Bun.write(
      core.knowledgeVersionMarkdownPath(knowledgeDir, documentId, versionId),
      markdown,
    );
    if (source?.images.length) {
      const srcDir = core.knowledgeVersionImagesDir(
        knowledgeDir,
        source.documentId,
        source.versionId,
      );
      const dstDir = core.knowledgeVersionImagesDir(knowledgeDir, documentId, versionId);
      await mkdir(dstDir, { recursive: true });
      for (const img of source.images) {
        try {
          await Bun.write(join(dstDir, img.name), Bun.file(join(srcDir, img.name)));
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT')
            core.fail('CONFLICT', `版本图片文件缺失：${img.name}`);
          throw err;
        }
      }
    }
    return dir;
  } catch (err) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
}

export async function discardUncommittedVersion(db: Database, dir: string, versionId: string) {
  try {
    if (await rk.getVersion(db, versionId)) return;
  } catch {
    return;
  }
  await rm(dir, { recursive: true, force: true }).catch(() => undefined);
}

export async function stageFaqVersionFiles(
  deps: KnowledgeDeps,
  documentId: string,
  versionId: string,
  faq: sp.KnowledgeFaq,
) {
  const markdown = [`# ${faq.question}`, ...faq.answers.filter((a) => a.trim().length > 0)].join(
    '\n\n',
  );
  const faqJson = JSON.stringify(faq, null, 2);
  const mdPath = core.knowledgeVersionMarkdownPath(
    deps.config.KNOWLEDGE_DIR,
    documentId,
    versionId,
  );
  const blobSha = await storeBlob(deps.config.KNOWLEDGE_DIR, Buffer.from(faqJson, 'utf8'));
  await mkdir(dirname(mdPath), { recursive: true });
  await Bun.write(mdPath, markdown);
  return {
    blobSha,
    markdownSha256: core.sha256Hex(markdown),
    sizeBytes: Buffer.byteLength(faqJson, 'utf8'),
  };
}

export async function enqueueChunkReindex(deps: KnowledgeDeps, baseId: string, documentId: string) {
  const payload: sp.KnowledgeJobPayload = {
    type: 'reindex',
    baseId,
    documentIds: [documentId],
    chunksOnly: true,
    confirmOverwriteManualChunks: false,
  };
  return (await enqueue(deps, payload, { baseId, documentId })).id;
}
