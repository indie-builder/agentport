import {
  AppError,
  DOCUMENT_VERSION_STALE_MESSAGE,
  segmentForSearch,
  sha256Hex,
} from '@agentport/core';
import { newId, repo } from '@agentport/db';
import { knowledgeImageChunkMetadataSchema } from '@agentport/shared';
import { invalidCursor, type PageQuery, pageOptions } from '../../../http/pagination.js';
import { mapCursorPage } from '../../../http/route-helpers.js';
import { documentWithTags } from './documents.js';
import { toChunk } from './mappers.js';
import {
  collectChunks,
  type DocumentRow,
  type KnowledgeDeps,
  notFound,
  VERSION_NOT_IN_DOCUMENT_MESSAGE,
  type VersionRow,
} from './shared.js';
import {
  discardUncommittedVersion,
  enqueueChunkReindex,
  stageVersionFiles,
} from './version-staging.js';

function editableChunkDocument(document: DocumentRow): boolean {
  if (document.contentKind === 'document') return true;
  throw new AppError('CONFLICT', 'FAQ/Wiki 内部索引不能直接编辑分块，请使用各自入口');
}

async function currentVersionForChunk(
  deps: KnowledgeDeps,
  chunk: NonNullable<Awaited<ReturnType<typeof repo.knowledge.getChunk>>>,
  expectedVersionId: string,
) {
  const document = await repo.knowledge.getDocument(deps.db, chunk.documentId);
  if (!document) notFound('文档');
  editableChunkDocument(document);
  if (
    !document.currentVersionId ||
    chunk.versionId !== document.currentVersionId ||
    expectedVersionId !== document.currentVersionId
  ) {
    throw new AppError('CONFLICT_STALE', '只能修改当前版本的分块，请刷新后重试');
  }
  const version = await repo.knowledge.getVersion(deps.db, document.currentVersionId);
  if (!version) throw new AppError('CONFLICT', '文档当前版本已失效');
  return { document, version };
}

async function commitChunkMutation(
  deps: KnowledgeDeps,
  input: {
    documentId: string;
    baseVersion: VersionRow;
    expectedVersionId: string;
    markdown: string;
    mutation: Parameters<typeof repo.knowledge.editDocumentChunks>[1]['mutation'];
  },
) {
  const versionId = newId('knowledgeVersion');
  const dir = await stageVersionFiles(
    deps.config.KNOWLEDGE_DIR,
    input.documentId,
    versionId,
    input.markdown,
    {
      documentId: input.documentId,
      versionId: input.baseVersion.id,
      images: input.baseVersion.images,
    },
  );
  try {
    return await repo.knowledge.editDocumentChunks(deps.db, {
      documentId: input.documentId,
      expectedVersionId: input.expectedVersionId,
      mutation: input.mutation,
      preparedVersion: {
        id: versionId,
        blobSha256: input.baseVersion.blobSha256,
        markdownSha256: sha256Hex(Buffer.from(input.markdown, 'utf8')),
        originalFilename: input.baseVersion.originalFilename,
        mimeType: input.baseVersion.mimeType,
        sizeBytes: input.baseVersion.sizeBytes,
        sourceRevision: input.baseVersion.sourceRevision,
        metadata: {},
        faq: null,
        parseStatus: input.baseVersion.parseStatus,
        pageMap: input.baseVersion.pageMap,
        images: input.baseVersion.images,
        embeddingProfileId: input.baseVersion.embeddingProfileId,
      },
    });
  } catch (err) {
    await discardUncommittedVersion(deps.db, dir, versionId);
    throw err;
  }
}

export async function listChunks(
  deps: KnowledgeDeps,
  documentId: string,
  query: PageQuery & { versionId?: string | undefined },
) {
  const row = await repo.knowledge.getDocument(deps.db, documentId);
  if (!row) notFound('文档');
  const versionId = query.versionId ?? row.currentVersionId;
  if (!versionId) {
    if (query.cursor !== undefined) invalidCursor();
    return { items: [], nextCursor: null };
  }
  if (versionId !== row.currentVersionId) {
    const version = await repo.knowledge.getVersion(deps.db, versionId);
    if (!version || version.documentId !== row.id) {
      throw new AppError('INVALID_INPUT', VERSION_NOT_IN_DOCUMENT_MESSAGE);
    }
  }
  return mapCursorPage(
    await repo.knowledge.listChunkSummaries(deps.db, versionId, pageOptions(query)),
    toChunk,
  );
}

