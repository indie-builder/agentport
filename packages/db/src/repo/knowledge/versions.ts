import {
  AppError,
  DOCUMENT_VERSION_STALE_MESSAGE,
  KNOWLEDGE_DOCUMENT_NOT_FOUND_MESSAGE,
} from '@agentport/core';
import { knowledgeBaseSettingsSchema, knowledgeJobPayloadSchema } from '@agentport/shared';
import { and, desc, eq, inArray, type SQL, sql } from 'drizzle-orm';
import type { Database, DbHandle, Transaction } from '../../client.js';
import { newId } from '../../id.js';
import * as s from '../../schema.js';
import * as c from '../crud.js';
import { keysetQueryPage } from '../pagination.js';
import {
  type KnowledgeBaseRow,
  type KnowledgeDocumentRow,
  type KnowledgeVersionRow,
  lockWikiSourceScope,
  markWikiStaleByDocumentsTx,
  type PageOptions,
  pageLimit,
  type SourceReadSnapshot,
  sourceScopeAllowsDocument,
  sourceSnapshotMatchesTx,
  usableSourceChunks,
} from './bases.js';

export type CreateVersionInput = Omit<
  typeof s.knowledgeDocumentVersions.$inferInsert,
  'id' | 'version' | 'createdAt'
> & { id?: string };

export async function latestUnpublishedDraft(
  db: DbHandle,
  document: { id: string; currentVersionId: string | null },
) {
  return (
    c.firstOrNull(
      await db
        .select({
          id: s.knowledgeDocumentVersions.id,
          version: s.knowledgeDocumentVersions.version,
        })
        .from(s.knowledgeDocumentVersions)
        .where(
          c.whereAll(
            eq(s.knowledgeDocumentVersions.documentId, document.id),
            sql`${s.knowledgeDocumentVersions.metadata} ->> 'publication' = 'draft'`,
            c.when(
              document.currentVersionId,
              () => sql`${s.knowledgeDocumentVersions.id} <> ${document.currentVersionId}`,
            ),
          ),
        )
        .orderBy(desc(s.knowledgeDocumentVersions.version))
        .limit(1),
    ) ?? undefined
  );
}

export const hasUnpublishedDraft = async (
  db: DbHandle,
  document: {
    id: string;
    sourceType: string;
    contentKind: string;
    currentVersionId: string | null;
  },
) => (await latestUnpublishedDraft(db, document)) !== undefined;

async function setDraftPublicationTx(
  tx: Transaction,
  publication: 'published' | 'superseded',
  where: SQL,
) {
  await tx
    .update(s.knowledgeDocumentVersions)
    .set({
      metadata: sql`${s.knowledgeDocumentVersions.metadata} || ${JSON.stringify({ publication })}::jsonb`,
    })
    .where(and(sql`${s.knowledgeDocumentVersions.metadata} ->> 'publication' = 'draft'`, where));
}

export const supersedeDraftVersionsTx = (
  tx: Transaction,
  documentId: string,
  keepVersionId: string,
) =>
  setDraftPublicationTx(
    tx,
    'superseded',
    and(
      eq(s.knowledgeDocumentVersions.documentId, documentId),
      sql`${s.knowledgeDocumentVersions.id} <> ${keepVersionId}`,
    ) as SQL,
  );

export async function markVersionsPublishedTx(tx: Transaction, versionIds: string[]) {
  if (versionIds.length > 0)
    await setDraftPublicationTx(
      tx,
      'published',
      inArray(s.knowledgeDocumentVersions.id, versionIds),
    );
}

export function createVersion(db: DbHandle, input: CreateVersionInput) {
  const { id, ...rest } = input;
  return c.insertRow(
    db,
    s.knowledgeDocumentVersions,
    {
      id: id ?? newId('knowledgeVersion'),
      version: sql`(select coalesce(max(${s.knowledgeDocumentVersions.version}), 0) + 1 from ${s.knowledgeDocumentVersions} where ${s.knowledgeDocumentVersions.documentId} = ${input.documentId})`,
      ...rest,
    },
    'knowledge version',
  );
}

export const getVersion = (db: Database, id: string) =>
  c.getById(db, s.knowledgeDocumentVersions, id);

