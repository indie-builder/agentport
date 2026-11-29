import { fail, KNOWLEDGE_BASE_NOT_FOUND_MESSAGE } from '@agentport/core';
import type {
  KnowledgeFaq,
  KnowledgeFaqImportMetadata,
  KnowledgeFaqImportMode,
  KnowledgeFaqImportState,
} from '@agentport/shared';
import { and, asc, eq, sql } from 'drizzle-orm';
import type { Database, Transaction } from '../../client.js';
import { knowledgeBases, knowledgeDocuments } from '../../schema.js';
import { getById, indexBy } from '../crud.js';
import { createJob } from './jobs.js';
import { clampDocumentTitle } from './shared.js';
import { type CreateVersionInput, createVersion } from './versions.js';

export const FAQ_IMPORT_MAX_ITEMS = 500;

export function sameFaqState(a: KnowledgeFaqImportState, b: KnowledgeFaqImportState): boolean {
  return (
    a.currentVersionId === b.currentVersionId &&
    a.latestDraftVersionId === b.latestDraftVersionId &&
    new Date(a.updatedAt).getTime() === new Date(b.updatedAt).getTime()
  );
}

export async function lockFaqDocumentsTx(tx: Transaction, baseId: string) {
  return tx
    .select()
    .from(knowledgeDocuments)
    .where(and(eq(knowledgeDocuments.baseId, baseId), eq(knowledgeDocuments.contentKind, 'faq')))
    .orderBy(asc(knowledgeDocuments.id))
    .for('update');
}

export async function faqStateSnapshot(
  tx: Transaction,
  baseId: string,
  excludeBatchId?: string,
): Promise<KnowledgeFaqImportState[]> {
  const exclude =
    excludeBatchId === undefined
      ? sql``
      : sql`and coalesce(v.metadata -> 'faqImport' ->> 'batchId', '') <> ${excludeBatchId}`;
  const result = await tx.execute<{
    documentId: string;
    currentVersionId: string | null;
    latestDraftVersionId: string | null;
    updatedAt: Date | string;
  }>(sql`
    select d.id as "documentId", d.current_version_id as "currentVersionId",
      (select v.id from knowledge_document_versions v
        where v.document_id = d.id and v.metadata ->> 'publication' = 'draft' ${exclude}
        order by v.version desc limit 1) as "latestDraftVersionId",
      d.updated_at as "updatedAt"
    from knowledge_documents d
    where d.base_id = ${baseId} and d.content_kind = 'faq'
    order by d.id
  `);
  return result.map((row) => ({
    documentId: row.documentId,
    currentVersionId: row.currentVersionId,
    latestDraftVersionId: row.latestDraftVersionId,
    updatedAt: new Date(row.updatedAt).toISOString(),
  }));
}

export interface FaqImportDraftInput {
  operation: 'add' | 'merge';
  documentId: string;
  faq: KnowledgeFaq;
  enabled: boolean;
  version: Omit<
    CreateVersionInput,
    'documentId' | 'origin' | 'parentVersionId' | 'metadata' | 'faq' | 'embeddingProfileId'
  > & { id: string };
  title?: string;
  folderId?: string | null;
}

export interface SaveFaqImportDraftsInput {
  baseId: string;
  importBatchId: string;
  mode: KnowledgeFaqImportMode;
  expectedState: KnowledgeFaqImportState[];
  drafts: FaqImportDraftInput[];
}

export interface SaveFaqImportDraftsResult {
  items: Array<{ documentId: string; expectedVersionId: string | null; jobId: string }>;
}

