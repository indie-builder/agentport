import { fail, KNOWLEDGE_BASE_NOT_FOUND_MESSAGE } from '@agentport/core';
import {
  type KnowledgeFaqImportMetadata,
  type KnowledgeFaqImportMode,
  type KnowledgeFaqImportState,
  knowledgeFaqImportMetadataSchema,
} from '@agentport/shared';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Database, Transaction } from '../../client.js';
import {
  knowledgeBases,
  knowledgeChunks,
  knowledgeDocuments,
  knowledgeDocumentVersions,
  knowledgeJobs,
} from '../../schema.js';
import { existsWhere, firstOrNull, getById, indexBy } from '../crud.js';
import {
  FAQ_IMPORT_MAX_ITEMS,
  faqStateSnapshot,
  lockFaqDocumentsTx,
  sameFaqState,
} from './faq-import.js';
import type { KnowledgeBaseRow, KnowledgeDocumentRow, KnowledgeVersionRow } from './shared.js';
import {
  latestUnpublishedDraft,
  markVersionsPublishedTx,
  supersedeDraftVersionsTx,
} from './versions.js';

export interface PublishFaqImportInput {
  baseId: string;
  importBatchId: string;
  items: Array<{ documentId: string; versionId: string; expectedVersionId: string | null }>;
}

async function verifyFaqPublishItemsTx(
  tx: Transaction,
  base: KnowledgeBaseRow,
  input: PublishFaqImportInput,
  documentById: Map<string, KnowledgeDocumentRow>,
  versionById: Map<string, KnowledgeVersionRow>,
) {
  let mode: KnowledgeFaqImportMode | null = null;
  let replaceTargets: KnowledgeFaqImportState[] | undefined;
  const metadataByDocument = new Map<string, KnowledgeFaqImportMetadata>();
  for (const item of input.items) {
    const document = documentById.get(item.documentId);
    const version = versionById.get(item.versionId);
    if (!document || !version || version.documentId !== item.documentId) {
      fail('NOT_FOUND', 'FAQ 草稿版本不存在或不属于该文档');
    }
    if (version.embeddingProfileId !== base.embeddingProfileId) {
      fail('CONFLICT', 'FAQ 草稿与知识库 embedding 模型不一致，请重新导入');
    }
    const parsed = knowledgeFaqImportMetadataSchema.safeParse(version.metadata.faqImport);
    if (!parsed.success || parsed.data.batchId !== input.importBatchId) {
      fail('CONFLICT', 'FAQ 版本不属于该导入批次');
    }
    const metadata = parsed.data;
    if (metadata.expectedVersionId !== item.expectedVersionId) {
      fail('CONFLICT_STALE', 'FAQ 保存时的线上版本已变化，请刷新后重试');
    }
    mode ??= metadata.mode;
    if (mode !== metadata.mode) fail('CONFLICT', '同一批次不能混用 append 与 replace');
    replaceTargets ??= metadata.replaceTargets;
    const job = firstOrNull(
      await tx
        .select({ status: knowledgeJobs.status })
        .from(knowledgeJobs)
        .where(
          and(
            eq(knowledgeJobs.baseId, input.baseId),
            eq(knowledgeJobs.documentId, item.documentId),
            eq(knowledgeJobs.type, 'ingest'),
            sql`${knowledgeJobs.payload} ->> 'versionId' = ${version.id}`,
          ),
        )
        .orderBy(desc(knowledgeJobs.createdAt), desc(knowledgeJobs.id))
        .limit(1),
    );
    if (job?.status !== 'succeeded') fail('CONFLICT', 'FAQ 草稿索引尚未完成');
    if (!(await existsWhere(tx, knowledgeChunks, eq(knowledgeChunks.versionId, version.id)))) {
      fail('CONFLICT', 'FAQ 草稿索引尚未就绪');
    }
    if (document.currentVersionId !== item.expectedVersionId) {
      fail('CONFLICT_STALE', 'FAQ 线上版本已变化，请刷新后重试');
    }
    const latestBatch = firstOrNull(
      await tx
        .select({ id: knowledgeDocumentVersions.id })
        .from(knowledgeDocumentVersions)
        .where(
          and(
            eq(knowledgeDocumentVersions.documentId, item.documentId),
            sql`${knowledgeDocumentVersions.metadata} -> 'faqImport' ->> 'batchId' = ${input.importBatchId}`,
          ),
        )
        .orderBy(desc(knowledgeDocumentVersions.version))
        .limit(1),
    );
    if (latestBatch?.id !== version.id) {
      fail('CONFLICT_STALE', 'FAQ 批次存在更新的草稿，请刷新后重试');
    }
    if ((await latestUnpublishedDraft(tx, document))?.id !== version.id) {
      fail('CONFLICT_STALE', 'FAQ 草稿已被更新的草稿取代，请刷新后重试');
    }
    metadataByDocument.set(item.documentId, metadata);
  }
  return { mode, replaceTargets, metadataByDocument };
}