export async function getVersionsByIds(db: Database, ids: string[]) {
  return ids.length === 0
    ? new Map<string, KnowledgeVersionRow>()
    : c.indexBy(
        await c.listWhere(
          db,
          s.knowledgeDocumentVersions,
          inArray(s.knowledgeDocumentVersions.id, ids),
        ),
        (row) => row.id,
      );
}

export const listVersions = (db: Database, documentId: string, options: PageOptions = {}) =>
  keysetQueryPage(db, {
    table: s.knowledgeDocumentVersions,
    cursor: options.cursor,
    limit: pageLimit(options),
    where: [eq(s.knowledgeDocumentVersions.documentId, documentId)],
  });

export async function listDocumentVersions(
  db: Database,
  documentId: string,
  options: PageOptions = {},
) {
  const [document, page] = await Promise.all([
    c.getById(db, s.knowledgeDocuments, documentId),
    listVersions(db, documentId, options),
  ]);
  if (page === null) return null;
  const currentVersionId = document?.currentVersionId ?? null;
  return {
    items: page.items.map((row) => ({ ...row, isCurrent: row.id === currentVersionId })),
    nextCursor: page.nextCursor,
  };
}

interface PublishGuard {
  jobId: string;
  baseId: string;
  embeddingProfileId: string;
  imageProcessingJson: string;
  expectedCurrentVersionId: string | null;
  asrProfileId?: string | null | undefined;
  sourceSnapshot?: SourceReadSnapshot | undefined;
  isAborted?: (() => boolean) | undefined;
}
const reject = (code: 'NOT_FOUND' | 'CONFLICT_STALE' | 'CONFLICT', message: string) => ({
  ok: false as const,
  code,
  message,
});

async function draftIndexJobAllowsVersionTx(
  tx: Transaction,
  document: Pick<KnowledgeDocumentRow, 'id' | 'baseId'>,
  version: KnowledgeVersionRow,
) {
  const jobId = version.metadata.indexingJobId;
  if (typeof jobId !== 'string' || jobId.length === 0) return false;
  const job = await c.getById(tx, s.knowledgeJobs, jobId);
  if (
    job?.type !== 'ingest' ||
    job.baseId !== document.baseId ||
    job.documentId !== document.id ||
    job.status !== 'succeeded'
  )
    return false;
  const parsed = knowledgeJobPayloadSchema.safeParse(job.payload);
  if (!parsed.success || parsed.data.type !== 'ingest') return false;
  const { documentId, publish, input } = parsed.data;
  return (
    documentId === document.id &&
    publish === 'draft' &&
    input !== undefined &&
    input.blobSha256 === version.blobSha256 &&
    input.filename === version.originalFilename &&
    input.mimeType === version.mimeType &&
    input.expectedCurrentVersionId === (version.parentVersionId ?? null)
  );
}

async function verifyWikiIndexTx(
  tx: Transaction,
  documentId: string,
  versionId: string,
  preview: Pick<KnowledgeDocumentRow, 'baseId' | 'metadata'>,
) {
  const wikiTarget = await c.getById(tx, s.knowledgeDocumentVersions, versionId);
  if (wikiTarget?.documentId !== documentId) return reject('NOT_FOUND', '版本文档不属于该文档');
  if (wikiTarget.metadata?.publication === 'superseded')
    return reject('CONFLICT', '该版本已被新草稿取代');
  const { wikiPageId, wikiVersionId } = wikiTarget.metadata;
  if (typeof wikiPageId !== 'string' || typeof wikiVersionId !== 'string')
    return reject('CONFLICT', 'Wiki 索引版本缺少关联页面信息');
  if (preview.metadata.wikiPageId !== wikiPageId)
    return reject('CONFLICT', 'Wiki 索引版本与文档所属页面不一致');
  const wikiVersion = await c.getOneWhere(
    tx,
    s.knowledgeWikiVersions,
    and(
      eq(s.knowledgeWikiVersions.id, wikiVersionId),
      eq(s.knowledgeWikiVersions.pageId, wikiPageId),
    ),
  );
  if (!wikiVersion) return reject('NOT_FOUND', 'Wiki 版本不存在');
  await lockWikiSourceScope(tx, preview.baseId, wikiVersion.sourceChunkIds);
  const page = await c.lockById(tx, s.knowledgeWikiPages, wikiPageId);
  if (
    !page ||
    page.baseId !== preview.baseId ||
    page.status !== 'published' ||
    page.currentVersionId !== wikiVersionId
  )
    return reject('CONFLICT', 'Wiki 页面当前已发布版本已变化');
  return (await usableSourceChunks(tx, page, wikiVersion.sourceChunkIds)).unusable > 0
    ? reject('CONFLICT', 'Wiki 引用来源已失效')
    : null;
}