export async function createChunk(
  deps: KnowledgeDeps,
  documentId: string,
  body: {
    expectedVersionId: string;
    kind: 'text' | 'table' | 'image';
    heading: string | null;
    content: string;
    enabled: boolean;
  },
) {
  const row = await repo.knowledge.getDocument(deps.db, documentId);
  if (!row) notFound('文档');
  editableChunkDocument(row);
  if (!row.currentVersionId) throw new AppError('CONFLICT', '文档还没有可用版本');
  if (body.expectedVersionId !== row.currentVersionId) {
    throw new AppError('CONFLICT_STALE', DOCUMENT_VERSION_STALE_MESSAGE);
  }
  const current = await repo.knowledge.getVersion(deps.db, row.currentVersionId);
  if (!current) throw new AppError('CONFLICT', '文档当前版本已失效');
  const currentChunks = await collectChunks(deps.db, current.id);
  const added = {
    kind: body.kind,
    heading: body.heading,
    content: body.content,
    searchText: segmentForSearch(body.content),
    embedding: null,
    tokenCount: 0,
    metadata: {},
    enabled: body.enabled,
  };
  const result = await commitChunkMutation(deps, {
    documentId: row.id,
    baseVersion: current,
    expectedVersionId: body.expectedVersionId,
    markdown: [...currentChunks.map((chunk) => chunk.content), added.content].join('\n\n'),
    mutation: { type: 'add', chunk: added },
  });
  return {
    document: await documentWithTags(deps, result.document),
    chunk: result.chunk ? toChunk(result.chunk) : null,
    jobId: await enqueueChunkReindex(deps, row.baseId, row.id),
  };
}

export async function updateChunk(
  deps: KnowledgeDeps,
  chunkId: string,
  body: {
    expectedVersionId: string;
    content?: string | undefined;
    heading?: string | null | undefined;
    enabled?: boolean | undefined;
  },
) {
  const current = await repo.knowledge.getChunk(deps.db, chunkId);
  if (!current) notFound('分块');
  const imageMetadata = knowledgeImageChunkMetadataSchema.safeParse(current.metadata);
  if (
    imageMetadata.success &&
    imageMetadata.data.imageRole === 'vector' &&
    (body.content !== undefined || body.heading !== undefined)
  ) {
    throw new AppError('CONFLICT', '图片向量分块只能启停，正文来自原图描述，不能手改');
  }
  const target = await currentVersionForChunk(deps, current, body.expectedVersionId);
  const chunks = await collectChunks(deps.db, target.version.id);
  if (!chunks.some((chunk) => chunk.id === current.id)) notFound('分块');

  const contentChanged = body.content !== undefined && body.content !== current.content;
  const headingChanged = body.heading !== undefined && body.heading !== current.heading;
  const markdown = chunks
    .map((chunk) => (chunk.id === current.id ? (body.content ?? chunk.content) : chunk.content))
    .join('\n\n');
  const result = await commitChunkMutation(deps, {
    documentId: target.document.id,
    baseVersion: target.version,
    expectedVersionId: body.expectedVersionId,
    markdown,
    mutation: {
      type: 'update',
      chunkId: current.id,
      patch: {
        ...(contentChanged && body.content !== undefined
          ? { content: body.content, searchText: segmentForSearch(body.content), embedding: null }
          : {}),
        ...(headingChanged ? { heading: body.heading ?? null } : {}),
        ...(body.enabled === undefined ? {} : { enabled: body.enabled }),
      },
    },
  });
  return {
    document: await documentWithTags(deps, result.document),
    chunk: result.chunk ? toChunk(result.chunk) : null,
    jobId: contentChanged
      ? await enqueueChunkReindex(deps, target.document.baseId, target.document.id)
      : null,
  };
}

export async function deleteChunk(
  deps: KnowledgeDeps,
  chunkId: string,
  body: { expectedVersionId: string },
) {
  const chunk = await repo.knowledge.getChunk(deps.db, chunkId);
  if (!chunk) notFound('分块');
  const target = await currentVersionForChunk(deps, chunk, body.expectedVersionId);
  const chunks = (await collectChunks(deps.db, target.version.id)).filter(
    (row) => row.id !== chunk.id,
  );
  const result = await commitChunkMutation(deps, {
    documentId: target.document.id,
    baseVersion: target.version,
    expectedVersionId: body.expectedVersionId,
    markdown: chunks.map((row) => row.content).join('\n\n'),
    mutation: { type: 'delete', chunkId: chunk.id },
  });
  return {
    document: await documentWithTags(deps, result.document),
    chunk: null,
    jobId: null,
  };
}
