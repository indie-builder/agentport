import { segmentForSearch } from '@agentport/core';
import { repo } from '@agentport/db';
import { knowledgeBaseSettingsSchema } from '@agentport/shared';
import { embedAll, embeddingClient } from './embedding.js';
import { checkAborted } from './errors.js';
import {
  type ChunkDraft,
  ensureJobRunning,
  type KnowledgeDeps,
  type KnowledgeDocumentRow,
  setStep,
  toNewChunks,
} from './types.js';

async function buildFaqChunks(
  deps: KnowledgeDeps,
  document: KnowledgeDocumentRow,
  jobId: string,
  versionId: string,
  signal: AbortSignal,
): Promise<repo.knowledge.NewChunk[]> {
  const base = await repo.knowledge.getBase(deps.db, document.baseId);
  if (!base) throw new Error('知识库不存在，文档可能已删除');
  const version = await repo.knowledge.getVersion(deps.db, versionId);
  if (!version || version.documentId !== document.id) {
    throw new Error('FAQ job 指定的版本不存在或不属于该文档');
  }
  if (!version.faq) throw new Error('FAQ 版本不存在或缺少 FAQ 数据');
  if (version.embeddingProfileId !== base.embeddingProfileId) {
    throw new Error('FAQ 版本的 embedding profile 与知识库不一致，请重新保存');
  }

  const client = await embeddingClient(deps, base.embeddingProfileId);
  const { faq } = version;
  const questions = [
    { text: faq.question, questionKind: 'standard' as const },
    ...faq.similarQuestions.map((text) => ({ text, questionKind: 'similar' as const })),
  ];
  await setStep(deps, jobId, 'embedding', 40);
  const vectors = await embedAll(
    client,
    questions.map((question) => question.text),
    signal,
  );
  checkAborted(signal);

  const drafts: ChunkDraft[] = [
    {
      kind: 'text',
      heading: faq.question,
      content: faq.answers.join('\n\n'),
      pageFrom: null,
      pageTo: null,
      indexRole: 'parent',
      searchText: '',
      embedding: null,
      metadata: { answerOrdinal: 0, answerCount: faq.answers.length },
    },
    ...questions.map((question, index) => ({
      kind: 'text' as const,
      heading: faq.question,
      content: question.text,
      pageFrom: null,
      pageTo: null,
      indexRole: 'leaf' as const,
      parentOrdinal: 0,
      searchText: segmentForSearch(question.text),
      embedding: vectors[index] ?? null,
      metadata: {
        questionKind: question.questionKind,
        matchedQuestion: question.text,
        answerOrdinal: 0,
      },
    })),
  ];
  await setStep(deps, jobId, 'indexing', 80);
  checkAborted(signal);
  return toNewChunks(drafts);
}

export async function ingestFaqVersion(
  deps: KnowledgeDeps,
  document: KnowledgeDocumentRow,
  jobId: string,
  versionId: string,
  signal: AbortSignal,
): Promise<void> {
  const chunks = await buildFaqChunks(deps, document, jobId, versionId, signal);
  try {
    await repo.knowledge.replaceChunks(deps.db, {
      baseId: document.baseId,
      documentId: document.id,
      versionId,
      folderId: document.folderId,
      jobId,
      isAborted: () => signal.aborted,
      chunks,
    });
  } catch (err) {
    await ensureJobRunning(deps, jobId, signal);
    throw err;
  }
  await ensureJobRunning(deps, jobId, signal);
}

export async function rebuildFaqDocument(
  deps: KnowledgeDeps,
  document: KnowledgeDocumentRow,
  jobId: string,
  signal: AbortSignal,
): Promise<string> {
  const current = document.currentVersionId
    ? await repo.knowledge.getVersion(deps.db, document.currentVersionId)
    : null;
  if (!current?.faq) throw new Error('FAQ 文档没有可重建的已发布问答数据');
  const base = await repo.knowledge.getBase(deps.db, document.baseId);
  if (!base) throw new Error('知识库不存在，文档可能已删除');
  const settings = knowledgeBaseSettingsSchema.parse(base.settings);
  const version = await repo.knowledge.createVersion(deps.db, {
    documentId: document.id,
    blobSha256: current.blobSha256,
    markdownSha256: current.markdownSha256,
    originalFilename: current.originalFilename,
    mimeType: current.mimeType,
    sizeBytes: current.sizeBytes,
    sourceRevision: null,
    origin: 'faq',
    parentVersionId: current.id,
    faq: current.faq,
    parseStatus: 'parsed',
    pageMap: current.pageMap,
    images: current.images,
    embeddingProfileId: base.embeddingProfileId,
  });
  const chunks = await buildFaqChunks(deps, document, jobId, version.id, signal);
  await repo.knowledge.insertChunks(deps.db, {
    baseId: document.baseId,
    documentId: document.id,
    versionId: version.id,
    folderId: document.folderId,
    chunks,
  });
  await ensureJobRunning(deps, jobId, signal);
  const published = await repo.knowledge.setCurrentVersion(
    deps.db,
    document.id,
    version.id,
    {
      jobId,
      baseId: document.baseId,
      embeddingProfileId: base.embeddingProfileId,
      imageProcessingJson: JSON.stringify(settings.imageProcessing),
      expectedCurrentVersionId: current.id,
      isAborted: () => signal.aborted,
    },
    { expectedCurrentVersionId: current.id, forbidUnpublishedDraft: true },
  );
  if (!published) {
    await ensureJobRunning(deps, jobId, signal);
    throw new Error('知识库配置已变化或已停用，未发布本次结果');
  }
  return version.id;
}
