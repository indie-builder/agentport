import { fail, KNOWLEDGE_BASE_NOT_FOUND_MESSAGE } from '@agentport/core';
import {
  knowledgeFaqImportMetadataSchema,
  type KnowledgeFaqImportMode,
  type KnowledgeFaqImportState,
} from '@agentport/shared';
import { and, asc, eq, inArray, notInArray, sql } from 'drizzle-orm';

import type { Database, DbHandle, Transaction } from '../client.js';
import * as S from '../schema.js';
import * as C from './crud.js';
import * as KB from './knowledge-bases.js';
import { bulkPublishFaqDocsTx, type FaqImportDraftInput, insertFaqDraftBatchTx } from './knowledge-faq-batch.js';
import {
  type AuditEntry,
  conflict,
  DISABLED_MANUAL,
  type DocRow,
  READY_CLEAR,
  setDraftPubTx,
  stale,
  versions,
} from './knowledge-versions.js';

export type { FaqImportDraftInput };

const { knowledgeBases: kb, knowledgeDocuments: kd, knowledgeDocumentVersions: kdv } = S;

const FAQ_MAX = 500;
const sqlIn = (ids: string[]) =>
  sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  );
const sameIdSet = (a: Iterable<string>, b: Set<string>) => {
  const arr = [...a];
  return arr.length === b.size && arr.every((id) => b.has(id));
};

function assertFaqBatch<T extends { documentId: string }>(items: T[], emptyMsg: string, dupMsg: string, max?: number) {
  if (!items.length) fail('INVALID_INPUT', emptyMsg);
  if (max !== undefined && items.length > max) fail('PAYLOAD_TOO_LARGE', `FAQ 导入最多 ${max} 条`);
  const ids = new Set(items.map((x) => x.documentId));
  if (ids.size !== items.length) fail('INVALID_INPUT', dupMsg);
  return ids;
}

function assertFaqReplaceSet(curIds: string[], expIds: Set<string>, total: number, retrySuffix: string) {
  conflict(total > FAQ_MAX, `旧 FAQ 超过 ${FAQ_MAX} 条，无法整批替换`);
  stale(!sameIdSet(curIds, expIds), `旧 FAQ 集合已变化，请${retrySuffix}`);
}

type FaqImportBase = { baseId: string; importBatchId: string; audit?: AuditEntry };
type FaqTxCtx = { tx: Transaction; base: typeof kb.$inferSelect; faqDocs: DocRow[]; docById: Map<string, DocRow> };

const faqTx = <T>(
  db: DbHandle,
  base: FaqImportBase,
  inactiveMsg: string,
  fn: (ctx: FaqTxCtx) => Promise<T>,
  afterBase?: () => void,
) =>
  db.transaction(async (tx) => {
    const row =
      (await C.forShare(tx, kb, eq(kb.id, base.baseId))) ?? fail('NOT_FOUND', KNOWLEDGE_BASE_NOT_FOUND_MESSAGE);
    conflict(row.status !== 'active', inactiveMsg);
    afterBase?.();
    const faqDocs = await tx
      .select()
      .from(kd)
      .where(and(eq(kd.baseId, base.baseId), eq(kd.contentKind, 'faq')))
      .orderBy(asc(kd.id))
      .for('update');
    const res = await fn({ tx, base: row, faqDocs, docById: new Map(faqDocs.map((d) => [d.id, d])) });
    await KB.auditInTx(tx, base.audit, base.baseId);
    return res;
  });

type FaqStateRow = Omit<KnowledgeFaqImportState, 'updatedAt'> & { updatedAt: Date | string };
async function loadFaqStatesTx(tx: Transaction, baseId: string, excludeBatchId?: string) {
  const excl = excludeBatchId
    ? sql`and coalesce(v.metadata -> 'faqImport' ->> 'batchId', '') <> ${excludeBatchId}`
    : sql``;
  const rows = (await tx.execute(sql`
    select d.id as "documentId", d.current_version_id as "currentVersionId",
      (select v.id from knowledge_document_versions v
       where v.document_id = d.id and v.metadata ->> 'publication' = 'draft' ${excl}
       order by v.version desc limit 1) as "latestDraftVersionId",
      d.updated_at as "updatedAt"
    from knowledge_documents d where d.base_id = ${baseId} and d.content_kind = 'faq' order by d.id`)) as FaqStateRow[];
  const list = rows.map((r) => ({ ...r, updatedAt: new Date(r.updatedAt).toISOString() }));
  return { list, byId: new Map(list.map((s) => [s.documentId, s])) };
}

