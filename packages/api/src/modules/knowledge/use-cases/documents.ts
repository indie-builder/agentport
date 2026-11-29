import { AppError, diffLinesOrdered } from '@agentport/core';
import { repo } from '@agentport/db';
import type { KnowledgeDocumentStatus } from '@agentport/shared';
import {
  SUMMARY_DOCUMENT_DISABLED_MESSAGE,
  SUMMARY_DOCUMENT_NO_VERSION_MESSAGE,
  TAGGING_DOCUMENT_DISABLED_MESSAGE,
  TAGGING_DOCUMENT_NO_VERSION_MESSAGE,
} from '@agentport/shared';
import { type PageQuery, pageOptions, requireCursorPage } from '../../../http/pagination.js';
import { mapCursorPage } from '../../../http/route-helpers.js';
import { createJob, documentWire, enqueueKnowledgeJobAfterCommit } from '../service.js';
import { getVersionMarkdown } from './binary.js';
import { toDocumentVersion } from './mappers.js';
import {
  assertFolderInBase,
  type DocumentRow,
  enqueue,
  type KnowledgeDeps,
  notFound,
  VERSION_NOT_IN_DOCUMENT_MESSAGE,
} from './shared.js';

export {
  KNOWLEDGE_UPLOAD_BODY_LIMIT,
  reprocessDocument,
  uploadDocument,
} from './document-ingest.js';

export async function documentWithTags(deps: KnowledgeDeps, row: DocumentRow) {
  const tags = await repo.knowledge.getDocumentTagNames(deps.db, [row.id]);
  return documentWire(row, tags.get(row.id) ?? []);
}

export async function listDocuments(
  deps: KnowledgeDeps,
  id: string,
  query: PageQuery & {
    folderId?: string | undefined;
    tag?: string | undefined;
    status?: KnowledgeDocumentStatus | undefined;
    q?: string | undefined;
    sort?: 'updated' | 'created' | 'title' | undefined;
    order?: 'asc' | 'desc' | undefined;
  },
) {
  const { folderId, tag, status, q, sort, order, ...rest } = query;
  const page = requireCursorPage(
    await repo.knowledge.listDocuments(deps.db, {
      ...pageOptions(rest),
      baseId: id,
      contentKind: 'document',
      ...(folderId === undefined ? {} : { folderId: folderId === 'null' ? null : folderId }),
      ...(tag === undefined ? {} : { tag }),
      ...(status === undefined ? {} : { status }),
      ...(q === undefined ? {} : { q }),
      ...(sort === undefined ? {} : { sort }),
      ...(order === undefined ? {} : { order }),
    }),
  );
  const tags = await repo.knowledge.getDocumentTagNames(
    deps.db,
    page.items.map((row) => row.id),
  );
  return {
    items: page.items.map((row) => documentWire(row, tags.get(row.id) ?? [])),
    nextCursor: page.nextCursor,
  };
}

export async function listImageAssets(
  deps: KnowledgeDeps,
  id: string,
  query: PageQuery & { q?: string | undefined },
) {
  return mapCursorPage(
    await repo.knowledge.listImageAssets(deps.db, id, {
      ...pageOptions(query),
      ...(query.q === undefined ? {} : { q: query.q }),
    }),
    ({
      documentId,
      documentTitle,
      versionId,
      name,
      mimeType,
      page,
      caption,
      ocrText,
      createdAt,
    }) => ({
      documentId,
      documentTitle,
      versionId,
      name,
      mimeType,
      page,
      caption,
      ocrText,
      createdAt: createdAt.toISOString(),
    }),
  );
}

export async function getDocument(deps: KnowledgeDeps, documentId: string) {
  const row = await repo.knowledge.getDocument(deps.db, documentId);
  if (!row) notFound('文档');
  return documentWithTags(deps, row);
}

