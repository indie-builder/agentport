import { readFile } from 'node:fs/promises';
import { knowledgeBlobPath, knowledgeVersionImagePath } from '@agentport/core';
import { repo } from '@agentport/db';
import { knowledgeBaseSettingsSchema, knowledgeImageChunkMetadataSchema } from '@agentport/shared';
import { embedAll, embeddingClient } from './embedding.js';
import {
  checkAborted,
  isRetryableKnowledgeError,
  KnowledgeCancelled,
  KnowledgeProfileMismatch,
} from './errors.js';
import { rebuildFaqDocument } from './faq.js';
import { ingestContent } from './ingest.js';
import {
  filenameOf,
  hasManualEdits,
  type KnowledgeDeps,
  type KnowledgeDocumentRow,
  type KnowledgeJobRow,
  LIST_PAGE_SIZE,
  listAllPages,
  originOf,
  requirePayload,
  setStep,
  settleDocumentStatus,
} from './types.js';

async function reembedMissing(
  deps: KnowledgeDeps,
  document: KnowledgeDocumentRow,
  signal: AbortSignal,
): Promise<void> {
  const versionId = document.currentVersionId;
  if (!versionId) throw new Error('文档没有当前版本');
  const base = await repo.knowledge.getBase(deps.db, document.baseId);
  if (!base) throw new Error('知识库不存在');
  const version = await repo.knowledge.getVersion(deps.db, versionId);
  if (!version) throw new Error('文档当前版本不存在');
  if (version.embeddingProfileId !== base.embeddingProfileId) {
    throw new KnowledgeProfileMismatch(
      '当前版本使用的 embedding profile 与知识库不一致，请完整重建该文档',
    );
  }
  const client = await embeddingClient(deps, base.embeddingProfileId);
  const chunks = await listAllPages((cursor) =>
    repo.knowledge.listChunks(deps.db, versionId, { limit: LIST_PAGE_SIZE, cursor }),
  );
  const imageProcessing = knowledgeBaseSettingsSchema.parse(base.settings).imageProcessing;
  const roleOf = (chunk: (typeof chunks)[number]) => {
    const image = knowledgeImageChunkMetadataSchema.safeParse(chunk.metadata);
    return image.success ? image.data : null;
  };
  const candidates = chunks.filter(
    (chunk) =>
      chunk.embedding === null &&
      chunk.indexRole !== 'parent' &&
      (imageProcessing.enabled || !roleOf(chunk)),
  );
  const textLike = candidates.filter((chunk) => roleOf(chunk)?.imageRole !== 'vector');
  const vectors = await embedAll(
    client,
    textLike.map((chunk) => chunk.content),
    signal,
  );
  for (const [index, chunk] of textLike.entries()) {
    checkAborted(signal);
    await repo.knowledge.patchChunk(deps.db, chunk.id, { embedding: vectors[index] ?? null });
  }

  const vectorChunks = candidates.flatMap((chunk) => {
    const image = roleOf(chunk);
    return image?.imageRole === 'vector' ? [{ chunk, image: image.image }] : [];
  });
  if (vectorChunks.length === 0) return;
  if (!client.imageVectors) {
    throw new Error('当前 embedding profile 不支持图片向量，无法补齐 vector 分块');
  }
  const whitelist = new Map((version.images ?? []).map((image) => [image.name, image.mimeType]));
  for (const { chunk, image } of vectorChunks) {
    checkAborted(signal);
    const mimeType = whitelist.get(image.name);
    if (!mimeType) throw new Error(`图片 ${image.name} 不在版本清单中`);
    const data = await readFile(
      knowledgeVersionImagePath(deps.knowledgeDir, document.id, versionId, image.name),
    ).catch(() => null);
    if (!data) throw new Error(`图片 ${image.name} 的文件缺失`);
    const embedding = await client.embedImage(
      { mimeType, dataBase64: data.toString('base64') },
      signal,
    );
    await repo.knowledge.patchChunk(deps.db, chunk.id, { embedding });
  }
}