const sameFaqState = (a: KnowledgeFaqImportState, b?: KnowledgeFaqImportState) =>
  b?.currentVersionId === a.currentVersionId &&
  b.latestDraftVersionId === a.latestDraftVersionId &&
  Date.parse(b.updatedAt) === Date.parse(a.updatedAt);

const assertFaqStatesMatch = (
  exp: KnowledgeFaqImportState[],
  byId: Map<string, KnowledgeFaqImportState>,
  msg: string,
  skip?: Set<string>,
) =>
  stale(
    exp.some((s) => !skip?.has(s.documentId) && !sameFaqState(s, byId.get(s.documentId))),
    msg,
  );

export const saveFaqImportDrafts = (
  db: DbHandle,
  i: FaqImportBase & {
    mode: KnowledgeFaqImportMode;
    expectedState: KnowledgeFaqImportState[];
    drafts: FaqImportDraftInput[];
  },
) =>
  faqTx(
    db,
    i,
    '知识库已禁用，启用后再编辑 FAQ',
    async ({ tx, base, docById: existById }) => {
      const { list: snap, byId: snapById } = await loadFaqStatesTx(tx, i.baseId);
      const addIds = new Set(i.drafts.filter((d) => d.operation === 'add').map((d) => d.documentId));
      assertFaqStatesMatch(i.expectedState, snapById, 'FAQ 已变化，请重新读取后再导入', addIds);
      let replaceTargets: KnowledgeFaqImportState[] | undefined;
      if (i.mode === 'replace') {
        const expIds = new Set(i.expectedState.map((s) => s.documentId).filter((id) => !addIds.has(id)));
        const snapIds = snap.map((s) => s.documentId);
        assertFaqReplaceSet(snapIds, expIds, snap.length, '重新读取后再导入');
        replaceTargets = snap;
      }
      const docDef = { baseId: i.baseId, sourceType: 'manual' as const, contentKind: 'faq' as const };
      const addRows = [];
      for (const d of i.drafts) {
        const [ex, isAdd] = [existById.get(d.documentId), d.operation === 'add'];
        stale(isAdd ? Boolean(ex) : !ex, isAdd ? 'FAQ 已存在，请刷新后重试' : 'FAQ 不存在或已删除');
        if (!isAdd) continue;
        const [id, folderId, title] = [
          d.documentId,
          d.folderId ?? null,
          KB.clampDocumentTitle(d.title ?? d.faq.question),
        ];
        const { mimeType, sizeBytes, originalFilename } = d.version;
        addRows.push({ ...docDef, id, folderId, title, mimeType, sizeBytes, metadata: { originalFilename } });
      }
      if (addRows.length) await C.insertBatched(tx, kd, addRows);
      const items = await insertFaqDraftBatchTx(tx, {
        baseId: i.baseId,
        importBatchId: i.importBatchId,
        mode: i.mode,
        embeddingProfileId: base.embeddingProfileId,
        replaceTargets,
        drafts: i.drafts,
        existById,
        snapById,
      });
      return { items };
    },
    () => assertFaqBatch(i.drafts, '导入批次没有可写入的 FAQ', '导入批次存在重复 FAQ 文档', FAQ_MAX),
  );

type FaqPublishCheck = { id: string; hasChunks: boolean } & Record<
  'jobStatus' | 'latestBatchId' | 'latestDraftId',
  string | null
>;