function verifyExpectedFaqState(
  input: SaveFaqImportDraftsInput,
  snapshot: KnowledgeFaqImportState[],
  snapshotById: Map<string, KnowledgeFaqImportState>,
): KnowledgeFaqImportState[] | undefined {
  const addIds = new Set(
    input.drafts.filter((d) => d.operation === 'add').map((d) => d.documentId),
  );
  for (const state of input.expectedState) {
    if (addIds.has(state.documentId)) continue;
    const current = snapshotById.get(state.documentId);
    if (!current || !sameFaqState(current, state))
      fail('CONFLICT_STALE', 'FAQ 已变化，请重新读取后再导入');
  }
  if (input.mode !== 'replace') return undefined;
  if (snapshot.length > FAQ_IMPORT_MAX_ITEMS) {
    fail('CONFLICT', `旧 FAQ 超过 ${FAQ_IMPORT_MAX_ITEMS} 条，无法整批替换`);
  }
  const expectedIds = new Set(
    input.expectedState.map((s) => s.documentId).filter((id) => !addIds.has(id)),
  );
  if (
    expectedIds.size !== snapshot.length ||
    snapshot.some((s) => !expectedIds.has(s.documentId))
  ) {
    fail('CONFLICT_STALE', '旧 FAQ 集合已变化，请重新读取后再导入');
  }
  return snapshot;
}

export async function saveFaqImportDrafts(
  db: Database,
  input: SaveFaqImportDraftsInput,
): Promise<SaveFaqImportDraftsResult> {
  return db.transaction(async (tx) => {
    const base = await getById(tx, knowledgeBases, input.baseId);
    if (!base) fail('NOT_FOUND', KNOWLEDGE_BASE_NOT_FOUND_MESSAGE);
    if (input.drafts.length === 0) fail('INVALID_INPUT', '导入批次没有可写入的 FAQ');
    if (input.drafts.length > FAQ_IMPORT_MAX_ITEMS) {
      fail('PAYLOAD_TOO_LARGE', `FAQ 导入最多 ${FAQ_IMPORT_MAX_ITEMS} 条`);
    }
    if (new Set(input.drafts.map((d) => d.documentId)).size !== input.drafts.length) {
      fail('INVALID_INPUT', '导入批次存在重复 FAQ 文档');
    }

    const existingById = indexBy(await lockFaqDocumentsTx(tx, input.baseId), (d) => d.id);
    const snapshot = await faqStateSnapshot(tx, input.baseId);
    const snapshotById = indexBy(snapshot, (state) => state.documentId);
    const replaceTargets = verifyExpectedFaqState(input, snapshot, snapshotById);

    const items: SaveFaqImportDraftsResult['items'] = [];
    for (const draft of input.drafts) {
      const existing = existingById.get(draft.documentId);
      let parentVersionId: string | null = null;
      if (draft.operation === 'add') {
        if (existing) fail('CONFLICT_STALE', 'FAQ 已存在，请刷新后重试');
        await tx.insert(knowledgeDocuments).values({
          id: draft.documentId,
          baseId: input.baseId,
          folderId: draft.folderId ?? null,
          title: clampDocumentTitle(draft.title ?? draft.faq.question),
          sourceType: 'manual',
          mimeType: draft.version.mimeType,
          sizeBytes: draft.version.sizeBytes,
          contentKind: 'faq',
          metadata: { originalFilename: draft.version.originalFilename },
        });
      } else {
        if (!existing) fail('CONFLICT_STALE', 'FAQ 不存在或已删除');
        parentVersionId =
          snapshotById.get(draft.documentId)?.latestDraftVersionId ?? existing.currentVersionId;
      }

      const job = await createJob(tx, {
        type: 'ingest',
        baseId: input.baseId,
        documentId: draft.documentId,
        sourceId: null,
        payload: {
          type: 'ingest',
          documentId: draft.documentId,
          publish: 'draft',
          versionId: draft.version.id,
        },
      });
      const expectedVersionId = existing?.currentVersionId ?? null;
      const faqImport: KnowledgeFaqImportMetadata = {
        batchId: input.importBatchId,
        mode: input.mode,
        enabled: draft.enabled,
        expectedVersionId,
        ...(replaceTargets === undefined ? {} : { replaceTargets }),
      };
      await createVersion(tx, {
        ...draft.version,
        id: draft.version.id,
        documentId: draft.documentId,
        origin: 'faq',
        parentVersionId,
        metadata: { publication: 'draft', faqImport, faqImportJobId: job.id },
        faq: draft.faq,
        embeddingProfileId: base.embeddingProfileId,
      });
      items.push({ documentId: draft.documentId, expectedVersionId, jobId: job.id });
    }
    return { items };
  });
}
