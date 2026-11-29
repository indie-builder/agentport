import { fail, KNOWLEDGE_BASE_NOT_FOUND_MESSAGE } from '@agentport/core';
import {
  type KnowledgeFaq,
  type KnowledgeFaqImportMetadata,
  type KnowledgeFaqImportMode,
  type KnowledgeFaqImportState,
  knowledgeFaqImportMetadataSchema,
} from '@agentport/shared';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Database, Transaction } from '../../client.js';
import * as s from '../../schema.js';
import * as c from '../crud.js';
import { assertKnowledgeDocumentQuota } from '../governance/budgets.js';
import { upsertManagedServer } from '../servers.js';
import {
  clampDocumentTitle,
  INSERT_CHUNK,
  type KnowledgeBaseRow,
  type KnowledgeDocumentRow,
  type KnowledgeVersionRow,
} from './bases.js';
import { createJob } from './sources.js';
import {
  type CreateVersionInput,
  createVersion,
  latestUnpublishedDraft,
  markVersionsPublishedTx,
  supersedeDraftVersionsTx,
} from './versions.js';

const FAQ_IMPORT_MAX_ITEMS = 500;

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

interface SaveFaqImportDraftsInput {
  baseId: string;
  importBatchId: string;
  mode: KnowledgeFaqImportMode;
  expectedState: KnowledgeFaqImportState[];
  drafts: FaqImportDraftInput[];
}

interface PublishFaqImportInput {
  baseId: string;
  importBatchId: string;
  items: Array<{ documentId: string; versionId: string; expectedVersionId: string | null }>;
}

type ImportChunkInput = Omit<
  typeof s.knowledgeChunks.$inferInsert,
  'baseId' | 'documentId' | 'versionId' | 'folderId' | 'embedding' | 'createdAt' | 'updatedAt'
>;
type ImportVersionInput = Omit<
  typeof s.knowledgeDocumentVersions.$inferInsert,
  'documentId' | 'embeddingProfileId' | 'createdAt'
> & { chunks: ImportChunkInput[] };
type ImportDocInput = Omit<
  typeof s.knowledgeDocuments.$inferInsert,
  | 'baseId'
  | 'sourceConnectionId'
  | 'createdAt'
  | 'updatedAt'
  | 'summaryStatus'
  | 'summaryVersionId'
  | 'summary'
  | 'summaryGeneratedAt'
  | 'summaryError'
> & { tagIds: string[]; versions: ImportVersionInput[] };
type ImportWikiPageInput = Omit<
  typeof s.knowledgeWikiPages.$inferInsert,
  'baseId' | 'createdAt' | 'updatedAt'
> & {
  versions: Array<Omit<typeof s.knowledgeWikiVersions.$inferInsert, 'pageId' | 'createdAt'>>;
  sources: Array<Omit<typeof s.knowledgeWikiSources.$inferInsert, 'id' | 'pageId' | 'createdAt'>>;
};

interface ImportKnowledgePackageInput {
  baseId: string;
  serverId: string;
  ownerBusinessId: string | null;
  base: Pick<
    KnowledgeBaseRow,
    | 'slug'
    | 'name'
    | 'description'
    | 'status'
    | 'settings'
    | 'embeddingProfileId'
    | 'rerankProfileId'
    | 'asrProfileId'
  >;
  folders: Array<Pick<typeof s.knowledgeFolders.$inferInsert, 'id' | 'parentId' | 'name' | 'path'>>;
  tags: Array<Pick<typeof s.knowledgeTags.$inferInsert, 'id' | 'name'>>;
  documents: ImportDocInput[];
  wikiPages: ImportWikiPageInput[];
}

const sameFaqState = (a: KnowledgeFaqImportState, b: KnowledgeFaqImportState) =>
  a.currentVersionId === b.currentVersionId &&
  a.latestDraftVersionId === b.latestDraftVersionId &&
  new Date(a.updatedAt).getTime() === new Date(b.updatedAt).getTime();

const lockFaqDocumentsTx = (tx: Transaction, baseId: string) =>
  tx
    .select()
    .from(s.knowledgeDocuments)
    .where(
      and(eq(s.knowledgeDocuments.baseId, baseId), eq(s.knowledgeDocuments.contentKind, 'faq')),
    )
    .orderBy(asc(s.knowledgeDocuments.id))
    .for('update');

