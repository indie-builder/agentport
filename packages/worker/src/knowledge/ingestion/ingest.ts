import { readFile } from 'node:fs/promises';
import {
  ensureKnowledgeBlob,
  KNOWLEDGE_DOCUMENT_NOT_FOUND_MESSAGE,
  knowledgeBlobPath,
  sha256Hex,
} from '@agentport/core';
import { repo } from '@agentport/db';
import { knowledgeBaseSettingsSchema, knowledgeImageChunkMetadataSchema } from '@agentport/shared';
import { imageDrafts, withParentChunks, writeParsed } from './chunks.js';
import { embedAll, embeddingClient, resolveAsrProfile } from './embedding.js';
import { checkAborted, KnowledgeCancelled } from './errors.js';
import { ingestFaqVersion } from './faq.js';
import { runPostPublishFollowups } from './followups.js';
import {
  type ChunkDraft,
  ensureJobRunning,
  filenameOf,
  type IngestionDocument,
  type KnowledgeDeps,
  type KnowledgeDocumentRow,
  type KnowledgeJobRow,
  originOf,
  requirePayload,
  setStep,
  settleDocumentStatus,
  toNewChunks,
} from './types.js';

const isTextualDraft = (draft: ChunkDraft) =>
  draft.indexRole !== 'parent' &&
  knowledgeImageChunkMetadataSchema.safeParse(draft.metadata).data?.imageRole !== 'vector';

export async function ingestContent(
  deps: KnowledgeDeps,
  document: KnowledgeDocumentRow,
  input: {
    filename: string;
    mimeType: string;
    data: Buffer;
    markdown?: string | undefined;
    sourceRevision: string | null;
    origin: 'source' | 'manual' | 'faq' | 'wiki';
    versionMetadata?: Record<string, unknown>;
    publish?: 'draft' | 'automatic';
    expectedCurrentVersionId: string | null;
    forbidUnpublishedDraft?: boolean;
    sourceSnapshot?: repo.knowledge.SourceReadSnapshot | undefined;
    signal: AbortSignal;
    jobId: string;
  },
): Promise<string> {
  const draft = (input.publish ?? 'automatic') === 'draft';
  const base = await repo.knowledge.getBase(deps.db, document.baseId);
  if (!base) throw new Error('知识库不存在，文档可能已删除');
  const client = await embeddingClient(deps, base.embeddingProfileId);
  const settings = knowledgeBaseSettingsSchema.parse(base.settings);

  const blobSha = sha256Hex(input.data);
  await ensureKnowledgeBlob(deps.knowledgeDir, blobSha, input.data);
  await setStep(deps, input.jobId, 'parsing', 10);
  const audio = input.markdown === undefined ? await resolveAsrProfile(deps, base) : undefined;
  const parsed: IngestionDocument =
    input.markdown === undefined
      ? await deps
          .parse({
            filename: input.filename,
            mimeType: input.mimeType,
            data: input.data,
            signal: input.signal,
            ...(audio ? { asr: audio.profile, asrProfileName: audio.name } : {}),
          })
          .catch((err: unknown) => {
            if (input.signal.aborted) throw new KnowledgeCancelled();
            throw err;
          })
      : { markdown: input.markdown, images: [], pageMap: [] };
  checkAborted(input.signal);
  if (parsed.markdown.trim() === '') throw new Error('解析结果为空');

  const drafts = withParentChunks(
    deps.chunkMarkdown(
      parsed.markdown,
      parsed.pageMap,
      { chunkTokens: base.settings.chunkTokens, overlap: base.settings.chunkOverlap },
      parsed.blocks,
    ),
  );
  if (drafts.length === 0) throw new Error('分块结果为空');

  let imageWarnings = new Map<string, string[]>();
  const imageDraftList: ChunkDraft[] = [];
  if (parsed.images.length > 0) {
    if (!settings.imageProcessing.enabled) {
      if (document.mimeType.startsWith('image/')) {
        throw new Error('图片处理未启用：请先在知识库设置中开启图片处理并选择视觉模型');
      }
    } else {
      await setStep(deps, input.jobId, 'image_processing', 20);
      const processed = await imageDrafts(
        deps,
        client,
        parsed,
        settings.imageProcessing,
        input.signal,
      );
      imageDraftList.push(...processed.drafts);
      imageWarnings = processed.warnings;
    }
  }
  const allDrafts = [...drafts, ...imageDraftList];
  await setStep(deps, input.jobId, 'embedding', 30);
  const vectors = await embedAll(
    client,
    allDrafts.filter(isTextualDraft).map((entry) => entry.content),
    input.signal,
  );
  let vectorIdx = 0;
  const embeddings = allDrafts.map((entry) =>
    isTextualDraft(entry) ? (vectors[vectorIdx++] ?? null) : (entry.embedding ?? null),
  );
  checkAborted(input.signal);

  const latest = await repo.knowledge.getBase(deps.db, document.baseId);
  if (latest?.status !== 'active') throw new Error('知识库已停用，未发布本次结果');
  if (
    latest.embeddingProfileId !== client.profileId ||
    JSON.stringify(knowledgeBaseSettingsSchema.parse(latest.settings).imageProcessing) !==
      JSON.stringify(settings.imageProcessing)
  ) {
    throw new Error('知识库配置已变化，请重试本次摄取');
  }
  if (parsed.audio && (latest.asrProfileId ?? null) !== (base.asrProfileId ?? null)) {
    throw new Error('知识库音频转录配置已变化，请重试本次摄取');
  }

  const version = await repo.knowledge.createVersion(deps.db, {
    documentId: document.id,
    blobSha256: blobSha,
    markdownSha256: sha256Hex(parsed.markdown),
    originalFilename: input.filename,
    mimeType: input.mimeType,
    sizeBytes: input.data.length,
    sourceRevision: input.sourceRevision,
    origin: input.origin,
    parentVersionId: input.expectedCurrentVersionId,
    metadata: {
      ...(input.versionMetadata ?? {}),
      ...(parsed.audio ? { audio: parsed.audio } : {}),
      ...(draft ? { publication: 'draft' as const, indexingJobId: input.jobId } : {}),
    },
    parseStatus: 'parsed',
    pageMap: parsed.pageMap,
    images: parsed.images.map((image) => ({
      name: image.name,
      sha256: sha256Hex(Buffer.from(image.data)),
      mimeType: image.mimeType,
      page: image.page,
      warnings: imageWarnings.get(image.name) ?? [],
    })),
    embeddingProfileId: client.profileId,
  });
  await writeParsed(deps.knowledgeDir, document.id, version.id, parsed);
  await setStep(deps, input.jobId, 'indexing', 80);
  checkAborted(input.signal);
  await repo.knowledge.insertChunks(deps.db, {
    baseId: document.baseId,
    documentId: document.id,
    versionId: version.id,
    folderId: document.folderId,
    chunks: toNewChunks(allDrafts, embeddings),
  });
  await ensureJobRunning(deps, input.jobId, input.signal);
  if (draft) {
    await settleDocumentStatus(deps, document, document.currentVersionId ? 'ready' : 'pending');
    checkAborted(input.signal);
    return version.id;
  }
  const published = await repo.knowledge.setCurrentVersion(
    deps.db,
    document.id,
    version.id,
    {
      jobId: input.jobId,
      baseId: document.baseId,
      embeddingProfileId: client.profileId,
      imageProcessingJson: JSON.stringify(settings.imageProcessing),
      expectedCurrentVersionId: input.expectedCurrentVersionId,
      ...(parsed.audio ? { asrProfileId: base.asrProfileId } : {}),
      ...(input.sourceSnapshot ? { sourceSnapshot: input.sourceSnapshot } : {}),
      isAborted: () => input.signal.aborted,
    },
    input.forbidUnpublishedDraft
      ? { expectedCurrentVersionId: input.expectedCurrentVersionId, forbidUnpublishedDraft: true }
      : undefined,
  );
  if (!published) throw new Error('知识库配置已变化或已停用，未发布本次结果');
  await repo.knowledge.updateDocument(deps.db, document.id, { lastSyncedAt: new Date() });
  await runPostPublishFollowups(deps, base, document, published);
  return version.id;
}

