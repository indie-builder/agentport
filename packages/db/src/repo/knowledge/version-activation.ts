import {
  AppError,
  DOCUMENT_VERSION_STALE_MESSAGE,
  KNOWLEDGE_DOCUMENT_NOT_FOUND_MESSAGE,
} from '@agentport/core';
import { knowledgeBaseSettingsSchema, knowledgeJobPayloadSchema } from '@agentport/shared';
import { and, eq } from 'drizzle-orm';
import type { Database, DbHandle, Transaction } from '../../client.js';
import {
  knowledgeBases,
  knowledgeDocuments,
  knowledgeDocumentVersions,
  knowledgeJobs,
  knowledgeSources,
  knowledgeWikiPages,
  knowledgeWikiVersions,
} from '../../schema.js';
import { firstOrNull, firstOrThrow, getById, getOneWhere } from '../crud.js';
import {
  type KnowledgeBaseRow,
  type KnowledgeDocumentRow,
  type KnowledgeVersionRow,
  lockById,
  lockWikiSourceScope,
  markWikiStaleByDocumentsTx,
  type SourceReadSnapshot,
  sourceScopeAllowsDocument,
  sourceSnapshotMatchesTx,
  usableSourceChunks,
} from './shared.js';
import {
  hasUnpublishedDraft,
  latestUnpublishedDraft,
  markVersionsPublishedTx,
  supersedeDraftVersionsTx,
} from './versions.js';

export interface PublishGuard {
  jobId: string;
  baseId: string;
  embeddingProfileId: string;
  imageProcessingJson: string;
  expectedCurrentVersionId: string | null;
  asrProfileId?: string | null | undefined;
  sourceSnapshot?: SourceReadSnapshot | undefined;
  isAborted?: (() => boolean) | undefined;
}

type VersionFailure = {
  ok: false;
  code: 'NOT_FOUND' | 'CONFLICT_STALE' | 'CONFLICT';
  message: string;
};
type VersionActivationResult = { ok: true; document: KnowledgeDocumentRow | null } | VersionFailure;

interface VersionActivationOptions {
  documentId: string;
  versionId: string;
  expectedCurrentVersionId?: string | null;
  forbidUnpublishedDraft?: boolean;
  guard?: PublishGuard;
  verifyWikiIndex: boolean;
  allowDisabledDocument: boolean;
  markWikiStale: boolean;
}

const reject = (code: VersionFailure['code'], message: string): VersionFailure => ({
  ok: false,
  code,
  message,
});

async function draftIndexJobAllowsVersionTx(
  tx: Transaction,
  document: Pick<KnowledgeDocumentRow, 'id' | 'baseId'>,
  version: KnowledgeVersionRow,
): Promise<boolean> {
  const jobId = version.metadata.indexingJobId;
  if (typeof jobId !== 'string' || jobId.length === 0) return false;
  const job = await getById(tx, knowledgeJobs, jobId);
  if (
    job?.type !== 'ingest' ||
    job.baseId !== document.baseId ||
    job.documentId !== document.id ||
    job.status !== 'succeeded'
  ) {
    return false;
  }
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
): Promise<VersionFailure | null> {
  const wikiTarget = await getById(tx, knowledgeDocumentVersions, versionId);
  if (wikiTarget?.documentId !== documentId) return reject('NOT_FOUND', '版本文档不属于该文档');
  if (wikiTarget.metadata?.publication === 'superseded')
    return reject('CONFLICT', '该版本已被新草稿取代');
  const { wikiPageId, wikiVersionId } = wikiTarget.metadata;
  if (typeof wikiPageId !== 'string' || typeof wikiVersionId !== 'string') {
    return reject('CONFLICT', 'Wiki 索引版本缺少关联页面信息');
  }
  if (preview.metadata.wikiPageId !== wikiPageId) {
    return reject('CONFLICT', 'Wiki 索引版本与文档所属页面不一致');
  }
  const wikiVersion = await getOneWhere(
    tx,
    knowledgeWikiVersions,
    and(eq(knowledgeWikiVersions.id, wikiVersionId), eq(knowledgeWikiVersions.pageId, wikiPageId)),
  );
  if (!wikiVersion) return reject('NOT_FOUND', 'Wiki 版本不存在');
  await lockWikiSourceScope(tx, preview.baseId, wikiVersion.sourceChunkIds);
  const page = await lockById(tx, knowledgeWikiPages, wikiPageId);
  if (
    !page ||
    page.baseId !== preview.baseId ||
    page.status !== 'published' ||
    page.currentVersionId !== wikiVersionId
  ) {
    return reject('CONFLICT', 'Wiki 页面当前已发布版本已变化');
  }
  return (await usableSourceChunks(tx, page, wikiVersion.sourceChunkIds)).unusable > 0
    ? reject('CONFLICT', 'Wiki 引用来源已失效')
    : null;
}