async function verifyReplaceTargetsTx(
  tx: Transaction,
  baseId: string,
  importBatchId: string,
  replaceTargets: KnowledgeFaqImportState[] | undefined,
  itemIds: Set<string>,
): Promise<KnowledgeFaqImportState[]> {
  if (!replaceTargets) fail('CONFLICT', '替换批次缺少旧 FAQ 快照');
  if (replaceTargets.length > FAQ_IMPORT_MAX_ITEMS) {
    fail('CONFLICT', `旧 FAQ 超过 ${FAQ_IMPORT_MAX_ITEMS} 条，无法整批替换`);
  }
  const targetIds = new Set(replaceTargets.map((s) => s.documentId));
  const snapshot = await faqStateSnapshot(tx, baseId, importBatchId);
  const oldSnapshot = snapshot.filter(
    (s) => targetIds.has(s.documentId) || !itemIds.has(s.documentId),
  );
  if (
    oldSnapshot.length !== replaceTargets.length ||
    oldSnapshot.some((s) => !targetIds.has(s.documentId))
  ) {
    fail('CONFLICT_STALE', '旧 FAQ 集合已变化，请刷新后重试');
  }
  const byId = indexBy(oldSnapshot, (s) => s.documentId);
  for (const target of replaceTargets) {
    const current = byId.get(target.documentId);
    if (!current || !sameFaqState(current, target))
      fail('CONFLICT_STALE', '旧 FAQ 已变化，请刷新后重试');
  }
  return replaceTargets;
}

export async function publishFaqImport(
  db: Database,
  input: PublishFaqImportInput,
): Promise<KnowledgeDocumentRow[]> {
  return db.transaction(async (tx) => {
    if (input.items.length === 0) fail('INVALID_INPUT', '没有可发布的 FAQ');
    const itemIds = new Set(input.items.map((item) => item.documentId));
    if (itemIds.size !== input.items.length) fail('INVALID_INPUT', '批发布存在重复 FAQ 文档');
    const base = await getById(tx, knowledgeBases, input.baseId);
    if (!base) fail('NOT_FOUND', KNOWLEDGE_BASE_NOT_FOUND_MESSAGE);
    if (base.status !== 'active') fail('CONFLICT', '知识库已停用，不能发布 FAQ 批次');

    const documentById = indexBy(await lockFaqDocumentsTx(tx, input.baseId), (d) => d.id);
    const versionById = indexBy(
      await tx
        .select()
        .from(knowledgeDocumentVersions)
        .where(
          inArray(
            knowledgeDocumentVersions.id,
            input.items.map((i) => i.versionId),
          ),
        ),
      (v) => v.id,
    );
    const coverage = await tx.execute<{ documentId: string }>(sql`
      select distinct v.document_id as "documentId"
      from knowledge_document_versions v join knowledge_documents d on d.id = v.document_id
      where d.base_id = ${input.baseId} and d.content_kind = 'faq'
        and v.metadata -> 'faqImport' ->> 'batchId' = ${input.importBatchId}
        and v.id is distinct from d.current_version_id
    `);
    if (coverage.length !== itemIds.size || coverage.some((r) => !itemIds.has(r.documentId))) {
      fail('CONFLICT_STALE', '导入批次不完整或已发布，请刷新后重试');
    }

    const { mode, replaceTargets, metadataByDocument } = await verifyFaqPublishItemsTx(
      tx,
      base,
      input,
      documentById,
      versionById,
    );
    const verifiedTargets =
      mode === 'replace'
        ? await verifyReplaceTargetsTx(
            tx,
            input.baseId,
            input.importBatchId,
            replaceTargets,
            itemIds,
          )
        : undefined;

    await markVersionsPublishedTx(
      tx,
      input.items.map((item) => item.versionId),
    );
    for (const item of input.items)
      await supersedeDraftVersionsTx(tx, item.documentId, item.versionId);

    const published: KnowledgeDocumentRow[] = [];
    for (const item of input.items) {
      const metadata = metadataByDocument.get(item.documentId);
      const version = versionById.get(item.versionId);
      if (!metadata || !version) fail('CONFLICT', 'FAQ 导入元数据或草稿缺失');
      const current = documentById.get(item.documentId);
      const enabled =
        current?.status === 'disabled' && current.disabledReason === 'manual'
          ? false
          : metadata.enabled;
      const row = firstOrNull(
        await tx
          .update(knowledgeDocuments)
          .set({
            currentVersionId: item.versionId,
            contentHash: version.blobSha256,
            status: enabled ? 'ready' : 'disabled',
            disabledReason: enabled ? null : 'manual',
            updatedAt: new Date(),
          })
          .where(eq(knowledgeDocuments.id, item.documentId))
          .returning(),
      );
      if (!row) fail('NOT_FOUND', 'FAQ 不存在，可能已被删除');
      published.push(row);
    }

    if (verifiedTargets) {
      const deletedIds = verifiedTargets.map((t) => t.documentId).filter((id) => !itemIds.has(id));
      if (deletedIds.length > 0) {
        await tx.delete(knowledgeDocuments).where(inArray(knowledgeDocuments.id, deletedIds));
      }
    }
    return published;
  });
}