export async function generateDocumentSummary(deps: KnowledgeDeps, documentId: string) {
  const document = await repo.knowledge.getDocument(deps.db, documentId);
  if (!document) notFound('文档');
  if (document.status === 'disabled' || document.disabledReason !== null)
    throw new AppError('CONFLICT', SUMMARY_DOCUMENT_DISABLED_MESSAGE);
  const versionId = document.currentVersionId;
  if (!versionId) throw new AppError('CONFLICT', SUMMARY_DOCUMENT_NO_VERSION_MESSAGE);
  const job = await deps.db.transaction(async (tx) => {
    await repo.knowledge.beginDocumentSummary(tx, document.id, versionId, 'pending');
    return createJob(tx, {
      baseId: document.baseId,
      documentId: document.id,
      payload: { type: 'summary', baseId: document.baseId, documentId: document.id, versionId },
    });
  });
  await enqueueKnowledgeJobAfterCommit(deps.log, job);
  return { jobId: job.id };
}

export async function generateDocumentTags(deps: KnowledgeDeps, documentId: string) {
  const document = await repo.knowledge.getDocument(deps.db, documentId);
  if (!document) notFound('文档');
  if (document.status === 'disabled' || document.disabledReason !== null)
    throw new AppError('CONFLICT', TAGGING_DOCUMENT_DISABLED_MESSAGE);
  if (!document.currentVersionId)
    throw new AppError('CONFLICT', TAGGING_DOCUMENT_NO_VERSION_MESSAGE);
  if (!(await repo.knowledge.isDocumentReadable(deps.db, document.id)))
    throw new AppError('CONFLICT', '文档当前不可读，不能生成标签');
  const job = await enqueue(
    deps,
    { type: 'tag_generate', baseId: document.baseId, documentId: document.id },
    { baseId: document.baseId, documentId: document.id },
  );
  return { jobId: job.id };
}

const sameTagSet = (left: string[], right: string[]) => {
  const a = [...new Set(left)].sort();
  const b = [...new Set(right)].sort();
  return a.length === b.length && a.every((name, idx) => name === b[idx]);
};

export async function updateDocument(
  deps: KnowledgeDeps,
  documentId: string,
  body: {
    title?: string | undefined;
    folderId?: string | null | undefined;
    status?: 'ready' | 'disabled' | undefined;
    tags?: string[] | undefined;
  },
) {
  const current = await repo.knowledge.getDocument(deps.db, documentId);
  if (!current) notFound('文档');
  const { tags, ...patch } = body;
  if (current.status === 'disabled' && patch.status === 'ready') {
    if (
      current.sourceConnectionId &&
      !(await repo.knowledge.sourceScopeAllowsDocumentById(deps.db, current.id))
    ) {
      throw new AppError('CONFLICT', '来源授权已失效，需成功同步重新确认范围后才能启用');
    }
    const chunks = current.currentVersionId
      ? requireCursorPage(
          await repo.knowledge.listChunkSummaries(deps.db, current.currentVersionId, { limit: 1 }),
        )
      : null;
    if (!chunks || chunks.items.length === 0)
      throw new AppError('CONFLICT', '当前版本没有可用分块，请先重新摄取');
  }
  if (patch.folderId) await assertFolderInBase(deps, current.baseId, patch.folderId);
  const currentTags =
    tags === undefined
      ? []
      : ((await repo.knowledge.getDocumentTagNames(deps.db, [current.id])).get(current.id) ?? []);
  const fields = [
    ...(['title', 'folderId', 'status'] as const).filter(
      (k) => body[k] !== undefined && body[k] !== current[k],
    ),
    ...(tags !== undefined && !sameTagSet(tags, currentTags) ? ['tags'] : []),
  ];
  if (tags !== undefined && patch.status === undefined && fields.length === 0)
    return documentWithTags(deps, current);
  const row = await repo.knowledge.updateDocument(deps.db, current.id, {
    ...patch,
    ...(patch.status === 'disabled' ? { disabledReason: 'manual' } : {}),
    ...(patch.status === 'ready' ? { disabledReason: null } : {}),
  });
  if (!row) notFound('文档');
  if (patch.status === 'disabled' && current.status !== 'disabled')
    await repo.knowledge.markWikiStaleByDocument(deps.db, row.id);
  if (tags !== undefined && fields.includes('tags'))
    await repo.knowledge.reconcileDocumentTags(deps.db, row.id, current.baseId, tags);
  if (fields.length > 0) {
    await repo.audit.writeAudit(deps.db, deps.log, {
      actor: deps.actor,
      action: 'knowledge.document.updated',
      target: row.id,
      input: { baseId: row.baseId, fields },
      status: 'ok',
      requestId: deps.requestId,
    });
  }
  return documentWithTags(deps, row);
}

