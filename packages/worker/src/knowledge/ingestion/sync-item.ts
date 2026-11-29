import { sha256Hex } from '@agentport/core';
import { repo } from '@agentport/db';
import { checkAborted, SourceSnapshotStale } from './errors.js';
import { ingestContent } from './ingest.js';
import {
  hasManualEdits,
  type KnowledgeDeps,
  type KnowledgeSourceRow,
  LIST_PAGE_SIZE,
  listAllPages,
  type SourceItem,
  settleDocumentStatus,
} from './types.js';

export async function disableSourceDocument(
  deps: KnowledgeDeps,
  documentId: string,
): Promise<void> {
  await repo.knowledge.updateDocument(deps.db, documentId, {
    status: 'disabled',
    disabledReason: 'source',
  });
  await repo.knowledge.markWikiStaleByDocument(deps.db, documentId);
}

async function recordSkippedSyncItem(
  deps: KnowledgeDeps,
  source: KnowledgeSourceRow,
  syncRunId: string,
  item: SourceItem,
  documentId: string,
  code: 'manual_disabled' | 'manual_edit_conflict',
  logMessage: string,
  message: string,
): Promise<false> {
  deps.logger.warn({ sourceId: source.id, itemId: item.sourceId, documentId }, logMessage);
  await repo.knowledge.recordSyncItem(deps.db, {
    syncRunId,
    sourceId: source.id,
    rangeId: item.rangeId ?? null,
    externalId: item.sourceId,
    documentId,
    status: 'skipped',
    code,
    message,
    retryable: false,
  });
  return false;
}

export async function upsertSourceItem(
  deps: KnowledgeDeps,
  source: KnowledgeSourceRow,
  snapshot: repo.knowledge.SourceReadSnapshot,
  jobId: string,
  syncRunId: string,
  item: SourceItem,
  rangeIds: ReadonlySet<string>,
  signal: AbortSignal,
): Promise<boolean> {
  const data = Buffer.isBuffer(item.content)
    ? item.content
    : Buffer.from(item.content.markdown, 'utf8');
  const contentHash = sha256Hex(data);
  const existing = await repo.knowledge.findSourceDocument(
    deps.db,
    source.baseId,
    source.type,
    item.sourceId,
  );
  const keepFull =
    item.completeness === 'summary' && existing?.metadata.contentCompleteness === 'full';
  const metadata = {
    ...(existing?.metadata ?? {}),
    originalFilename: item.title,
    ...(item.completeness && !keepFull ? { contentCompleteness: item.completeness } : {}),
  };
  const patch: repo.knowledge.SourceDocumentPatch = {
    title: item.title,
    sourceUrl: item.sourceUrl,
    sourcePath: item.sourcePath,
    mimeType: item.mimeType,
    sizeBytes: data.length,
    metadata,
  };
  const creating = existing === null;
  if (creating) await repo.governance.assertKnowledgeDocumentQuota(deps.db, source.baseId);
  const document =
    existing ??
    (await repo.knowledge.createDocument(deps.db, {
      baseId: source.baseId,
      folderId: null,
      title: item.title,
      sourceType: source.type,
      sourceId: item.sourceId,
      sourceConnectionId: source.id,
      sourceUrl: item.sourceUrl,
      sourcePath: item.sourcePath,
      mimeType: item.mimeType,
      sizeBytes: data.length,
      metadata,
    }));
  if (creating) await repo.governance.notifyKnowledgeDocumentQuota(deps.db, source.baseId);
  const authorized = await repo.knowledge.setDocumentSourceRanges(
    deps.db,
    document.id,
    [...rangeIds],
    snapshot,
    patch,
  );
  if (!authorized) throw new SourceSnapshotStale('来源配置已变化，本轮同步中止');

  if (existing?.contentHash === contentHash) return false;
  if (existing && keepFull) {
    deps.logger.warn(
      { sourceId: source.id, itemId: item.sourceId, documentId: existing.id },
      'feed summary skipped: existing full text kept',
    );
    await settleDocumentStatus(deps, authorized, authorized.currentVersionId ? 'ready' : 'failed');
    return false;
  }
  if (existing && authorized.disabledReason === 'manual') {
    return recordSkippedSyncItem(
      deps,
      source,
      syncRunId,
      item,
      existing.id,
      'manual_disabled',
      'manual_disabled: external update skipped, disabled state kept',
      '文档已人工停用，已忽略外部内容更新',
    );
  }
  if (existing && (await hasManualEdits(deps, authorized))) {
    return recordSkippedSyncItem(
      deps,
      source,
      syncRunId,
      item,
      existing.id,
      'manual_edit_conflict',
      'manual_edit_conflict: external update skipped, old version kept',
      '外部内容更新与人工编辑冲突，已保留人工版本',
    );
  }
  try {
    await ingestContent(deps, authorized, {
      filename: item.title,
      mimeType: item.mimeType,
      data,
      markdown: Buffer.isBuffer(item.content) ? undefined : item.content.markdown,
      sourceRevision: item.revision,
      origin: 'source',
      versionMetadata: item.completeness ? { contentCompleteness: item.completeness } : {},
      expectedCurrentVersionId: authorized.currentVersionId,
      sourceSnapshot: snapshot,
      signal,
      jobId,
    });
  } catch (err) {
    await settleDocumentStatus(deps, authorized, authorized.currentVersionId ? 'ready' : 'failed');
    throw err;
  }
  return existing === null || existing.status === 'disabled';
}

export async function disableStaleDocuments(
  deps: KnowledgeDeps,
  source: KnowledgeSourceRow,
  seen: ReadonlySet<string>,
  signal: AbortSignal,
): Promise<number> {
  const documents = await listAllPages((cursor) =>
    repo.knowledge.listDocuments(deps.db, {
      baseId: source.baseId,
      sourceConnectionId: source.id,
      status: 'ready',
      limit: LIST_PAGE_SIZE,
      cursor,
    }),
  );
  let disabled = 0;
  for (const document of documents) {
    checkAborted(signal);
    if (document.sourceId !== null && seen.has(document.sourceId)) continue;
    await disableSourceDocument(deps, document.id);
    disabled += 1;
  }
  return disabled;
}
