import {
  DOCUMENT_VERSION_STALE_MESSAGE,
  fail,
  isAppError,
  KNOWLEDGE_BASE_NOT_FOUND_MESSAGE,
  KNOWLEDGE_DOCUMENT_NOT_FOUND_MESSAGE,
} from '@agentport/core';
import { knowledgeBaseSettingsSchema, type KnowledgeFaq, knowledgeJobPayloadSchema } from '@agentport/shared';
import { and, asc, desc, eq, ne, type SQL, sql } from 'drizzle-orm';

import type { Database, DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import * as C from './crud.js';
import * as KB from './knowledge-bases.js';

const { knowledgeBases: kb, knowledgeChunks: kc, knowledgeDocuments: kd } = S;
const { knowledgeDocumentVersions: kdv, knowledgeJobs: kj } = S;

export const docs = C.childCrud(kd, kd.baseId);
export const versions = C.childCrud(kdv, kdv.documentId);
export const chunks = C.childCrud(kc, kc.versionId, [asc(kc.ordinal), asc(kc.id)]);

export type DocRow = typeof kd.$inferSelect;
export type VerRow = typeof kdv.$inferSelect;
export type ChunkRow = typeof kc.$inferSelect;
export type AuditEntry = KB.KnowledgeAuditEntry;

export const omit = <T extends object, K extends keyof T>(obj: T, keys: readonly K[]) =>
  Object.fromEntries(Object.entries(obj).filter(([k]) => !(keys as readonly string[]).includes(k))) as Omit<T, K>;
export const conflict = (cond: boolean, msg: string) => {
  if (cond) fail('CONFLICT', msg);
};
export const stale = (cond: boolean, msg: string) => {
  if (cond) fail('CONFLICT_STALE', msg);
};
export const requireDoc = (row: DocRow | null) => {
  if (!row) throw new Error('knowledge document update returned no row');
  return row;
};

export const READY_CLEAR = { status: 'ready' as const, disabledReason: null };
export const DISABLED_MANUAL = { status: 'disabled' as const, disabledReason: 'manual' as const };
export const readableDocSql = KB.readableDocumentSql('knowledge_documents');
const isDraftSql = sql`${kdv.metadata} ->> 'publication' = 'draft'`;
export const setDraftPubTx = (tx: Transaction, pub: 'published' | 'superseded', ...where: SQL[]) => {
  const metadata = sql`${kdv.metadata} || ${JSON.stringify({ publication: pub })}::text::jsonb`;
  return tx
    .update(kdv)
    .set({ metadata })
    .where(and(isDraftSql, ...where));
};

export async function syncCurrentVersionChunksTx(tx: Transaction, documentId: string, versionId: string) {
  await tx
    .update(kc)
    .set({ isCurrentVersion: false })
    .where(and(eq(kc.documentId, documentId), ne(kc.versionId, versionId), eq(kc.isCurrentVersion, true)));
  await tx
    .update(kc)
    .set({ isCurrentVersion: true })
    .where(and(eq(kc.documentId, documentId), eq(kc.versionId, versionId), eq(kc.isCurrentVersion, false)));
}

// ── Versions ──

export type CreateVersionInput = Omit<typeof kdv.$inferInsert, 'id' | 'version' | 'createdAt'> & {
  id?: string;
  faq?: KnowledgeFaq | null;
};
type PublishGuard = Record<'jobId' | 'baseId' | 'embeddingProfileId' | 'imageProcessingJson', string> & {
  expectedCurrentVersionId: string | null;
  asrProfileId?: string | null | undefined;
  sourceSnapshot?: KB.SourceReadSnapshot | undefined;
  isAborted?: (() => boolean) | undefined;
};

async function latestUnpublishedDraft(db: DbHandle, doc: { id: string; currentVersionId: string | null }) {
  const notCur = doc.currentVersionId === null ? undefined : sql`${kdv.id} <> ${doc.currentVersionId}`;
  const where = C.whereAnd(eq(kdv.documentId, doc.id), isDraftSql, notCur);
  const cols = C.pickCols(kdv, 'id', 'version');
  return (await db.select(cols).from(kdv).where(where).orderBy(desc(kdv.version)).limit(1))[0];
}

export const hasUnpublishedDraft = async (db: DbHandle, doc: { id: string; currentVersionId: string | null }) =>
  (await latestUnpublishedDraft(db, doc)) !== undefined;

async function draftIndexJobAllowsVersionTx(tx: Transaction, doc: DocRow, ver: VerRow) {
  const jobId = ver.metadata.indexingJobId;
  const job = typeof jobId === 'string' && jobId ? await C.getById(tx, kj, jobId) : null;
  if (job?.type !== 'ingest' || job.baseId !== doc.baseId || job.documentId !== doc.id || job.status !== 'succeeded')
    return false;
  const p = knowledgeJobPayloadSchema.safeParse(job.payload);
  const d = p.success && p.data.type === 'ingest' ? p.data : null;
  const inp = d?.documentId === doc.id && d.publish === 'draft' ? d.input : null;
  return (
    inp?.blobSha256 === ver.blobSha256 &&
    inp.filename === ver.originalFilename &&
    inp.mimeType === ver.mimeType &&
    inp.expectedCurrentVersionId === (ver.parentVersionId ?? null)
  );
}

export const createVersion = (db: DbHandle, { id, ...rest }: CreateVersionInput) =>
  versions.insert(db, {
    id: id ?? newId('knowledgeVersion'),
    version: sql`(select coalesce(max(${kdv.version}), 0) + 1 from ${kdv} where ${kdv.documentId} = ${rest.documentId})`,
    ...rest,
  });

export const getVersion = versions.get;
export const getVersionsByIds = versions.byIds;

async function verifyWikiIndexTx(tx: Transaction, docId: string, verId: string, preview: DocRow) {
  const { knowledgeWikiPages: kwp, knowledgeWikiVersions: kwv } = S;
  const wt = await versions.get(tx, verId);
  if (wt?.documentId !== docId) fail('NOT_FOUND', '版本文档不属于该文档');
  conflict(wt.metadata.publication === 'superseded', '该版本已被新草稿取代');
  const { wikiPageId, wikiVersionId } = wt.metadata;
  if (typeof wikiPageId !== 'string' || typeof wikiVersionId !== 'string')
    fail('CONFLICT', 'Wiki 索引版本缺少关联页面信息');
  conflict(preview.metadata.wikiPageId !== wikiPageId, 'Wiki 索引版本与文档所属页面不一致');
  const wv =
    (await C.getOne(tx, kwv, eq(kwv.id, wikiVersionId), eq(kwv.pageId, wikiPageId))) ??
    fail('NOT_FOUND', 'Wiki 版本不存在');
  await KB.lockWikiSourceScope(tx, preview.baseId, wv.sourceChunkIds);
  const page = await C.forUpd(tx, kwp, eq(kwp.id, wikiPageId));
  if (page?.baseId !== preview.baseId || page.status !== 'published' || page.currentVersionId !== wikiVersionId)
    fail('CONFLICT', 'Wiki 页面当前已发布版本已变化');
  conflict((await KB.usableSourceChunks(tx, page, wv.sourceChunkIds)).unusable > 0, 'Wiki 引用来源已失效');
}

async function verifyPublishGuardTx(tx: Transaction, base: typeof kb.$inferSelect, doc: DocRow, guard: PublishGuard) {
  conflict(guard.asrProfileId !== undefined && (base.asrProfileId ?? null) !== guard.asrProfileId, 'ASR 配置已变化');
  conflict(doc.baseId !== guard.baseId, '文档所属知识库不匹配');
  conflict((await C.val(tx, kj, kj.status, eq(kj.id, guard.jobId))) !== 'running', '索引任务未处于运行状态');
  conflict(
    base.status !== 'active' || base.embeddingProfileId !== guard.embeddingProfileId,
    '知识库状态或 embedding 配置已变化',
  );
  const imgCfg = JSON.stringify(knowledgeBaseSettingsSchema.parse(base.settings).imageProcessing);
  conflict(imgCfg !== guard.imageProcessingJson, '知识库图片处理配置已变化');
  conflict(Boolean(guard.isAborted?.()), '发布任务已取消');
}

type ActivateOpts = {
  documentId: string;
  versionId: string;
  expectedCurrentVersionId?: string | null | undefined;
  forbidUnpublishedDraft?: boolean | undefined;
  guard?: PublishGuard | undefined;
  manual?: boolean | undefined;
  clearDisabled?: boolean | undefined;
  audit?: AuditEntry | undefined;
};

const runActivate = (db: DbHandle, o: ActivateOpts) =>
  db.transaction(async (tx) => {
    const { documentId: docId, versionId: verId, guard, manual } = o;
    const preview = (await docs.get(tx, docId)) ?? fail('NOT_FOUND', KNOWLEDGE_DOCUMENT_NOT_FOUND_MESSAGE);
    const base =
      (await C.forShare(tx, kb, eq(kb.id, preview.baseId))) ?? fail('NOT_FOUND', KNOWLEDGE_BASE_NOT_FOUND_MESSAGE);
    if (!manual && preview.contentKind === 'wiki') await verifyWikiIndexTx(tx, docId, verId, preview);
    if (preview.sourceConnectionId)
      await C.forShare(tx, S.knowledgeSources, eq(S.knowledgeSources.id, preview.sourceConnectionId));
    const snap = guard?.sourceSnapshot;
    if (snap) {
      conflict(preview.sourceConnectionId !== snap.sourceId, '文档来源连接与读取快照不一致');
      conflict(!(await KB.sourceSnapshotMatchesTx(tx, snap)), '来源读取快照已失效');
    } else conflict(Boolean(guard && preview.sourceConnectionId), '缺少来源读取快照');
    const doc = (await docs.lock(tx, docId)) ?? fail('NOT_FOUND', KNOWLEDGE_DOCUMENT_NOT_FOUND_MESSAGE);
    conflict(!manual && (doc.status === 'disabled' || doc.disabledReason !== null), '文档已停用');
    const badSnap = Boolean(snap && (doc.baseId !== snap.baseId || doc.sourceConnectionId !== snap.sourceId));
    conflict(badSnap, '文档来源信息与读取快照不一致');
    conflict(Boolean(guard?.isAborted?.()), '发布任务已取消');
    const staleVer =
      (guard && doc.currentVersionId !== guard.expectedCurrentVersionId) ||
      (o.expectedCurrentVersionId !== undefined && doc.currentVersionId !== o.expectedCurrentVersionId);
    stale(Boolean(staleVer), DOCUMENT_VERSION_STALE_MESSAGE);
    conflict(Boolean(o.forbidUnpublishedDraft && (await hasUnpublishedDraft(tx, doc))), '存在未发布的草稿');
    const ver = await versions.get(tx, verId);
    if (ver?.documentId !== docId) fail('NOT_FOUND', '版本文档不属于该文档');
    const pub = ver.metadata.publication;
    conflict(pub === 'superseded', '该版本已被新草稿取代');
    if (pub === 'draft') {
      const ld = await latestUnpublishedDraft(tx, doc);
      stale(Boolean(ld && ver.version < ld.version), '存在更新的草稿，请先发布或放弃后再切换');
    }
    conflict(ver.metadata.faqImport !== undefined && pub !== 'published', '该 FAQ 草稿尚未正式批发布，不能逐条上线');
    const needIdx = pub === 'draft' && ver.metadata.faqImport === undefined;
    const idxOk = !needIdx || (await draftIndexJobAllowsVersionTx(tx, doc, ver));
    conflict(!idxOk, '草稿缺少本版本已成功的索引任务，不能发布');
    conflict(base.embeddingProfileId !== ver.embeddingProfileId, '版本来自不同的 embedding 模型空间，请重建后再回退');
    conflict(!(await KB.sourceScopeAllowsDocument(tx, doc)), '来源权限已失效，不能切换到该版本');
    if (guard) await verifyPublishGuardTx(tx, base, doc, guard);
    await setDraftPubTx(tx, 'published', eq(kdv.id, verId));
    if (pub === 'draft') await setDraftPubTx(tx, 'superseded', eq(kdv.documentId, docId), sql`${kdv.id} <> ${verId}`);
    const st = o.clearDisabled ? READY_CLEAR : manual && doc.status === 'disabled' ? {} : { status: 'ready' as const };
    const verPatch = { currentVersionId: verId, contentHash: ver.blobSha256, ...st, updatedAt: new Date() };
    const row = await docs.update(tx, docId, verPatch);
    if (row) {
      await syncCurrentVersionChunksTx(tx, docId, verId);
      if (manual && doc.currentVersionId !== verId) await KB.markWikiStaleByDocumentsTx(tx, [docId]);
      await KB.auditInTx(tx, o.audit, row.id);
    }
    return row;
  });

export async function setCurrentVersion(
  db: DbHandle,
  documentId: string,
  versionId: string,
  guard?: PublishGuard,
  options?: { expectedCurrentVersionId: string | null; forbidUnpublishedDraft?: boolean; audit?: AuditEntry },
) {
  try {
    return await runActivate(db, { documentId, versionId, guard, ...options });
  } catch (err) {
    if (isAppError(err)) return null;
    throw err;
  }
}

export const activateDocumentVersion = async (
  db: Database,
  i: {
    documentId: string;
    versionId: string;
    expectedVersionId: string | null;
    clearDisabled?: boolean;
    audit?: AuditEntry;
  },
) => requireDoc(await runActivate(db, { ...i, expectedCurrentVersionId: i.expectedVersionId, manual: true }));

export const listVersions = (db: Database, docId: string, o?: KB.PageOptions) =>
  versions.page(db, { where: [eq(kdv.documentId, docId)], ...KB.pageOpts(o) });

export async function listDocumentVersions(db: Database, docId: string, o?: KB.PageOptions) {
  const curQ = C.val(db, kd, kd.currentVersionId, eq(kd.id, docId));
  const [curId, page] = await Promise.all([curQ, listVersions(db, docId, o)]);
  return page && { ...page, items: page.items.map((r) => ({ ...r, isCurrent: r.id === curId })) };
}