export async function deleteDocument(deps: KnowledgeDeps, documentId: string) {
  const row = await repo.knowledge.getDocument(deps.db, documentId);
  if (!row) notFound('文档');
  const wikiPagesMarkedStale = await repo.knowledge.markWikiStaleByDocument(deps.db, row.id);
  await repo.knowledge.deleteDocument(deps.db, row.id);
  await repo.audit.writeAudit(deps.db, deps.log, {
    actor: deps.actor,
    action: 'knowledge.document.deleted',
    target: row.id,
    input: { wikiPagesMarkedStale },
    status: 'ok',
    requestId: deps.requestId,
  });
  return { wikiPagesMarkedStale };
}

export async function listVersions(deps: KnowledgeDeps, documentId: string, query: PageQuery) {
  const document = await repo.knowledge.getDocument(deps.db, documentId);
  if (!document) notFound('文档');
  return mapCursorPage(
    await repo.knowledge.listDocumentVersions(deps.db, document.id, pageOptions(query)),
    (row) => toDocumentVersion(row, document.currentVersionId),
  );
}

export async function documentDiff(
  deps: KnowledgeDeps,
  documentId: string,
  query: { fromVersionId: string; toVersionId: string },
) {
  const [document, from, to] = await Promise.all([
    repo.knowledge.getDocument(deps.db, documentId),
    repo.knowledge.getVersion(deps.db, query.fromVersionId),
    repo.knowledge.getVersion(deps.db, query.toVersionId),
  ]);
  if (!document || document.status === 'disabled' || document.disabledReason !== null)
    notFound('文档');
  if (!from || !to || from.documentId !== documentId || to.documentId !== documentId)
    notFound('版本');
  if (from.parseStatus === 'parse_failed' || to.parseStatus === 'parse_failed')
    throw new AppError('INVALID_INPUT', '该版本正文不可用，无法对比');
  const [fromMarkdown, toMarkdown] = await Promise.all([
    getVersionMarkdown(deps, from, document),
    getVersionMarkdown(deps, to, document),
  ]);
  const { added, removed } = diffLinesOrdered(fromMarkdown.markdown, toMarkdown.markdown);
  return { fromVersionId: from.id, toVersionId: to.id, addedLines: added, removedLines: removed };
}

export async function rollbackDocument(
  deps: KnowledgeDeps,
  documentId: string,
  body: { versionId: string; expectedVersionId: string | null },
) {
  const document = await repo.knowledge.getDocument(deps.db, documentId);
  if (!document) notFound('文档');
  const version = await repo.knowledge.getVersion(deps.db, body.versionId);
  if (!version || version.documentId !== document.id)
    throw new AppError('NOT_FOUND', VERSION_NOT_IN_DOCUMENT_MESSAGE);
  const base = await repo.knowledge.getBase(deps.db, document.baseId);
  if (!base) notFound('知识库');
  if (version.embeddingProfileId !== base.embeddingProfileId)
    throw new AppError('CONFLICT', '该版本来自不同 embedding 空间，需重建后才能切换');
  return documentWithTags(
    deps,
    await repo.knowledge.activateDocumentVersion(deps.db, {
      documentId: document.id,
      versionId: version.id,
      expectedVersionId: body.expectedVersionId,
    }),
  );
}