async function verifySourceSnapshotTx(
  tx: Transaction,
  sourceConnectionId: string | null,
  guard?: PublishGuard,
) {
  if (sourceConnectionId) await c.lockById(tx, s.knowledgeSources, sourceConnectionId, 'share');
  if (guard?.sourceSnapshot) {
    if (sourceConnectionId !== guard.sourceSnapshot.sourceId)
      return reject('CONFLICT', '文档来源连接与读取快照不一致');
    if (!(await sourceSnapshotMatchesTx(tx, guard.sourceSnapshot)))
      return reject('CONFLICT', '来源读取快照已失效');
  } else if (guard && sourceConnectionId) {
    return reject('CONFLICT', '缺少来源读取快照');
  }
  return null;
}

async function verifyVersionTargetTx(
  tx: Transaction,
  document: KnowledgeDocumentRow,
  versionId: string,
) {
  const version = await c.getById(tx, s.knowledgeDocumentVersions, versionId);
  if (version?.documentId !== document.id) return reject('NOT_FOUND', '版本文档不属于该文档');
  if (version.metadata.publication === 'superseded')
    return reject('CONFLICT', '该版本已被新草稿取代');
  if (version.metadata.publication === 'draft') {
    const latestDraft = await latestUnpublishedDraft(tx, document);
    if (latestDraft && version.version < latestDraft.version)
      return reject('CONFLICT_STALE', '存在更新的草稿，请先发布或放弃后再切换');
  }
  if (version.metadata.faqImport !== undefined && version.metadata.publication !== 'published')
    return reject('CONFLICT', '该 FAQ 草稿尚未正式批发布，不能逐条上线');
  if (
    version.metadata.publication === 'draft' &&
    version.metadata.faqImport === undefined &&
    !(await draftIndexJobAllowsVersionTx(tx, document, version))
  )
    return reject('CONFLICT', '草稿缺少本版本已成功的索引任务，不能发布');
  return { ok: true as const, version };
}

async function verifyPublishGuardTx(
  tx: Transaction,
  document: KnowledgeDocumentRow,
  base: KnowledgeBaseRow,
  guard: PublishGuard,
) {
  if (guard.asrProfileId !== undefined && (base.asrProfileId ?? null) !== guard.asrProfileId)
    return reject('CONFLICT', 'ASR 配置已变化');
  if (document.baseId !== guard.baseId) return reject('CONFLICT', '文档所属知识库不匹配');
  const job = await c.getById(tx, s.knowledgeJobs, guard.jobId);
  if (job?.status !== 'running') return reject('CONFLICT', '索引任务未处于运行状态');
  if (base.status !== 'active' || base.embeddingProfileId !== guard.embeddingProfileId)
    return reject('CONFLICT', '知识库状态或 embedding 配置已变化');
  if (
    JSON.stringify(knowledgeBaseSettingsSchema.parse(base.settings).imageProcessing) !==
    guard.imageProcessingJson
  )
    return reject('CONFLICT', '知识库图片处理配置已变化');
  return guard.isAborted?.() ? reject('CONFLICT', '发布任务已取消') : null;
}