async function faqStateSnapshot(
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
      (select v.id from knowledge_document_versions v where v.document_id = d.id and v.metadata ->> 'publication' = 'draft' ${exclude} order by v.version desc limit 1) as "latestDraftVersionId",
      d.updated_at as "updatedAt"
    from knowledge_documents d where d.base_id = ${baseId} and d.content_kind = 'faq' order by d.id
  `);
  return result.map((r) => ({
    documentId: r.documentId,
    currentVersionId: r.currentVersionId,
    latestDraftVersionId: r.latestDraftVersionId,
    updatedAt: new Date(r.updatedAt).toISOString(),
  }));
}

function verifyExpectedFaqState(
  input: SaveFaqImportDraftsInput,
  snapshot: KnowledgeFaqImportState[],
  snapshotById: Map<string, KnowledgeFaqImportState>,
) {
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
  if (snapshot.length > FAQ_IMPORT_MAX_ITEMS)
    fail('CONFLICT', `旧 FAQ 超过 ${FAQ_IMPORT_MAX_ITEMS} 条，无法整批替换`);
  const expectedIds = new Set(
    input.expectedState.map((entry) => entry.documentId).filter((id) => !addIds.has(id)),
  );
  if (
    expectedIds.size !== snapshot.length ||
    snapshot.some((entry) => !expectedIds.has(entry.documentId))
  )
    fail('CONFLICT_STALE', '旧 FAQ 集合已变化，请重新读取后再导入');
  return snapshot;
}

export const saveFaqImportDrafts = (db: Database, input: SaveFaqImportDraftsInput) =>
  db.transaction(async (tx) => {
    const base = await c.getById(tx, s.knowledgeBases, input.baseId);
    if (!base) fail('NOT_FOUND', KNOWLEDGE_BASE_NOT_FOUND_MESSAGE);
    if (input.drafts.length === 0) fail('INVALID_INPUT', '导入批次没有可写入的 FAQ');
    if (input.drafts.length > FAQ_IMPORT_MAX_ITEMS)
      fail('PAYLOAD_TOO_LARGE', `FAQ 导入最多 ${FAQ_IMPORT_MAX_ITEMS} 条`);
    if (new Set(input.drafts.map((d) => d.documentId)).size !== input.drafts.length)
      fail('INVALID_INPUT', '导入批次存在重复 FAQ 文档');
    const existingById = c.indexBy(await lockFaqDocumentsTx(tx, input.baseId), (d) => d.id);
    const snapshot = await faqStateSnapshot(tx, input.baseId);
    const snapshotById = c.indexBy(snapshot, (entry) => entry.documentId);
    const replaceTargets = verifyExpectedFaqState(input, snapshot, snapshotById);
    const items: Array<{ documentId: string; expectedVersionId: string | null; jobId: string }> =
      [];
    for (const draft of input.drafts) {
      const existing = existingById.get(draft.documentId);
      let parentVersionId: string | null = null;
      if (draft.operation === 'add') {
        if (existing) fail('CONFLICT_STALE', 'FAQ 已存在，请刷新后重试');
        await tx.insert(s.knowledgeDocuments).values({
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
    if (!document || !version || version.documentId !== item.documentId)
      fail('NOT_FOUND', 'FAQ 草稿版本不存在或不属于该文档');
    if (version.embeddingProfileId !== base.embeddingProfileId)
      fail('CONFLICT', 'FAQ 草稿与知识库 embedding 模型不一致，请重新导入');
    const parsed = knowledgeFaqImportMetadataSchema.safeParse(version.metadata.faqImport);
    if (!parsed.success || parsed.data.batchId !== input.importBatchId)
      fail('CONFLICT', 'FAQ 版本不属于该导入批次');
    const metadata = parsed.data;
    if (metadata.expectedVersionId !== item.expectedVersionId)
      fail('CONFLICT_STALE', 'FAQ 保存时的线上版本已变化，请刷新后重试');
    mode ??= metadata.mode;
    if (mode !== metadata.mode) fail('CONFLICT', '同一批次不能混用 append 与 replace');
    replaceTargets ??= metadata.replaceTargets;
    const [job] = await tx
      .select({ status: s.knowledgeJobs.status })
      .from(s.knowledgeJobs)
      .where(
        and(
          eq(s.knowledgeJobs.baseId, input.baseId),
          eq(s.knowledgeJobs.documentId, item.documentId),
          eq(s.knowledgeJobs.type, 'ingest'),
          sql`${s.knowledgeJobs.payload} ->> 'versionId' = ${version.id}`,
        ),
      )
      .orderBy(desc(s.knowledgeJobs.createdAt), desc(s.knowledgeJobs.id))
      .limit(1);
    if (job?.status !== 'succeeded') fail('CONFLICT', 'FAQ 草稿索引尚未完成');
    if (!(await c.existsWhere(tx, s.knowledgeChunks, eq(s.knowledgeChunks.versionId, version.id))))
      fail('CONFLICT', 'FAQ 草稿索引尚未就绪');
    if (document.currentVersionId !== item.expectedVersionId)
      fail('CONFLICT_STALE', 'FAQ 线上版本已变化，请刷新后重试');
    const [latestBatch] = await tx
      .select({ id: s.knowledgeDocumentVersions.id })
      .from(s.knowledgeDocumentVersions)
      .where(
        and(
          eq(s.knowledgeDocumentVersions.documentId, item.documentId),
          sql`${s.knowledgeDocumentVersions.metadata} -> 'faqImport' ->> 'batchId' = ${input.importBatchId}`,
        ),
      )
      .orderBy(desc(s.knowledgeDocumentVersions.version))
      .limit(1);
    if (latestBatch?.id !== version.id)
      fail('CONFLICT_STALE', 'FAQ 批次存在更新的草稿，请刷新后重试');
    if ((await latestUnpublishedDraft(tx, document))?.id !== version.id)
      fail('CONFLICT_STALE', 'FAQ 草稿已被更新的草稿取代，请刷新后重试');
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
) {
  if (!replaceTargets) fail('CONFLICT', '替换批次缺少旧 FAQ 快照');
  if (replaceTargets.length > FAQ_IMPORT_MAX_ITEMS)
    fail('CONFLICT', `旧 FAQ 超过 ${FAQ_IMPORT_MAX_ITEMS} 条，无法整批替换`);
  const targetIds = new Set(replaceTargets.map((entry) => entry.documentId));
  const oldSnapshot = (await faqStateSnapshot(tx, baseId, importBatchId)).filter(
    (entry) => targetIds.has(entry.documentId) || !itemIds.has(entry.documentId),
  );
  if (
    oldSnapshot.length !== replaceTargets.length ||
    oldSnapshot.some((entry) => !targetIds.has(entry.documentId))
  )
    fail('CONFLICT_STALE', '旧 FAQ 集合已变化，请刷新后重试');
  const byId = c.indexBy(oldSnapshot, (entry) => entry.documentId);
  for (const target of replaceTargets) {
    const current = byId.get(target.documentId);
    if (!current || !sameFaqState(current, target))
      fail('CONFLICT_STALE', '旧 FAQ 已变化，请刷新后重试');
  }
  return replaceTargets;
}

export const publishFaqImport = (db: Database, input: PublishFaqImportInput) =>
  db.transaction(async (tx) => {
    if (input.items.length === 0) fail('INVALID_INPUT', '没有可发布的 FAQ');
    const itemIds = new Set(input.items.map((item) => item.documentId));
    if (itemIds.size !== input.items.length) fail('INVALID_INPUT', '批发布存在重复 FAQ 文档');
    const base = await c.getById(tx, s.knowledgeBases, input.baseId);
    if (!base) fail('NOT_FOUND', KNOWLEDGE_BASE_NOT_FOUND_MESSAGE);
    if (base.status !== 'active') fail('CONFLICT', '知识库已停用，不能发布 FAQ 批次');
    const documentById = c.indexBy(await lockFaqDocumentsTx(tx, input.baseId), (d) => d.id);
    const versionById = c.indexBy(
      await c.listWhere(
        tx,
        s.knowledgeDocumentVersions,
        inArray(
          s.knowledgeDocumentVersions.id,
          input.items.map((i) => i.versionId),
        ),
      ),
      (v) => v.id,
    );
    const coverage = await tx.execute<{ documentId: string }>(sql`
      select distinct v.document_id as "documentId" from knowledge_document_versions v join knowledge_documents d on d.id = v.document_id
      where d.base_id = ${input.baseId} and d.content_kind = 'faq' and v.metadata -> 'faqImport' ->> 'batchId' = ${input.importBatchId} and v.id is distinct from d.current_version_id
    `);
    if (coverage.length !== itemIds.size || coverage.some((r) => !itemIds.has(r.documentId)))
      fail('CONFLICT_STALE', '导入批次不完整或已发布，请刷新后重试');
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
      const row = await c.updateById(tx, s.knowledgeDocuments, item.documentId, {
        currentVersionId: item.versionId,
        contentHash: version.blobSha256,
        status: enabled ? 'ready' : 'disabled',
        disabledReason: enabled ? null : 'manual',
        updatedAt: new Date(),
      });
      if (!row) fail('NOT_FOUND', 'FAQ 不存在，可能已被删除');
      published.push(row);
    }
    if (verifiedTargets) {
      const deletedIds = verifiedTargets.map((t) => t.documentId).filter((id) => !itemIds.has(id));
      if (deletedIds.length > 0)
        await tx.delete(s.knowledgeDocuments).where(inArray(s.knowledgeDocuments.id, deletedIds));
    }
    return published;
  });

async function importDocumentTx(
  tx: Transaction,
  baseId: string,
  embeddingProfileId: string,
  document: ImportDocInput,
) {
  const { versions, tagIds, currentVersionId, ...docFields } = document;
  await tx
    .insert(s.knowledgeDocuments)
    .values({ ...docFields, baseId, sourceConnectionId: null, currentVersionId: null });
  for (const version of versions) {
    const { chunks, parentVersionId: _parent, ...versionFields } = version;
    await tx.insert(s.knowledgeDocumentVersions).values({
      ...versionFields,
      documentId: document.id,
      parentVersionId: null,
      embeddingProfileId,
    });
    for (let offset = 0; offset < chunks.length; offset += INSERT_CHUNK) {
      await tx.insert(s.knowledgeChunks).values(
        chunks.slice(offset, offset + INSERT_CHUNK).map((chunk) => ({
          ...chunk,
          baseId,
          documentId: document.id,
          versionId: version.id,
          folderId: document.folderId,
          embedding: null,
        })),
      );
    }
  }
  for (const v of versions) {
    if (v.parentVersionId !== null)
      await c.updateById(tx, s.knowledgeDocumentVersions, v.id, {
        parentVersionId: v.parentVersionId,
      });
  }
  if (currentVersionId !== null)
    await c.updateById(tx, s.knowledgeDocuments, document.id, { currentVersionId });
  if (tagIds.length > 0)
    await tx
      .insert(s.knowledgeDocumentTags)
      .values(tagIds.map((tagId) => ({ documentId: document.id, tagId })));
}

export const importKnowledgePackage = (db: Database, input: ImportKnowledgePackageInput) =>
  db.transaction(async (tx) => {
    await upsertManagedServer(tx, {
      kind: 'knowledge',
      resourceId: input.baseId,
      slug: input.base.slug,
      ownerBusinessId: input.ownerBusinessId,
      serverId: input.serverId,
    });
    await tx.insert(s.knowledgeBases).values({
      id: input.baseId,
      serverId: input.serverId,
      ownerBusinessId: input.ownerBusinessId,
      ...input.base,
    });
    await assertKnowledgeDocumentQuota(tx, input.baseId, input.documents.length);
    for (const folder of [...input.folders].sort((a, b) => a.path.length - b.path.length))
      await tx.insert(s.knowledgeFolders).values({ baseId: input.baseId, ...folder });
    if (input.tags.length > 0)
      await tx
        .insert(s.knowledgeTags)
        .values(input.tags.map((tag) => ({ baseId: input.baseId, ...tag })));
    for (const document of input.documents)
      await importDocumentTx(tx, input.baseId, input.base.embeddingProfileId, document);
    for (const page of input.wikiPages) {
      const { versions, sources, currentVersionId, parentId: _parentId, ...pageFields } = page;
      await tx
        .insert(s.knowledgeWikiPages)
        .values({ ...pageFields, baseId: input.baseId, parentId: null, currentVersionId: null });
      for (const version of versions)
        await tx.insert(s.knowledgeWikiVersions).values({ pageId: page.id, ...version });
      if (currentVersionId !== null)
        await c.updateById(tx, s.knowledgeWikiPages, page.id, { currentVersionId });
      if (sources.length > 0)
        await tx
          .insert(s.knowledgeWikiSources)
          .values(sources.map((source) => ({ pageId: page.id, ...source })));
    }
    for (const page of input.wikiPages) {
      if (page.parentId !== null)
        await c.updateById(tx, s.knowledgeWikiPages, page.id, { parentId: page.parentId });
    }
  });