async function reindexSkipReason(
  deps: KnowledgeDeps,
  document: KnowledgeDocumentRow,
  confirmOverwriteManualChunks: boolean,
): Promise<string | null> {
  if (document.status === 'disabled' || document.disabledReason !== null) {
    return 'reindex skipped disabled document';
  }
  if (await repo.knowledge.hasUnpublishedDraft(deps.db, document)) {
    return 'reindex skipped: unpublished draft requires explicit publish';
  }
  if (
    document.sourceType === 'manual' &&
    document.contentKind === 'document' &&
    document.currentVersionId === null
  ) {
    return 'reindex skipped: manual document requires explicit ingest';
  }
  if (!confirmOverwriteManualChunks && (await hasManualEdits(deps, document))) {
    return 'reindex skipped: manual edits require confirmOverwriteManualChunks';
  }
  return null;
}

export async function runReindex(
  deps: KnowledgeDeps,
  job: KnowledgeJobRow,
  signal: AbortSignal,
): Promise<void> {
  const payload = requirePayload(job);
  if (payload.type !== 'reindex') throw new Error('job 类型不是 reindex');
  const documents = payload.documentIds?.length
    ? (
        await Promise.all(payload.documentIds.map((id) => repo.knowledge.getDocument(deps.db, id)))
      ).filter((row): row is KnowledgeDocumentRow => row !== null)
    : await listAllPages((cursor) =>
        repo.knowledge.listDocuments(deps.db, {
          baseId: payload.baseId,
          limit: LIST_PAGE_SIZE,
          cursor,
        }),
      );

  let failed = 0;
  for (const [index, document] of documents.entries()) {
    checkAborted(signal);
    try {
      if (payload.chunksOnly) {
        if (!document.currentVersionId) {
          deps.logger.warn(
            { documentId: document.id },
            'chunksOnly skipped: document has no current version',
          );
          continue;
        }
        await reembedMissing(deps, document, signal);
        continue;
      }
      const skip = await reindexSkipReason(deps, document, payload.confirmOverwriteManualChunks);
      if (skip) {
        deps.logger.warn({ documentId: document.id }, skip);
        continue;
      }
      if (document.contentKind === 'faq') {
        await rebuildFaqDocument(deps, document, job.id, signal);
        continue;
      }
      if (!document.contentHash) throw new Error('文档没有已上传的原件');
      if (!document.currentVersionId) {
        await repo.knowledge.updateDocument(deps.db, document.id, { status: 'processing' });
      }
      const data = await readFile(knowledgeBlobPath(deps.knowledgeDir, document.contentHash));
      const sourceSnapshot = document.sourceConnectionId
        ? (await repo.knowledge.getSourceReadSnapshot(deps.db, document.sourceConnectionId))
            ?.snapshot
        : undefined;
      if (document.sourceConnectionId && !sourceSnapshot) {
        throw new Error('来源不存在，未发布本次结果');
      }
      await setStep(
        deps,
        job.id,
        `reindex:${index + 1}/${documents.length}`,
        Math.round((index / documents.length) * 100),
      );
      const indexedWikiVersion =
        document.contentKind === 'wiki' && document.currentVersionId
          ? await repo.knowledge.getVersion(deps.db, document.currentVersionId)
          : null;
      await ingestContent(deps, document, {
        filename: filenameOf(document),
        mimeType: document.mimeType,
        data,
        sourceRevision: null,
        origin: originOf(document),
        versionMetadata: {
          ...(typeof document.metadata.contentCompleteness === 'string'
            ? { contentCompleteness: document.metadata.contentCompleteness }
            : {}),
          ...(indexedWikiVersion
            ? {
                wikiPageId: indexedWikiVersion.metadata.wikiPageId,
                wikiVersionId: indexedWikiVersion.metadata.wikiVersionId,
              }
            : {}),
        },
        expectedCurrentVersionId: document.currentVersionId,
        forbidUnpublishedDraft: true,
        ...(sourceSnapshot ? { sourceSnapshot } : {}),
        signal,
        jobId: job.id,
      });
    } catch (err) {
      if (!document.currentVersionId) await settleDocumentStatus(deps, document, 'failed');
      if (err instanceof KnowledgeCancelled || err instanceof KnowledgeProfileMismatch) throw err;
      failed += 1;
      deps.logger.warn({ err, documentId: document.id }, 'reindex document failed');
      if (isRetryableKnowledgeError(err)) throw err;
    }
  }
  if (failed > 0) throw new Error(`${failed} 个文档重建失败，旧版本保留`);
}