async function activateVersionTx(
  tx: Transaction,
  options: {
    documentId: string;
    versionId: string;
    expectedCurrentVersionId?: string | null;
    forbidUnpublishedDraft?: boolean;
    guard?: PublishGuard;
    verifyWikiIndex: boolean;
    allowDisabledDocument: boolean;
    markWikiStale: boolean;
  },
) {
  const { documentId, versionId, guard } = options;
  const preview = await c.getById(tx, s.knowledgeDocuments, documentId);
  if (!preview) return reject('NOT_FOUND', KNOWLEDGE_DOCUMENT_NOT_FOUND_MESSAGE);
  if (options.verifyWikiIndex && preview.contentKind === 'wiki') {
    const wikiFailure = await verifyWikiIndexTx(tx, documentId, versionId, preview);
    if (wikiFailure) return wikiFailure;
  }
  const snapshotFailure = await verifySourceSnapshotTx(tx, preview.sourceConnectionId, guard);
  if (snapshotFailure) return snapshotFailure;
  const document = await c.lockById(tx, s.knowledgeDocuments, documentId);
  if (!document) return reject('NOT_FOUND', KNOWLEDGE_DOCUMENT_NOT_FOUND_MESSAGE);
  if (
    !options.allowDisabledDocument &&
    (document.status === 'disabled' || document.disabledReason !== null)
  )
    return reject('CONFLICT', '文档已停用');
  if (guard) {
    if (
      guard.sourceSnapshot &&
      (document.baseId !== guard.sourceSnapshot.baseId ||
        document.sourceConnectionId !== guard.sourceSnapshot.sourceId)
    )
      return reject('CONFLICT', '文档来源信息与读取快照不一致');
    if (guard.isAborted?.()) return reject('CONFLICT', '发布任务已取消');
    if (document.currentVersionId !== guard.expectedCurrentVersionId)
      return reject('CONFLICT_STALE', DOCUMENT_VERSION_STALE_MESSAGE);
  }
  if (
    options.expectedCurrentVersionId !== undefined &&
    document.currentVersionId !== options.expectedCurrentVersionId
  )
    return reject('CONFLICT_STALE', DOCUMENT_VERSION_STALE_MESSAGE);
  if (options.forbidUnpublishedDraft && (await hasUnpublishedDraft(tx, document)))
    return reject('CONFLICT', '存在未发布的草稿');
  const target = await verifyVersionTargetTx(tx, document, versionId);
  if (!target.ok) return target;
  const { version } = target;
  const base = await c.getById(tx, s.knowledgeBases, document.baseId);
  if (!base || base.embeddingProfileId !== version.embeddingProfileId)
    return reject('CONFLICT', '版本来自不同的 embedding 模型空间，请重建后再回退');
  if (!(await sourceScopeAllowsDocument(tx, document)))
    return reject('CONFLICT', '来源权限已失效，不能切换到该版本');
  if (guard) {
    const guardFailure = await verifyPublishGuardTx(tx, document, base, guard);
    if (guardFailure) return guardFailure;
  }
  await markVersionsPublishedTx(tx, [versionId]);
  if (version.metadata.publication === 'draft')
    await supersedeDraftVersionsTx(tx, documentId, versionId);
  const row = await c.updateById(tx, s.knowledgeDocuments, documentId, {
    currentVersionId: versionId,
    contentHash: version.blobSha256,
    ...(options.allowDisabledDocument && document.status === 'disabled'
      ? {}
      : { status: 'ready' as const }),
    updatedAt: new Date(),
  });
  if (row && options.markWikiStale && document.currentVersionId !== versionId)
    await markWikiStaleByDocumentsTx(tx, [documentId]);
  return { ok: true as const, document: row };
}

export async function setCurrentVersion(
  db: DbHandle,
  documentId: string,
  versionId: string,
  guard?: PublishGuard,
  options?: { expectedCurrentVersionId: string | null; forbidUnpublishedDraft?: boolean },
) {
  const result = await db.transaction((tx) =>
    activateVersionTx(tx, {
      documentId,
      versionId,
      ...(options ?? {}),
      ...(guard !== undefined ? { guard } : {}),
      verifyWikiIndex: true,
      allowDisabledDocument: false,
      markWikiStale: false,
    }),
  );
  return result.ok ? result.document : null;
}

export async function activateDocumentVersion(
  db: Database,
  input: { documentId: string; versionId: string; expectedVersionId: string | null },
) {
  const result = await db.transaction((tx) =>
    activateVersionTx(tx, {
      documentId: input.documentId,
      versionId: input.versionId,
      expectedCurrentVersionId: input.expectedVersionId,
      verifyWikiIndex: false,
      allowDisabledDocument: true,
      markWikiStale: true,
    }),
  );
  if (!result.ok) throw new AppError(result.code, result.message);
  return c.firstOrThrow(
    [result.document].filter((d): d is KnowledgeDocumentRow => d !== null),
    'knowledge document update',
  );
}
