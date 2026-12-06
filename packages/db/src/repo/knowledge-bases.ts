import { AppError, ASR_PROFILE_INVALID_MESSAGE, diffLines } from '@agentport/core';
import {
  ADMIN_PAGE_LIMIT_MAX,
  KNOWLEDGE_DOCUMENT_TITLE_MAX_CHARS,
  type KnowledgeBaseSettings,
  PAGE_LIMIT_DEFAULT,
  type ResourceAccessFilter,
} from '@agentport/shared';
import { and, asc, desc, eq, inArray, type SQL, sql } from 'drizzle-orm';

import type { Database, DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import * as C from './crud.js';
import { prefixPattern } from './like.js';
import { writeAuditInTx } from './ops.js';

const {
  auditLog: al,
  knowledgeBasePins: kbp,
  knowledgeBases: kb,
  knowledgeChunks: kc,
  knowledgeDocuments: kd,
  knowledgeDocumentTags: kdt,
  knowledgeFolders: kf,
  knowledgeModelProfiles: kmp,
  knowledgeSourceRanges: ksr,
  knowledgeSources: ks,
  knowledgeTags: kt,
  knowledgeWikiPages: kwp,
  knowledgeWikiSources: kws,
  knowledgeWikiVersions: kwv,
} = S;

export type KnowledgeBaseRow = typeof kb.$inferSelect;
export type KnowledgeFolderRow = typeof kf.$inferSelect;
export type KnowledgeTagRow = typeof kt.$inferSelect;
export type KnowledgeDocumentRow = typeof kd.$inferSelect;
export type KnowledgeVersionRow = typeof S.knowledgeDocumentVersions.$inferSelect;
export type KnowledgeChunkRow = typeof kc.$inferSelect;
export type KnowledgeJobRow = typeof S.knowledgeJobs.$inferSelect;
export type KnowledgeSourceRow = typeof ks.$inferSelect;
export type KnowledgeSourceRangeRow = typeof ksr.$inferSelect;
export type KnowledgeSyncRunRow = typeof S.knowledgeSyncRuns.$inferSelect;
export type KnowledgeSyncItemRow = typeof S.knowledgeSyncItems.$inferSelect;
export type KnowledgeWikiPageRow = typeof kwp.$inferSelect;
export type KnowledgeWikiVersionRow = typeof kwv.$inferSelect;
export type KnowledgeModelProfileRow = typeof kmp.$inferSelect;

export type SourceReadSnapshot = {
  sourceId: string;
  baseId: string;
  type: KnowledgeSourceRow['type'];
  config: Record<string, unknown>;
  secretsEncrypted: string | null;
  ranges: Array<Pick<KnowledgeSourceRangeRow, 'id' | 'kind' | 'externalId' | 'ref' | 'paths' | 'enabled'>>;
};
export type SourceDocumentPatch = Pick<
  KnowledgeDocumentRow,
  'title' | 'sourceUrl' | 'sourcePath' | 'mimeType' | 'sizeBytes' | 'metadata'
>;
export type Page<T> = C.CursorPage<T>;
export type PageOptions = { cursor?: string | null; limit?: number };

export const INSERT_CHUNK = 500;
export const clampDocumentTitle = (title: string) =>
  Array.from(title).slice(0, KNOWLEDGE_DOCUMENT_TITLE_MAX_CHARS).join('');
export const pageLimit = (o: PageOptions) => Math.min(Math.max(o.limit ?? PAGE_LIMIT_DEFAULT, 1), ADMIN_PAGE_LIMIT_MAX);
const toDate = (v: Date | string) => (v instanceof Date ? v : new Date(v));

export type KnowledgeAuditEntry = {
  actor: string;
  action: string;
  target?: string | undefined;
  input?: unknown;
  requestId?: string | undefined;
};

export const auditInTx = (tx: Transaction, entry?: KnowledgeAuditEntry) =>
  entry
    ? writeAuditInTx(tx, {
        actor: entry.actor,
        action: entry.action,
        ...(entry.target === undefined ? {} : { target: entry.target }),
        ...(entry.input === undefined ? {} : { input: entry.input }),
        status: 'ok',
        ...(entry.requestId === undefined ? {} : { requestId: entry.requestId }),
      })
    : Promise.resolve();

export const runWithAudit = <T>(
  db: DbHandle,
  audit: KnowledgeAuditEntry | undefined,
  fn: (h: DbHandle) => Promise<T>,
  entryOf?: (res: T) => KnowledgeAuditEntry | undefined,
): Promise<T> =>
  audit
    ? db.transaction(async (tx) => {
        const res = await fn(tx);
        await auditInTx(tx, entryOf ? entryOf(res) : audit);
        return res;
      })
    : fn(db);

export const rangeCoversPathSql = (sourcePath: SQL, paths: SQL = sql`r.paths`) =>
  sql`(jsonb_array_length(${paths}) = 0 or (${sourcePath} is not null and exists (
    select 1 from jsonb_array_elements_text(${paths}) p
    where ${sourcePath} = p or left(${sourcePath}, char_length(p) + 1) = p || '/'
  )))`;

const sourceScopeSql = (doc: { id: SQL; baseId: SQL; sourceConnectionId: SQL; sourcePath: SQL }) =>
  sql`exists (
    select 1 from knowledge_sources s
    where s.id = ${doc.sourceConnectionId} and s.base_id = ${doc.baseId} and s.status in ('active', 'paused')
      and exists (
        select 1 from knowledge_document_source_ranges dsr join knowledge_source_ranges r on r.id = dsr.range_id
        where dsr.document_id = ${doc.id} and r.source_id = s.id and r.enabled and ${rangeCoversPathSql(doc.sourcePath)}
      )
  )`;

export function readableDocumentSql(alias: string): SQL {
  const d = sql.raw(alias);
  return sql`${d}.status = 'ready' and ${d}.current_version_id is not null and ${d}.disabled_reason is null
    and (${d}.source_connection_id is null or ${sourceScopeSql({
      id: sql`${d}.id`,
      baseId: sql`${d}.base_id`,
      sourceConnectionId: sql`${d}.source_connection_id`,
      sourcePath: sql`${d}.source_path`,
    })})`;
}

export async function sourceScopeAllowsDocument(db: DbHandle, doc: KnowledgeDocumentRow) {
  if (doc.sourceConnectionId === null) return true;
  const [r] = await db.execute<{ ok: boolean }>(
    sql`select ${sourceScopeSql({
      id: sql`${doc.id}`,
      baseId: sql`${doc.baseId}`,
      sourceConnectionId: sql`${doc.sourceConnectionId}`,
      sourcePath: sql`${doc.sourcePath}::text`,
    })} as ok`,
  );
  return r?.ok === true;
}

export async function sourceSnapshotMatchesTx(tx: Transaction, snap: SourceReadSnapshot) {
  const src = await C.forShare(
    tx,
    ks,
    eq(ks.id, snap.sourceId),
    eq(ks.status, 'active'),
    eq(ks.baseId, snap.baseId),
    eq(ks.type, snap.type),
    sql`${ks.config} = ${JSON.stringify(snap.config)}::jsonb`,
    sql`${ks.secretsEncrypted} is not distinct from ${snap.secretsEncrypted}`,
  );
  if (!src) return false;
  const ranges = await tx
    .select(C.pickCols(ksr, 'id', 'kind', 'externalId', 'ref', 'paths', 'enabled'))
    .from(ksr)
    .where(eq(ksr.sourceId, snap.sourceId))
    .orderBy(asc(ksr.id));
  return Bun.deepEquals(ranges, snap.ranges, true);
}

export const disableDocumentsBySourceTx = (tx: Transaction, sourceId: string) =>
  tx
    .update(kd)
    .set({
      status: 'disabled',
      disabledReason: sql`coalesce(${kd.disabledReason}, 'source')`,
      updatedAt: new Date(),
    })
    .where(eq(kd.sourceConnectionId, sourceId))
    .returning();

export async function usableSourceChunks(tx: DbHandle, page: KnowledgeWikiPageRow, chunkIds: string[]) {
  const wanted = new Set(chunkIds);
  if (wanted.size === 0) return { usable: [], unusable: 0 };
  const rows = await tx
    .select({ chunkId: kc.id, documentId: kc.documentId, versionId: kc.versionId })
    .from(kc)
    .innerJoin(kd, eq(kd.id, kc.documentId))
    .where(
      and(
        eq(kc.baseId, page.baseId),
        inArray(kc.id, [...wanted]),
        eq(kc.enabled, true),
        sql`${kd.contentKind} <> 'wiki'`,
        readableDocumentSql('knowledge_documents'),
        eq(kc.versionId, kd.currentVersionId),
      ),
    );
  return { usable: rows, unusable: wanted.size - rows.length };
}

export async function lockWikiSourceScope(tx: Transaction, baseId: string, chunkIds: string[]) {
  const wanted = [...new Set(chunkIds)];
  if (!wanted.length) return;
  const rows = await tx
    .select({ documentId: kc.documentId, sourceConnectionId: kd.sourceConnectionId })
    .from(kc)
    .innerJoin(kd, eq(kd.id, kc.documentId))
    .where(and(eq(kc.baseId, baseId), inArray(kc.id, wanted)));
  const srcIds = [...new Set(rows.map((r) => r.sourceConnectionId).filter((id): id is string => id != null))].sort();
  if (srcIds.length) {
    await tx.select({ id: ks.id }).from(ks).where(inArray(ks.id, srcIds)).orderBy(asc(ks.id)).for('share');
  }
  const docIds = [...new Set(rows.map((r) => r.documentId))].sort();
  if (docIds.length) {
    await tx.select({ id: kd.id }).from(kd).where(inArray(kd.id, docIds)).orderBy(asc(kd.id)).for('share');
  }
}

export async function markWikiStaleByDocumentsTx(tx: Transaction, docIds: string[]) {
  if (!docIds.length) return 0;
  const linked = await C.pluck(tx, kws, kws.pageId, { where: [inArray(kws.documentId, docIds)] });
  const pageIds = [...new Set(linked)].sort();
  if (!pageIds.length) return 0;
  const locked = await tx
    .select(C.pickCols(kwp, 'id', 'status'))
    .from(kwp)
    .where(inArray(kwp.id, pageIds))
    .orderBy(asc(kwp.id))
    .for('update');
  await tx.update(kws).set({ stale: true }).where(inArray(kws.documentId, docIds));
  const staleIds = locked.filter((p) => p.status === 'published' || p.status === 'stale').map((p) => p.id);
  if (staleIds.length) {
    await tx.update(kwp).set({ status: 'stale', updatedAt: new Date() }).where(inArray(kwp.id, staleIds));
  }
  return pageIds.length;
}

// ── Bases ──

async function assertUsableAsrProfile(db: DbHandle, id: string) {
  const [p] = await db
    .select(C.pickCols(kmp, 'kind', 'enabled'))
    .from(kmp)
    .where(eq(kmp.id, id))
    .limit(1);
  if (p?.kind !== 'asr' || !p.enabled) throw new AppError('INVALID_INPUT', ASR_PROFILE_INVALID_MESSAGE);
}

export async function createBase(
  db: DbHandle,
  { id, ...rest }: Omit<typeof kb.$inferInsert, 'id' | 'createdAt' | 'updatedAt'> & { id?: string | undefined },
  audit?: KnowledgeAuditEntry,
) {
  if (rest.asrProfileId != null) await assertUsableAsrProfile(db, rest.asrProfileId);
  return runWithAudit(
    db,
    audit,
    (h) => C.insertOne(h, kb, { id: id ?? newId('knowledgeBase'), ...rest }),
    (row) => audit && { target: row.id, ...audit },
  );
}

export const getBase = (db: Database, id: string) => C.getById(db, kb, id);
export const deleteBase = (db: Database, id: string, audit?: KnowledgeAuditEntry) =>
  runWithAudit(
    db,
    audit,
    (h) => C.deleteById(h, kb, id),
    (ok) => (ok && audit ? { target: id, ...audit } : undefined),
  );
export const baseSlugExists = (db: DbHandle, slug: string) => C.existsWhere(db, kb, eq(kb.slug, slug));
export const listBases = (db: Database, o: PageOptions = {}, access?: ResourceAccessFilter) =>
  C.listKeyset(db, kb, {
    cursor: o.cursor,
    limit: pageLimit(o),
    where: [access ? C.resourceScopeWhere(access, kb.id, kb.ownerBusinessId) : undefined],
  });

export async function updateBase(
  db: Database,
  id: string,
  patch: C.PatchOf<{
    name: string;
    description: string;
    status: 'active' | 'disabled';
    embeddingProfileId: string;
    rerankProfileId: string | null;
    asrProfileId: string | null;
    settings: KnowledgeBaseSettings;
  }>,
  audit?: KnowledgeAuditEntry,
) {
  if (patch.asrProfileId != null) await assertUsableAsrProfile(db, patch.asrProfileId);
  return runWithAudit(
    db,
    audit,
    (h) => C.updateById(h, kb, id, C.patchFields(patch, { updatedAt: new Date() })),
    (row) => (row && audit ? { target: row.id, ...audit } : undefined),
  );
}

export const listPinnedBaseIds = (db: Database, businessId: string) =>
  C.pluck(db, kbp, kbp.baseId, {
    where: [eq(kbp.businessId, businessId)],
    orderBy: [desc(kbp.pinnedAt)],
  });

export async function setBasePin(db: Database, businessId: string, baseId: string, pinned: boolean) {
  if (pinned) await db.insert(kbp).values({ businessId, baseId }).onConflictDoNothing();
  else await C.deleteWhere(db, kbp, eq(kbp.businessId, businessId), eq(kbp.baseId, baseId));
}

export async function getBaseSummary(db: Database, baseId: string) {
  const [r] = await db.execute<{
    documents: number;
    faqs: number;
    wiki_pages: number;
    sources: number;
    folders: number;
    tags: number;
    last_job_id: string | null;
    last_job_type: string | null;
    last_job_status: string | null;
    last_job_created_at: Date | string | null;
    last_job_updated_at: Date | string | null;
  }>(sql`
    select
      (select count(*)::int from knowledge_documents d where d.base_id = b.id and d.content_kind = 'document') as documents,
      (select count(*)::int from knowledge_documents d where d.base_id = b.id and d.content_kind = 'faq') as faqs,
      (select count(*)::int from knowledge_wiki_pages p where p.base_id = b.id) as wiki_pages,
      (select count(*)::int from knowledge_sources s where s.base_id = b.id) as sources,
      (select count(*)::int from knowledge_folders f where f.base_id = b.id) as folders,
      (select count(*)::int from knowledge_tags t where t.base_id = b.id) as tags,
      lj.id as last_job_id, lj.type as last_job_type, lj.status as last_job_status,
      lj.created_at as last_job_created_at, lj.updated_at as last_job_updated_at
    from knowledge_bases b
    left join lateral (
      select j.id, j.type, j.status, j.created_at, coalesce(j.ended_at, j.started_at, j.created_at) as updated_at
      from knowledge_jobs j where j.base_id = b.id order by j.created_at desc, j.id desc limit 1
    ) as lj on true where b.id = ${baseId}
  `);
  if (!r) return null;
  return {
    documents: r.documents,
    faqs: r.faqs,
    wikiPages: r.wiki_pages,
    sources: r.sources,
    folders: r.folders,
    tags: r.tags,
    lastJob:
      r.last_job_id && r.last_job_type && r.last_job_status && r.last_job_created_at && r.last_job_updated_at
        ? {
            id: r.last_job_id,
            type: r.last_job_type,
            status: r.last_job_status as KnowledgeJobRow['status'],
            createdAt: toDate(r.last_job_created_at),
            updatedAt: toDate(r.last_job_updated_at),
          }
        : null,
  };
}

export const listBaseActivity = (db: Database, baseId: string, o: PageOptions = {}) =>
  C.keysetPage(db, {
    table: al,
    cursor: o.cursor,
    limit: pageLimit(o),
    where: [
      sql`(${al.target} = ${baseId}
        or exists (select 1 from knowledge_documents d where d.id = ${al.target} and d.base_id = ${baseId})
        or exists (select 1 from knowledge_tags t where t.id = ${al.target} and t.base_id = ${baseId}))`,
    ],
    load: async ({ where, limit }) =>
      (
        await db.execute<{
          id: string;
          action: string;
          actor: string;
          status: string;
          target_kind: 'base' | 'document' | 'tag';
          created_at: Date | string;
        }>(sql`
          select ${al.id}, ${al.action}, ${al.actor}, ${al.status},
            case
              when ${al.target} = ${baseId} then 'base'
              when exists (select 1 from knowledge_documents d where d.id = ${al.target} and d.base_id = ${baseId}) then 'document'
              else 'tag'
            end as target_kind, ${al.createdAt}
          from ${al} where ${where} order by ${al.createdAt} desc, ${al.id} desc limit ${limit}
        `)
      ).map((r) => ({
        id: r.id,
        action: r.action,
        actor: r.actor,
        status: r.status,
        targetKind: r.target_kind,
        createdAt: toDate(r.created_at),
      })),
  });

// ── Folders ──

export const createFolder = (
  db: Database,
  i: { baseId: string; parentId: string | null; name: string; path: string },
  audit?: KnowledgeAuditEntry,
) =>
  runWithAudit(
    db,
    audit,
    (h) => C.insertOne(h, kf, { id: newId('knowledgeFolder'), ...i }),
    (row) => audit && { target: row.id, ...audit },
  );
export const listFolders = (db: Database, baseId: string, o: PageOptions = {}) =>
  C.listKeyset(db, kf, {
    where: [eq(kf.baseId, baseId)],
    column: kf.id,
    direction: 'asc',
    cursor: o.cursor,
    limit: pageLimit(o),
  });
export const listAllFolders = (db: Database, baseId: string) =>
  C.listRows(db, kf, { where: [eq(kf.baseId, baseId)], orderBy: [asc(kf.id)] });
export const getFolder = (db: DbHandle, id: string) => C.getById(db, kf, id);
export const deleteFolder = (db: Database, id: string, audit?: KnowledgeAuditEntry) =>
  runWithAudit(
    db,
    audit,
    (h) => C.deleteOne(h, kf, eq(kf.id, id)),
    (row) =>
      row && audit
        ? { ...audit, target: row.id, input: audit.input ?? { baseId: row.baseId, path: row.path } }
        : undefined,
  ).then(Boolean);

export const updateFolder = (
  db: Database,
  id: string,
  p: { parentId?: string | null | undefined; name?: string | undefined },
  audit?: KnowledgeAuditEntry,
) =>
  db.transaction(async (tx) => {
    const f = await getFolder(tx, id);
    if (!f) return null;
    const nextParentId = p.parentId === undefined ? f.parentId : p.parentId;
    const nextName = p.name ?? f.name;
    let nextPath = `/${nextName}`;
    if (nextParentId) {
      const parent = await getFolder(tx, nextParentId);
      if (!parent) throw new AppError('NOT_FOUND', '父文件夹不存在');
      if (parent.baseId !== f.baseId) throw new AppError('INVALID_INPUT', '父文件夹属于其他知识库');
      if (parent.path === f.path || parent.path.startsWith(`${f.path}/`)) {
        throw new AppError('INVALID_INPUT', '不能移动到自身或子孙文件夹下');
      }
      nextPath = `${parent.path}/${nextName}`;
    }
    const row = await C.updateById(tx, kf, f.id, {
      parentId: nextParentId,
      name: nextName,
      path: nextPath,
    });
    if (!row) throw new Error('knowledge folder update returned no row');
    await tx.execute(sql`
      update ${kf} set path = ${nextPath} || substr(path, char_length(${f.path}::text) + 1)
      where base_id = ${f.baseId} and path like ${prefixPattern(`${f.path}/`)}
    `);
    await auditInTx(tx, audit && { target: row.id, ...audit });
    return row;
  });

// ── Tags ──

export const findTagByName = (db: DbHandle, baseId: string, name: string) =>
  C.getOne(db, kt, eq(kt.baseId, baseId), eq(kt.name, name));
export const getTag = (db: Database, id: string) => C.getById(db, kt, id);
export const listTags = (db: Database, baseId: string) =>
  C.listRows(db, kt, { where: [eq(kt.baseId, baseId)], orderBy: [asc(kt.name)] });
export const updateTag = (db: Database, id: string, name: string, audit?: KnowledgeAuditEntry) =>
  runWithAudit(
    db,
    audit,
    (h) => C.updateById(h, kt, id, { name }),
    (row) => (row && audit ? { target: row.id, ...audit } : undefined),
  );
export const deleteTag = (db: Database, id: string, audit?: KnowledgeAuditEntry) =>
  runWithAudit(
    db,
    audit,
    (h) => C.deleteById(h, kt, id),
    (ok) => (ok && audit ? { target: id, ...audit } : undefined),
  );

export async function upsertTag(db: Database, baseId: string, name: string, audit?: KnowledgeAuditEntry) {
  const res = await runWithAudit(
    db,
    audit,
    async (h) => {
      const ins = await C.insertIgnore(h, kt, { id: newId('knowledgeTag'), baseId, name });
      if (ins) return { row: ins, created: true };
      const row = await findTagByName(h, baseId, name);
      if (!row) throw new Error('knowledge tag upsert lost its row');
      return { row, created: false };
    },
    (r) => (r.created && audit ? { target: r.row.id, ...audit } : undefined),
  );
  return res.row;
}

export async function upsertTags(db: DbHandle, baseId: string, names: string[]) {
  if (!names.length) return [];
  const unique = [...new Set(names)];
  const rows: KnowledgeTagRow[] = [];
  for (let i = 0; i < unique.length; i += INSERT_CHUNK) {
    rows.push(
      ...(await db
        .insert(kt)
        .values(unique.slice(i, i + INSERT_CHUNK).map((name) => ({ id: newId('knowledgeTag'), baseId, name })))
        .onConflictDoNothing()
        .returning()),
    );
  }
  const got = new Set(rows.map((r) => r.name));
  const missing = unique.filter((n) => !got.has(n));
  if (missing.length)
    rows.push(...(await C.listRows(db, kt, { where: [eq(kt.baseId, baseId), inArray(kt.name, missing)] })));
  const byName = new Map(rows.map((r) => [r.name, r]));
  return unique.map((n) => {
    const r = byName.get(n);
    if (!r) throw new Error('knowledge tag upsert lost its row');
    return r;
  });
}

export async function setDocumentTags(db: DbHandle, docId: string, tagIds: string[]) {
  const unique = [...new Set(tagIds)];
  await db.transaction((tx) =>
    C.replaceChild(
      tx,
      kdt,
      kdt.documentId,
      docId,
      unique.map((tagId) => ({ documentId: docId, tagId, origin: 'manual' as const })),
    ),
  );
}

export async function reconcileDocumentTags(db: DbHandle, docId: string, baseId: string, names: string[]) {
  const targetIds = new Set((await upsertTags(db, baseId, names)).map((r) => r.id));
  await db.transaction(async (tx) => {
    const curIds = new Set(await C.pluck(tx, kdt, kdt.tagId, { where: [eq(kdt.documentId, docId)] }));
    const removed = [...curIds].filter((id) => !targetIds.has(id));
    if (removed.length) await tx.delete(kdt).where(and(eq(kdt.documentId, docId), inArray(kdt.tagId, removed)));
    const added = [...targetIds].filter((id) => !curIds.has(id));
    if (added.length) {
      await tx
        .insert(kdt)
        .values(added.map((tagId) => ({ documentId: docId, tagId, origin: 'manual' as const })))
        .onConflictDoNothing();
    }
  });
}

export async function replaceAutoTags(db: Database, docId: string, tagIds: string[]) {
  const unique = [...new Set(tagIds)];
  await db.transaction(async (tx) => {
    await tx.delete(kdt).where(and(eq(kdt.documentId, docId), eq(kdt.origin, 'auto')));
    if (unique.length) {
      await tx
        .insert(kdt)
        .values(unique.map((tagId) => ({ documentId: docId, tagId, origin: 'auto' as const })))
        .onConflictDoNothing();
    }
  });
}

export async function getDocumentTagNames(db: Database, docIds: string[]) {
  const out = new Map<string, string[]>(docIds.map((id) => [id, []]));
  if (!docIds.length) return out;
  const rows = await db
    .select({ docId: kdt.documentId, name: kt.name })
    .from(kdt)
    .innerJoin(kt, eq(kt.id, kdt.tagId))
    .where(inArray(kdt.documentId, docIds))
    .orderBy(asc(kt.name));
  for (const r of rows) out.get(r.docId)?.push(r.name);
  return out;
}

// ── Wiki ──

type WikiStructure = { title?: string; slug?: string; parentId?: string | null; position?: number };

async function applyWikiStructureTx(tx: Transaction, page: KnowledgeWikiPageRow, p: WikiStructure) {
  if (p.parentId != null) {
    const parentBase = await C.val(tx, kwp, kwp.baseId, eq(kwp.id, p.parentId));
    if (!parentBase) throw new AppError('NOT_FOUND', '父 Wiki 页面不存在');
    if (parentBase !== page.baseId) throw new AppError('INVALID_INPUT', '父 Wiki 页面属于其他知识库');
    const cycle = await tx.execute<{ id: string }>(sql`
      with recursive ancestors as (
        select id, parent_id from knowledge_wiki_pages where id = ${p.parentId}
        union all select p.id, p.parent_id from knowledge_wiki_pages p join ancestors a on p.id = a.parent_id
      ) select id from ancestors where id = ${page.id} limit 1
    `);
    if (cycle.length) throw new AppError('INVALID_INPUT', '不能把 Wiki 页面移动到自身或子孙页面下');
  }
  const row = await C.updateById(tx, kwp, page.id, C.patchFields(p, { updatedAt: new Date() }));
  if (!row) throw new Error('knowledge wiki page update returned no row');
  return row;
}

export async function createWikiPage(
  db: Database,
  i: {
    baseId: string;
    slug: string;
    title: string;
    parentId?: string | null | undefined;
    position?: number | undefined;
  },
  audit?: KnowledgeAuditEntry,
) {
  const create = (h: DbHandle) =>
    C.insertOne(h, kwp, {
      id: newId('knowledgeWikiPage'),
      baseId: i.baseId,
      slug: i.slug,
      title: i.title,
    });
  const needStruct = i.parentId !== undefined || i.position !== undefined;
  if (!needStruct && !audit) return create(db);
  return db.transaction(async (tx) => {
    let row = await create(tx);
    if (needStruct) {
      row = await applyWikiStructureTx(tx, row, {
        ...(i.parentId === undefined ? {} : { parentId: i.parentId }),
        ...(i.position === undefined ? {} : { position: i.position }),
      });
    }
    await auditInTx(tx, audit && { target: row.id, ...audit });
    return row;
  });
}

export const listWikiSourcesByPageIds = (db: DbHandle, pageIds: string[]) =>
  pageIds.length ? C.listRows(db, kws, { where: [inArray(kws.pageId, pageIds)] }) : Promise.resolve([]);
export const getWikiPage = (db: DbHandle, id: string) => C.getById(db, kwp, id);
export const listWikiPages = (db: Database, baseId: string, o: PageOptions = {}) =>
  C.listKeyset(db, kwp, { where: [eq(kwp.baseId, baseId)], cursor: o.cursor, limit: pageLimit(o) });

const latestWikiVerId = async (db: DbHandle, pageId: string) =>
  (await db.select({ id: kwv.id }).from(kwv).where(eq(kwv.pageId, pageId)).orderBy(desc(kwv.version)).limit(1))[0]
    ?.id ?? null;

export const saveWikiDraft = (
  db: Database,
  pageId: string,
  i: {
    markdown: string;
    sourceChunkIds: string[];
    model: string;
    generatedBy: KnowledgeWikiVersionRow['generatedBy'];
    expectedVersion?: string | null;
    structure?: WikiStructure;
    sources?: Array<{
      documentId: string | null;
      versionId: string | null;
      chunkId: string | null;
    }>;
  },
  audit?: KnowledgeAuditEntry,
) =>
  db.transaction(async (tx) => {
    const page = await C.forUpd(tx, kwp, eq(kwp.id, pageId));
    if (!page) return null;
    if (i.expectedVersion !== undefined && (await latestWikiVerId(tx, pageId)) !== i.expectedVersion) {
      throw new AppError('CONFLICT_STALE', 'Wiki 页面已被修改，请刷新后重试');
    }
    if (i.structure) await applyWikiStructureTx(tx, page, i.structure);
    const ver = await C.insertOne(tx, kwv, {
      id: newId('knowledgeWikiVersion'),
      pageId,
      version: sql`(select coalesce(max(${kwv.version}), 0) + 1 from ${kwv} where ${kwv.pageId} = ${pageId})`,
      markdown: i.markdown,
      sourceChunkIds: i.sourceChunkIds,
      model: i.model,
      generatedBy: i.generatedBy,
    });
    await auditInTx(tx, audit && { target: pageId, ...audit });
    return ver;
  });

export async function publishWikiVersionTx(tx: Transaction, pageId: string, verId: string) {
  const preview = await C.getById(tx, kwp, pageId);
  if (!preview) return null;
  const ver = await C.getOne(tx, kwv, eq(kwv.id, verId), eq(kwv.pageId, pageId));
  if (!ver) return null;
  if (ver.generatedBy === 'sdk' && !ver.sourceChunkIds.length) {
    throw new AppError('CONFLICT', '模型生成的 Wiki 没有来源，不能发布');
  }
  await lockWikiSourceScope(tx, preview.baseId, ver.sourceChunkIds);
  const page = await C.forUpd(tx, kwp, eq(kwp.id, pageId));
  if (!page) return null;
  const checked = await usableSourceChunks(tx, page, ver.sourceChunkIds);
  if (checked.unusable > 0) throw new AppError('CONFLICT', '草稿引用的来源已删除或禁用，请重新生成后再发布');
  const row = await C.updateById(tx, kwp, pageId, {
    currentVersionId: ver.id,
    status: 'published',
    updatedAt: new Date(),
  });
  await C.replaceChild(
    tx,
    kws,
    kws.pageId,
    pageId,
    checked.usable.map((s) => ({ pageId, ...s, stale: false })),
  );
  return row;
}

export const listWikiVersions = (db: Database, pageId: string, o: PageOptions = {}) =>
  C.listKeyset(db, kwv, {
    where: [eq(kwv.pageId, pageId)],
    column: kwv.version,
    cursor: o.cursor,
    limit: pageLimit(o),
  });

export function readableWikiPageSql(alias: string, baseId: string): SQL {
  const p = sql.raw(alias);
  return sql`${p}.base_id = ${baseId} and ${p}.status = 'published' and ${p}.current_version_id is not null
    and not exists (
      select 1 from knowledge_wiki_sources ws
      where ws.page_id = ${p}.id and (ws.chunk_id is null or not exists (
        select 1 from knowledge_chunks c join knowledge_documents d on d.id = c.document_id
        where c.id = ws.chunk_id and c.base_id = ${p}.base_id and c.enabled
          and c.version_id = d.current_version_id and ${readableDocumentSql('d')}
      ))
    )`;
}

export const getReadableWikiPage = async (db: Database, baseId: string, pageId: string) =>
  C.first(
    await db
      .select({ page: kwp, version: kwv })
      .from(kwp)
      .innerJoin(kwv, and(eq(kwv.id, kwp.currentVersionId), eq(kwv.pageId, kwp.id)))
      .where(and(eq(kwp.id, pageId), readableWikiPageSql('knowledge_wiki_pages', baseId)))
      .limit(1),
  );

export const updateWikiPageStructure = (
  db: Database,
  pageId: string,
  { expectedVersionId, ...rest }: WikiStructure & { expectedVersionId?: string | null },
  audit?: KnowledgeAuditEntry,
) =>
  db.transaction(async (tx) => {
    const page = await C.forUpd(tx, kwp, eq(kwp.id, pageId));
    if (!page) return null;
    if (expectedVersionId !== undefined && (await latestWikiVerId(tx, pageId)) !== expectedVersionId) {
      throw new AppError('CONFLICT_STALE', 'Wiki 页面已被修改，请刷新后重试');
    }
    const row = await applyWikiStructureTx(tx, page, rest);
    await auditInTx(tx, audit && { target: row.id, ...audit });
    return row;
  });

export async function getWikiVersionDiff(db: Database, pageId: string, fromId: string, toId: string) {
  const vers = await C.listRows(db, kwv, {
    where: [eq(kwv.pageId, pageId), inArray(kwv.id, [fromId, toId])],
  });
  const from = vers.find((v) => v.id === fromId);
  const to = vers.find((v) => v.id === toId);
  if (!from || !to) return null;
  const { added: addedLines, removed: removedLines } = diffLines(from.markdown, to.markdown);
  const fromS = new Set(from.sourceChunkIds);
  const toS = new Set(to.sourceChunkIds);
  return {
    fromVersionId: fromId,
    toVersionId: toId,
    addedLines,
    removedLines,
    addedSourceChunkIds: to.sourceChunkIds.filter((id) => !fromS.has(id)),
    removedSourceChunkIds: from.sourceChunkIds.filter((id) => !toS.has(id)),
  };
}

export const markWikiStaleByDocument = (db: Database, docId: string) =>
  db.transaction((tx) => markWikiStaleByDocumentsTx(tx, [docId]));