export const publishFaqImport = (
  db: Database,
  i: FaqImportBase & { items: Array<{ documentId: string; versionId: string; expectedVersionId: string | null }> },
) => {
  const itemIds = assertFaqBatch(i.items, '没有可发布的 FAQ', '批发布存在重复 FAQ 文档');
  return faqTx(db, i, '知识库已停用，不能发布 FAQ 批次', async ({ tx, base, faqDocs, docById }) => {
    const verIds = i.items.map((x) => x.versionId);
    const verById = await versions.byIds(tx, verIds);
    const covRows = await tx.execute<{ documentId: string }>(sql`
      select distinct v.document_id as "documentId" from knowledge_document_versions v join knowledge_documents d on d.id = v.document_id
      where d.base_id = ${i.baseId} and d.content_kind = 'faq' and v.metadata -> 'faqImport' ->> 'batchId' = ${i.importBatchId} and v.id is distinct from d.current_version_id`);
    const covIds = covRows.map((r) => r.documentId);
    stale(!sameIdSet(covIds, itemIds), '导入批次不完整或已发布，请刷新后重试');
    const checkRows = (await tx.execute(sql`
      select v.id,
        (select j.status from knowledge_jobs j where j.base_id = ${i.baseId} and j.document_id = v.document_id and j.type = 'ingest' and j.payload ->> 'versionId' = v.id order by j.created_at desc, j.id desc limit 1) as "jobStatus",
        exists (select 1 from knowledge_chunks c where c.version_id = v.id) as "hasChunks",
        (select x.id from knowledge_document_versions x where x.document_id = v.document_id and x.metadata -> 'faqImport' ->> 'batchId' = ${i.importBatchId} order by x.version desc limit 1) as "latestBatchId",
        (select x.id from knowledge_document_versions x where x.document_id = v.document_id and x.metadata ->> 'publication' = 'draft' and x.id is distinct from d.current_version_id order by x.version desc limit 1) as "latestDraftId"
      from knowledge_document_versions v join knowledge_documents d on d.id = v.document_id where v.id in (${sqlIn(verIds)})`)) as FaqPublishCheck[];
    const checks = new Map(checkRows.map((r) => [r.id, r]));
    let mode: KnowledgeFaqImportMode | null = null;
    let replaceTargets: KnowledgeFaqImportState[] | undefined;
    const ready = i.items.map((item) => {
      const [doc, ver] = [docById.get(item.documentId), verById.get(item.versionId)];
      if (!doc || !ver || ver.documentId !== item.documentId) fail('NOT_FOUND', 'FAQ 草稿版本不存在或不属于该文档');
      conflict(ver.embeddingProfileId !== base.embeddingProfileId, 'FAQ 草稿与知识库 embedding 模型不一致，请重新导入');
      const parsed = knowledgeFaqImportMetadataSchema.safeParse(ver.metadata.faqImport);
      if (!parsed.success || parsed.data.batchId !== i.importBatchId) fail('CONFLICT', 'FAQ 版本不属于该导入批次');
      const meta = parsed.data;
      stale(meta.expectedVersionId !== item.expectedVersionId, 'FAQ 保存时的线上版本已变化，请刷新后重试');
      mode ??= meta.mode;
      conflict(mode !== meta.mode, '同一批次不能混用 append 与 replace');
      replaceTargets ??= meta.replaceTargets;
      const st = checks.get(ver.id);
      conflict(st?.jobStatus !== 'succeeded', 'FAQ 草稿索引尚未完成');
      conflict(!st?.hasChunks, 'FAQ 草稿索引尚未就绪');
      stale(doc.currentVersionId !== item.expectedVersionId, 'FAQ 线上版本已变化，请刷新后重试');
      stale(st?.latestBatchId !== ver.id, 'FAQ 批次存在更新的草稿，请刷新后重试');
      stale(st?.latestDraftId !== ver.id, 'FAQ 草稿已被更新的草稿取代，请刷新后重试');
      return { item, doc, ver, meta };
    });
    let delIds: string[] = [];
    if (mode === 'replace') {
      const rt = replaceTargets ?? fail('CONFLICT', '替换批次缺少旧 FAQ 快照');
      const targetIds = new Set(rt.map((s) => s.documentId));
      const curOldIds = faqDocs.filter((d) => targetIds.has(d.id) || !itemIds.has(d.id)).map((d) => d.id);
      assertFaqReplaceSet(curOldIds, targetIds, rt.length, '刷新后重试');
      assertFaqStatesMatch(
        rt,
        (await loadFaqStatesTx(tx, i.baseId, i.importBatchId)).byId,
        '旧 FAQ 已变化，请刷新后重试',
      );
      delIds = [...targetIds].filter((id) => !itemIds.has(id));
    }
    await setDraftPubTx(tx, 'published', inArray(kdv.id, verIds));
    await setDraftPubTx(tx, 'superseded', inArray(kdv.documentId, [...itemIds]), notInArray(kdv.id, verIds));
    const now = new Date();
    const updRows = ready.map(({ item, doc, ver, meta }) => {
      const on = !(doc.status === 'disabled' && doc.disabledReason === 'manual') && meta.enabled;
      return {
        id: item.documentId,
        versionId: item.versionId,
        contentHash: ver.blobSha256,
        ...(on ? READY_CLEAR : DISABLED_MANUAL),
      };
    });
    const published = await bulkPublishFaqDocsTx(tx, updRows, now);
    await KB.markWikiStaleByDocumentsTx(tx, [...published.map((r) => r.id), ...delIds]);
    if (delIds.length) await tx.delete(kd).where(inArray(kd.id, delIds));
    return published;
  });
};