async function verifySourceSnapshotTx(
  tx: Transaction,
  sourceConnectionId: string | null,
  guard?: PublishGuard,
): Promise<VersionFailure | null> {
  if (sourceConnectionId) await lockById(tx, knowledgeSources, sourceConnectionId, 'share');
  if (guard?.sourceSnapshot) {
    if (sourceConnectionId !== guard.sourceSnapshot.sourceId) {
      return reject('CONFLICT', '文档来源连接与读取快照不一致');
    }
    if (!(await sourceSnapshotMatchesTx(tx, guard.sourceSnapshot))) {
      return reject('CONFLICT', '来源读取快照已失效');
    }
  } else if (guard && sourceConnectionId) {
    return reject('CONFLICT', '缺少来源读取快照');
  }
  return null;
}

async function verifyVersionTargetTx(
  tx: Transaction,
  document: KnowledgeDocumentRow,
  versionId: string,
): Promise<{ ok: true; version: KnowledgeVersionRow } | VersionFailure> {
  const version = await getById(tx, knowledgeDocumentVersions, versionId);
  if (version?.documentId !== document.id) return reject('NOT_FOUND', '版本文档不属于该文档');
  if (version.metadata.publication === 'superseded')
    return reject('CONFLICT', '该版本已被新草稿取代');
  if (version.metadata.publication === 'draft') {
    const latestDraft = await latestUnpublishedDraft(tx, document);
    if (latestDraft && version.version < latestDraft.version) {
      return reject('CONFLICT_STALE', '存在更新的草稿，请先发布或放弃后再切换');
    }
  }
  if (version.metadata.faqImport !== undefined && version.metadata.publication !== 'published') {
    return reject('CONFLICT', '该 FAQ 草稿尚未正式批发布，不能逐条上线');
  }
  if (
    version.metadata.publication === 'draft' &&
    version.metadata.faqImport === undefined &&
    !(await draftIndexJobAllowsVersionTx(tx, document, version))
  ) {
    return reject('CONFLICT', '草稿缺少本版本已成功的索引任务，不能发布');
  }
  return { ok: true, version };
}

async function verifyPublishGuardTx(
  tx: Transaction,
  document: KnowledgeDocumentRow,
  base: KnowledgeBaseRow,
  guard: PublishGuard,
): Promise<VersionFailure | null> {
  if (guard.asrProfileId !== undefined && (base.asrProfileId ?? null) !== guard.asrProfileId) {
    return reject('CONFLICT', 'ASR 配置已变化');
  }
  if (document.baseId !== guard.baseId) return reject('CONFLICT', '文档所属知识库不匹配');
  const job = await getById(tx, knowledgeJobs, guard.jobId);
  if (job?.status !== 'running') return reject('CONFLICT', '索引任务未处于运行状态');
  if (base.status !== 'active' || base.embeddingProfileId !== guard.embeddingProfileId) {
    return reject('CONFLICT', '知识库状态或 embedding 配置已变化');
  }
  if (
    JSON.stringify(knowledgeBaseSettingsSchema.parse(base.settings).imageProcessing) !==
    guard.imageProcessingJson
  ) {
    return reject('CONFLICT', '知识库图片处理配置已变化');
  }
  return guard.isAborted?.() ? reject('CONFLICT', '发布任务已取消') : null;
}