export async function runIngest(
  deps: KnowledgeDeps,
  job: KnowledgeJobRow,
  signal: AbortSignal,
): Promise<void> {
  const payload = requirePayload(job);
  if (payload.type !== 'ingest') throw new Error('job 类型不是 ingest');
  const document = await repo.knowledge.getDocument(deps.db, payload.documentId);
  if (!document) throw new Error(KNOWLEDGE_DOCUMENT_NOT_FOUND_MESSAGE);
  if (document.contentKind === 'faq') {
    try {
      if (!payload.versionId) throw new Error('FAQ ingest job 缺少 versionId');
      await ingestFaqVersion(deps, document, job.id, payload.versionId, signal);
    } catch (err) {
      await settleDocumentStatus(deps, document, document.currentVersionId ? 'ready' : 'pending');
      throw err;
    }
    return;
  }
  if (document.status === 'disabled' || document.disabledReason !== null) return;
  const snapshot = payload.input;
  const blobSha = snapshot?.blobSha256 ?? document.contentHash;
  if (!blobSha) throw new Error('文档没有已上传的原件');
  const expectedCurrentVersionId =
    document.contentKind === 'wiki'
      ? document.currentVersionId
      : snapshot
        ? snapshot.expectedCurrentVersionId
        : document.currentVersionId;
  if (!document.currentVersionId) {
    await repo.knowledge.updateDocument(deps.db, document.id, { status: 'processing' });
  }
  try {
    const data = await readFile(knowledgeBlobPath(deps.knowledgeDir, blobSha));
    await ingestContent(deps, document, {
      filename: snapshot?.filename ?? filenameOf(document),
      mimeType: snapshot?.mimeType ?? document.mimeType,
      data,
      sourceRevision: null,
      origin: originOf(document),
      versionMetadata: payload.versionMetadata ?? {},
      publish: payload.publish,
      expectedCurrentVersionId,
      signal,
      jobId: job.id,
    });
  } catch (err) {
    await settleDocumentStatus(deps, document, document.currentVersionId ? 'ready' : 'failed');
    throw err;
  }
}