async function activateVersionTx(
  tx: Transaction,
  options: VersionActivationOptions,
): Promise<VersionActivationResult> {
  const { documentId, versionId, guard } = options;
  const preview = await getById(tx, knowledgeDocuments, documentId);
  if (!preview) return reject('NOT_FOUND', KNOWLEDGE_DOCUMENT_NOT_FOUND_MESSAGE);
  if (options.verifyWikiIndex && preview.contentKind === 'wiki') {
    const wikiFailure = await verifyWikiIndexTx(tx, documentId, versionId, preview);
    if (wikiFailure) return wikiFailure;
  }
  const snapshotFailure = await verifySourceSnapshotTx(tx, preview.sourceConnectionId, guard);
  if (snapshotFailure) return snapshotFailure;

  const document = await lockById(tx, knowledgeDocuments, documentId);
  if (!document) return reject('NOT_FOUND', KNOWLEDGE_DOCUMENT_NOT_FOUND_MESSAGE);
  if (
    !options.allowDisabledDocument &&
    (document.status === 'disabled' || document.disabledReason !== null)
  ) {
    return reject('CONFLICT', '文档已停用');
  }
  if (guard) {
    if (
      guard.sourceSnapshot &&
      (document.baseId !== guard.sourceSnapshot.baseId ||
        document.sourceConnectionId !== guard.sourceSnapshot.sourceId)
    ) {
      return reject('CONFLICT', '文档来源信息与读取快照不一致');
    }
    if (guard.isAborted?.()) return reject('CONFLICT', '发布任务已取消');
    if (document.currentVersionId !== guard.expectedCurrentVersionId) {
      return reject('CONFLICT_STALE', DOCUMENT_VERSION_STALE_MESSAGE);
    }
  }
  if (
    options.expectedCurrentVersionId !== undefined &&
    document.currentVersionId !== options.expectedCurrentVersionId
  ) {
    return reject('CONFLICT_STALE', DOCUMENT_VERSION_STALE_MESSAGE);
  }
  if (options.forbidUnpublishedDraft && (await hasUnpublishedDraft(tx, document))) {
    return reject('CONFLICT', '存在未发布的草稿');
  }

  const target = await verifyVersionTargetTx(tx, document, versionId);
  if (!target.ok) return target;
  const { version } = target;
  const base = await getById(tx, knowledgeBases, document.baseId);
  if (!base || base.embeddingProfileId !== version.embeddingProfileId) {
    return reject('CONFLICT', '版本来自不同的 embedding 模型空间，请重建后再回退');
  }
  if (!(await sourceScopeAllowsDocument(tx, document))) {
    return reject('CONFLICT', '来源权限已失效，不能切换到该版本');
  }
  if (guard) {
    const guardFailure = await verifyPublishGuardTx(tx, document, base, guard);
    if (guardFailure) return guardFailure;
  }

  await markVersionsPublishedTx(tx, [versionId]);
  if (version.metadata.publication === 'draft') {
    await supersedeDraftVersionsTx(tx, documentId, versionId);
  }
  const row = firstOrNull(
    await tx
      .update(knowledgeDocuments)
      .set({
        currentVersionId: versionId,
        contentHash: version.blobSha256,
        ...(options.allowDisabledDocument && document.status === 'disabled'
          ? {}
          : { status: 'ready' as const }),
        updatedAt: new Date(),
      })
      .where(eq(knowledgeDocuments.id, documentId))
      .returning(),
  );
  if (row && options.markWikiStale && document.currentVersionId !== versionId) {
    await markWikiStaleByDocumentsTx(tx, [documentId]);
  }
  return { ok: true, document: row };
}

export async function setCurrentVersion(
  db: DbHandle,
  documentId: string,
  versionId: string,
  guard?: PublishGuard,
  options?: { expectedCurrentVersionId: string | null; forbidUnpublishedDraft?: boolean },
): Promise<KnowledgeDocumentRow | null> {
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
): Promise<KnowledgeDocumentRow> {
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
  return firstOrThrow(
    [result.document].filter((d): d is KnowledgeDocumentRow => d !== null),
    'knowledge document update',
  );
}
