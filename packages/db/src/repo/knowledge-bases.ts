import { ASR_PROFILE_INVALID_MESSAGE, diffLines, fail } from '@agentport/core';
import {
  ADMIN_PAGE_LIMIT_MAX,
  KNOWLEDGE_DOCUMENT_TITLE_MAX_CHARS,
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

const bases = C.entityCrud(kb);
const folders = C.childCrud(kf, kf.baseId, [asc(kf.id)]);
const tags = C.childCrud(kt, kt.baseId, [asc(kt.name)]);
const wikiPages = C.childCrud(kwp, kwp.baseId);
const wikiVers = C.childCrud(kwv, kwv.pageId);

type BaseRow = typeof kb.$inferSelect;
type DocRow = typeof kd.$inferSelect;
type JobStatus = (typeof S.knowledgeJobs.$inferSelect)['status'];
type RangeRow = typeof ksr.$inferSelect;
type WikiPageRow = typeof kwp.$inferSelect;
type WikiVerRow = typeof kwv.$inferSelect;
type WikiStructure = C.PatchOf<{ title: string; slug: string; parentId: string | null; position: number }>;

export type SourceReadSnapshot = {
  sourceId: string;
  baseId: string;
  type: (typeof ks.$inferSelect)['type'];
  config: Record<string, unknown>;
  secretsEncrypted: string | null;
  ranges: Array<Pick<RangeRow, 'id' | 'kind' | 'externalId' | 'ref' | 'paths' | 'enabled'>>;
};
export type SourceDocumentPatch = Pick<
  DocRow,
  'title' | 'sourceUrl' | 'sourcePath' | 'mimeType' | 'sizeBytes' | 'metadata'
>;
export type PageOptions = { cursor?: string | null; limit?: number };
export type KnowledgeAuditEntry = {
  actor: string;
  action: string;
  target?: string | undefined;
  input?: unknown;
  requestId?: string | undefined;
};

export const clampDocumentTitle = (title: string) =>
  Array.from(title).slice(0, KNOWLEDGE_DOCUMENT_TITLE_MAX_CHARS).join('');
export const pageLimit = (o: PageOptions = {}) =>
  Math.min(Math.max(o.limit ?? PAGE_LIMIT_DEFAULT, 1), ADMIN_PAGE_LIMIT_MAX);
export const pageOpts = (o: PageOptions = {}) => ({ cursor: o.cursor, limit: pageLimit(o) });
export const toDate = (v: Date | string) => (v instanceof Date ? v : new Date(v));

export function auditInTx(tx: Transaction, entry?: KnowledgeAuditEntry, target?: string, defaultInput?: unknown) {
  if (!entry) return Promise.resolve();
  const [t, inp] = [entry.target ?? target, entry.input ?? defaultInput];
  return writeAuditInTx(tx, {
    actor: entry.actor,
    action: entry.action,
    status: 'ok',
    ...(t !== undefined && { target: t }),
    ...(inp !== undefined && { input: inp }),
    ...(entry.requestId !== undefined && { requestId: entry.requestId }),
  });
}

const audited = <T>(
  db: DbHandle,
  audit: KnowledgeAuditEntry | undefined,
  fn: (h: DbHandle) => Promise<T>,
  targetOf: (res: T) => string | false | undefined,
): Promise<T> =>
  audit
    ? db.transaction(async (tx) => {
        const res = await fn(tx);
        const t = targetOf(res);
        if (t !== false) await auditInTx(tx, audit, t);
        return res;
      })
    : fn(db);

export const auditedRow = <T extends { id: string } | null>(
  db: DbHandle,
  audit: KnowledgeAuditEntry | undefined,
  fn: (h: DbHandle) => Promise<T>,
) => audited(db, audit, fn, (r) => r?.id ?? false);

export const auditedDel = (
  db: DbHandle,
  audit: KnowledgeAuditEntry | undefined,
  id: string,
  fn: (h: DbHandle) => Promise<boolean>,
) => audited(db, audit, fn, (ok) => (ok ? id : false));

export const rangeCoversPathSql = (sourcePath: SQL, paths: SQL = sql`r.paths`) =>
  sql`(jsonb_array_length(${paths}) = 0 or (${sourcePath} is not null and exists (
    select 1 from jsonb_array_elements_text(${paths}) p
    where ${sourcePath} = p or left(${sourcePath}, char_length(p) + 1) = p || '/'
  )))`;

const sourceScopeSql = (id: SQL, baseId: SQL, srcId: SQL, path: SQL) =>
  sql`exists (
    select 1 from knowledge_sources s
    where s.id = ${srcId} and s.base_id = ${baseId} and s.status in ('active', 'paused')
      and exists (
        select 1 from knowledge_document_source_ranges dsr join knowledge_source_ranges r on r.id = dsr.range_id
        where dsr.document_id = ${id} and r.source_id = s.id and r.enabled and ${rangeCoversPathSql(path)}
      )
  )`;

export function readableDocumentSql(alias: string): SQL {
  const d = sql.raw(alias);
  return sql`${d}.status = 'ready' and ${d}.current_version_id is not null and ${d}.disabled_reason is null
    and (${d}.source_connection_id is null or ${sourceScopeSql(sql`${d}.id`, sql`${d}.base_id`, sql`${d}.source_connection_id`, sql`${d}.source_path`)})`;
}

export async function sourceScopeAllowsDocument(db: DbHandle, doc: DocRow) {
  if (doc.sourceConnectionId === null) return true;
  const [r] = await db.execute<{ ok: boolean }>(
    sql`select ${sourceScopeSql(sql`${doc.id}`, sql`${doc.baseId}`, sql`${doc.sourceConnectionId}`, sql`${doc.sourcePath}::text`)} as ok`,
  );
  return r?.ok === true;
}

export const loadSourceRanges = (db: DbHandle, sourceId: string) =>
  db
    .select(C.pickCols(ksr, 'id', 'kind', 'externalId', 'ref', 'paths', 'enabled'))
    .from(ksr)
    .where(eq(ksr.sourceId, sourceId))
    .orderBy(asc(ksr.id));

export async function sourceSnapshotMatchesTx(tx: Transaction, snap: SourceReadSnapshot) {
  const src = await C.forShare(
    tx,
    ks,
    eq(ks.id, snap.sourceId),
    eq(ks.status, 'active'),
    eq(ks.baseId, snap.baseId),
    eq(ks.type, snap.type),
    sql`${ks.config} = ${JSON.stringify(snap.config)}::text::jsonb`,
    sql`${ks.secretsEncrypted} is not distinct from ${snap.secretsEncrypted}`,
  );
  return src !== null && Bun.deepEquals(await loadSourceRanges(tx, snap.sourceId), snap.ranges, true);
}

export const disableDocumentsBySourceTx = (tx: Transaction, sourceId: string) =>
  tx
    .update(kd)
    .set({ status: 'disabled', disabledReason: sql`coalesce(${kd.disabledReason}, 'source')`, updatedAt: new Date() })
    .where(eq(kd.sourceConnectionId, sourceId))
    .returning();

export async function usableSourceChunks(tx: DbHandle, page: WikiPageRow, chunkIds: string[]) {
  const wanted = new Set(chunkIds);
  if (!wanted.size) return { usable: [], unusable: 0 };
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

const shareLockIds = (tx: Transaction, table: C.KeysetTable, ids: string[]) =>
  ids.length
    ? tx.select({ id: table.id }).from(table).where(inArray(table.id, ids)).orderBy(asc(table.id)).for('share')
    : undefined;

export async function lockWikiSourceScope(tx: Transaction, baseId: string, chunkIds: string[]) {
  const wanted = [...new Set(chunkIds)];
  if (!wanted.length) return;
  const rows = await tx
    .select({ documentId: kc.documentId, sourceConnectionId: kd.sourceConnectionId })
    .from(kc)
    .innerJoin(kd, eq(kd.id, kc.documentId))
    .where(and(eq(kc.baseId, baseId), inArray(kc.id, wanted)));
  await shareLockIds(
    tx,
    ks,
    [...new Set(rows.map((r) => r.sourceConnectionId).filter((x): x is string => x != null))].sort(),
  );
  await shareLockIds(tx, kd, [...new Set(rows.map((r) => r.documentId))].sort());
}

export async function markWikiStaleByDocumentsTx(tx: Transaction, docIds: string[]) {
  if (!docIds.length) return 0;
  const pageIds = [...new Set(await C.pluck(tx, kws, kws.pageId, { where: [inArray(kws.documentId, docIds)] }))].sort();
  if (!pageIds.length) return 0;
  const locked = await tx
    .select(C.pickCols(kwp, 'id', 'status'))
    .from(kwp)
    .where(inArray(kwp.id, pageIds))
    .orderBy(asc(kwp.id))
    .for('update');
  await tx.update(kws).set({ stale: true }).where(inArray(kws.documentId, docIds));
  const staleIds = locked.filter((p) => p.status === 'published' || p.status === 'stale').map((p) => p.id);
  if (staleIds.length)
    await tx.update(kwp).set({ status: 'stale', updatedAt: new Date() }).where(inArray(kwp.id, staleIds));
  return pageIds.length;
}

// ── Bases ──

async function assertUsableAsrProfile(db: DbHandle, id: string | null | undefined) {
  if (id == null) return;
  const p = await C.getById(db, kmp, id);
  if (p?.kind !== 'asr' || !p.enabled) fail('INVALID_INPUT', ASR_PROFILE_INVALID_MESSAGE);
}

export async function createBase(
  db: DbHandle,
  { id, ...rest }: Omit<typeof kb.$inferInsert, 'id' | 'createdAt' | 'updatedAt'> & { id?: string | undefined },
  audit?: KnowledgeAuditEntry,
) {
  await assertUsableAsrProfile(db, rest.asrProfileId);
  return auditedRow(db, audit, (h) => bases.insert(h, { id: id ?? newId('knowledgeBase'), ...rest }));
}

export const getBase = bases.get;
export const baseSlugExists = (db: DbHandle, slug: string) => C.existsWhere(db, kb, eq(kb.slug, slug));
export const listBases = (db: DbHandle, o?: PageOptions, access?: ResourceAccessFilter) =>
  bases.page(db, {
    ...pageOpts(o),
    where: [access ? C.resourceScopeWhere(access, kb.id, kb.ownerBusinessId) : undefined],
  });

export type BaseListStats = {
  documentCount: number;
  faqCount: number;
  wikiPageCount: number;
  activeJobCount: number;
};

export async function getBaseListStats(db: DbHandle, baseIds: string[]): Promise<Map<string, BaseListStats>> {
  const uniqueIds = [...new Set(baseIds)];
  const out = new Map<string, BaseListStats>(
    uniqueIds.map((id) => [id, { documentCount: 0, faqCount: 0, wikiPageCount: 0, activeJobCount: 0 }]),
  );
  if (!uniqueIds.length) return out;
  const idList = sql.join(
    uniqueIds.map((id) => sql`${id}`),
    sql`, `,
  );
  const rows = (await db.execute(sql`
    with ids(id) as (select unnest(array[${idList}]::text[])),
    doc_stats as (
      select d.base_id as id,
        count(*) filter (where d.content_kind = 'document')::int as document_count,
        count(*) filter (where d.content_kind = 'faq')::int as faq_count
      from knowledge_documents d
      where d.base_id in (select id from ids)
      group by d.base_id
    ),
    wiki_stats as (
      select p.base_id as id, count(*)::int as wiki_page_count
      from knowledge_wiki_pages p
      where p.base_id in (select id from ids)
      group by p.base_id
    ),
    job_stats as (
      select j.base_id as id, count(*)::int as active_job_count
      from knowledge_jobs j
      where j.base_id in (select id from ids) and j.status in ('queued', 'running')
      group by j.base_id
    )
    select
      i.id,
      coalesce(d.document_count, 0)::int as "documentCount",
      coalesce(d.faq_count, 0)::int as "faqCount",
      coalesce(w.wiki_page_count, 0)::int as "wikiPageCount",
      coalesce(j.active_job_count, 0)::int as "activeJobCount"
    from ids i
    left join doc_stats d on d.id = i.id
    left join wiki_stats w on w.id = i.id
    left join job_stats j on j.id = i.id
  `)) as Array<{ id: string } & BaseListStats>;
  for (const r of rows) {
    out.set(r.id, {
      documentCount: Number(r.documentCount) || 0,
      faqCount: Number(r.faqCount) || 0,
      wikiPageCount: Number(r.wikiPageCount) || 0,
      activeJobCount: Number(r.activeJobCount) || 0,
    });
  }
  return out;
}

type BasePatch = C.PatchOf<Omit<BaseRow, 'id' | 'slug' | 'serverId' | 'ownerBusinessId' | 'createdAt' | 'updatedAt'>>;

export async function updateBase(db: Database, id: string, patch: BasePatch, audit?: KnowledgeAuditEntry) {
  await assertUsableAsrProfile(db, patch.asrProfileId);
  return auditedRow(db, audit, (h) => bases.update(h, id, C.patchFields(patch, { updatedAt: new Date() })));
}

export const listPinnedBaseIds = (db: Database, businessId: string) =>
  C.pluck(db, kbp, kbp.baseId, { where: [eq(kbp.businessId, businessId)], orderBy: [desc(kbp.pinnedAt)] });

export async function setBasePin(db: Database, businessId: string, baseId: string, pinned: boolean) {
  if (pinned) await db.insert(kbp).values({ businessId, baseId }).onConflictDoNothing();
  else await C.deleteWhere(db, kbp, eq(kbp.businessId, businessId), eq(kbp.baseId, baseId));
}

type BaseSummaryRow = {
  documents: number;
  faqs: number;
  wikiPages: number;
  sources: number;
  folders: number;
  tags: number;
  lastJob: { id: string; type: string; status: JobStatus; createdAt: string; updatedAt: string } | null;
};

export async function getBaseSummary(db: Database, baseId: string) {
  const [r] = (await db.execute(sql`
    select
      (select count(*)::int from knowledge_documents d where d.base_id = b.id and d.content_kind = 'document') as documents,
      (select count(*)::int from knowledge_documents d where d.base_id = b.id and d.content_kind = 'faq') as faqs,
      (select count(*)::int from knowledge_wiki_pages p where p.base_id = b.id) as "wikiPages",
      (select count(*)::int from knowledge_sources s where s.base_id = b.id) as sources,
      (select count(*)::int from knowledge_folders f where f.base_id = b.id) as folders,
      (select count(*)::int from knowledge_tags t where t.base_id = b.id) as tags,
      case when lj.id is not null then jsonb_build_object(
        'id', lj.id, 'type', lj.type, 'status', lj.status, 'createdAt', lj.created_at, 'updatedAt', lj.updated_at
      ) end as "lastJob"
    from knowledge_bases b
    left join lateral (
      select j.id, j.type, j.status, j.created_at, coalesce(j.ended_at, j.started_at, j.created_at) as updated_at
      from knowledge_jobs j where j.base_id = b.id order by j.created_at desc, j.id desc limit 1
    ) lj on true where b.id = ${baseId}
  `)) as BaseSummaryRow[];
  if (!r) return null;
  const lj = r.lastJob;
  return { ...r, lastJob: lj && { ...lj, createdAt: toDate(lj.createdAt), updatedAt: toDate(lj.updatedAt) } };
}

type BaseActivityItem = {
  id: string;
  action: string;
  actor: string;
  status: string;
  createdAt: Date;
  targetKind: 'base' | 'document' | 'tag';
};

export async function listBaseActivity(
  db: Database,
  baseId: string,
  o?: PageOptions,
): Promise<C.CursorPage<BaseActivityItem> | null> {
  const limit = pageLimit(o);
  let bound = sql``;
  if (o?.cursor != null) {
    if (o.cursor.includes('\u0000')) return null;
    const [anc] = await db
      .select({ id: al.id, target: al.target, createdAt: al.createdAt })
      .from(al)
      .where(eq(al.id, o.cursor))
      .limit(1);
    if (!anc?.target) return null;
    const valid =
      anc.target === baseId ||
      (await C.existsWhere(db, kd, eq(kd.id, anc.target), eq(kd.baseId, baseId))) ||
      (await C.existsWhere(db, kt, eq(kt.id, anc.target), eq(kt.baseId, baseId)));
    if (!valid) return null;
    bound = sql`and (a.created_at, a.id) < (${anc.createdAt}, ${anc.id})`;
  }
  const lim = limit + 1;
  const cols = sql`a.id, a.action, a.actor, a.status, a.created_at as "createdAt"`;
  const ord = sql`order by a.created_at desc, a.id desc limit ${lim}`;
  const rows = (await db.execute(sql`
    select * from (
      (select ${cols}, 'base'::text as "targetKind" from audit_log a where a.target = ${baseId} ${bound} ${ord})
      union all
      (select ${cols}, 'document'::text as "targetKind" from knowledge_documents d join audit_log a on a.target = d.id where d.base_id = ${baseId} ${bound} ${ord})
      union all
      (select ${cols}, 'tag'::text as "targetKind" from knowledge_tags t join audit_log a on a.target = t.id where t.base_id = ${baseId} ${bound} ${ord})
    ) u
    order by u."createdAt" desc, u.id desc
    limit ${lim}
  `)) as Array<Omit<BaseActivityItem, 'createdAt'> & { createdAt: Date | string }>;
  return C.paginate(
    rows.map((r) => ({ ...r, createdAt: toDate(r.createdAt) })),
    limit,
  );
}

// ── Folders & Tags ──

export const createFolder = (
  db: Database,
  i: { baseId: string; parentId: string | null; name: string; path: string },
  audit?: KnowledgeAuditEntry,
) => auditedRow(db, audit, (h) => folders.insert(h, { id: newId('knowledgeFolder'), ...i }));

export const listFolders = (db: Database, baseId: string, o?: PageOptions) =>
  folders.page(db, { where: [eq(kf.baseId, baseId)], column: kf.id, direction: 'asc', ...pageOpts(o) });
export const listAllFolders = folders.listByParent;
export const getFolder = folders.get;

export const deleteFolder = (db: Database, id: string, audit?: KnowledgeAuditEntry) =>
  (audit
    ? db.transaction(async (tx) => {
        const row = await C.deleteOne(tx, kf, eq(kf.id, id));
        if (row) await auditInTx(tx, audit, row.id, { baseId: row.baseId, path: row.path });
        return row;
      })
    : C.deleteOne(db, kf, eq(kf.id, id))
  ).then(Boolean);

export const updateFolder = (
  db: Database,
  id: string,
  p: { parentId?: string | null | undefined; name?: string | undefined },
  audit?: KnowledgeAuditEntry,
) =>
  db.transaction(async (tx) => {
    const f = await folders.get(tx, id);
    if (!f) return null;
    const [nextParentId, nextName] = [p.parentId === undefined ? f.parentId : p.parentId, p.name ?? f.name];
    let nextPath = `/${nextName}`;
    if (nextParentId) {
      const parent = (await folders.get(tx, nextParentId)) ?? fail('NOT_FOUND', '父文件夹不存在');
      if (parent.baseId !== f.baseId) fail('INVALID_INPUT', '父文件夹属于其他知识库');
      if (parent.path === f.path || parent.path.startsWith(`${f.path}/`))
        fail('INVALID_INPUT', '不能移动到自身或子孙文件夹下');
      nextPath = `${parent.path}/${nextName}`;
    }
    const row = await folders.update(tx, f.id, { parentId: nextParentId, name: nextName, path: nextPath });
    if (!row) throw new Error('knowledge folder update returned no row');
    await tx.execute(sql`
      update ${kf} set path = ${nextPath} || substr(path, char_length(${f.path}::text) + 1)
      where base_id = ${f.baseId} and path like ${prefixPattern(`${f.path}/`)}
    `);
    await auditInTx(tx, audit, row.id);
    return row;
  });

export const findTagByName = (db: DbHandle, baseId: string, name: string) =>
  C.getOne(db, kt, eq(kt.baseId, baseId), eq(kt.name, name));
export const getTag = tags.get;
export const listTags = tags.listByParent;
export const updateTag = (db: Database, id: string, name: string, audit?: KnowledgeAuditEntry) =>
  auditedRow(db, audit, (h) => tags.update(h, id, { name }));
export const deleteTag = (db: Database, id: string, audit?: KnowledgeAuditEntry) =>
  auditedDel(db, audit, id, (h) => tags.del(h, id));

export const upsertTag = (db: Database, baseId: string, name: string, audit?: KnowledgeAuditEntry) =>
  audited(
    db,
    audit,
    async (h) => {
      const ins = await C.insertIgnore(h, kt, { id: newId('knowledgeTag'), baseId, name });
      if (ins) return { row: ins, created: true };
      const row = await findTagByName(h, baseId, name);
      if (!row) throw new Error('knowledge tag upsert lost its row');
      return { row, created: false };
    },
    (r) => (r.created ? r.row.id : false),
  ).then((r) => r.row);

export async function upsertTags(db: DbHandle, baseId: string, names: string[]) {
  const unique = [...new Set(names)];
  if (!unique.length) return [];
  for (let i = 0; i < unique.length; i += 500) {
    await db
      .insert(kt)
      .values(unique.slice(i, i + 500).map((name) => ({ id: newId('knowledgeTag'), baseId, name })))
      .onConflictDoNothing();
  }
  const byName = new Map((await tags.listByParent(db, baseId, inArray(kt.name, unique))).map((r) => [r.name, r]));
  return unique.map((n) => {
    const r = byName.get(n);
    if (!r) throw new Error('knowledge tag upsert lost its row');
    return r;
  });
}

const insertDocTagsTx = (tx: Transaction, docId: string, tagIds: string[], origin: 'manual' | 'auto') =>
  tagIds.length
    ? tx
        .insert(kdt)
        .values(tagIds.map((tagId) => ({ documentId: docId, tagId, origin })))
        .onConflictDoNothing()
    : Promise.resolve();

export const setDocumentTags = (db: DbHandle, docId: string, tagIds: string[]) =>
  db.transaction((tx) =>
    C.replaceChild(
      tx,
      kdt,
      kdt.documentId,
      docId,
      [...new Set(tagIds)].map((tagId) => ({ documentId: docId, tagId, origin: 'manual' as const })),
    ),
  );

export async function reconcileDocumentTags(db: DbHandle, docId: string, baseId: string, names: string[]) {
  const targetIds = new Set((await upsertTags(db, baseId, names)).map((r) => r.id));
  await db.transaction(async (tx) => {
    const curIds = new Set(await C.pluck(tx, kdt, kdt.tagId, { where: [eq(kdt.documentId, docId)] }));
    const removed = [...curIds].filter((id) => !targetIds.has(id));
    if (removed.length) await tx.delete(kdt).where(and(eq(kdt.documentId, docId), inArray(kdt.tagId, removed)));
    await insertDocTagsTx(
      tx,
      docId,
      [...targetIds].filter((id) => !curIds.has(id)),
      'manual',
    );
  });
}

export const replaceAutoTags = (db: Database, docId: string, tagIds: string[]) =>
  db.transaction(async (tx) => {
    await tx.delete(kdt).where(and(eq(kdt.documentId, docId), eq(kdt.origin, 'auto')));
    await insertDocTagsTx(tx, docId, [...new Set(tagIds)], 'auto');
  });

export async function getDocumentTagNames(db: DbHandle, docIds: string[]) {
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

async function applyWikiStructureTx(tx: Transaction, page: WikiPageRow, p: WikiStructure) {
  if (p.parentId != null) {
    const parentBase =
      (await C.val(tx, kwp, kwp.baseId, eq(kwp.id, p.parentId))) ?? fail('NOT_FOUND', '父 Wiki 页面不存在');
    if (parentBase !== page.baseId) fail('INVALID_INPUT', '父 Wiki 页面属于其他知识库');
    const cycle = await tx.execute<{ id: string }>(sql`
      with recursive ancestors as (
        select id, parent_id from knowledge_wiki_pages where id = ${p.parentId}
        union all select p.id, p.parent_id from knowledge_wiki_pages p join ancestors a on p.id = a.parent_id
      ) select id from ancestors where id = ${page.id} limit 1
    `);
    if (cycle.length) fail('INVALID_INPUT', '不能把 Wiki 页面移动到自身或子孙页面下');
  }
  const row = await wikiPages.update(tx, page.id, C.patchFields(p, { updatedAt: new Date() }));
  if (!row) throw new Error('knowledge wiki page update returned no row');
  return row;
}

async function lockWikiPageTx(tx: Transaction, pageId: string, expectedVersionId?: string | null) {
  const page = await wikiPages.lock(tx, pageId);
  if (!page) return null;
  if (expectedVersionId !== undefined) {
    const [latestId] = await C.pluck(tx, kwv, kwv.id, {
      where: [eq(kwv.pageId, pageId)],
      orderBy: [desc(kwv.version)],
      limit: 1,
    });
    if ((latestId ?? null) !== expectedVersionId) fail('CONFLICT_STALE', 'Wiki 页面已被修改，请刷新后重试');
  }
  return page;
}

export function createWikiPage(
  db: Database,
  i: { baseId: string; slug: string; title: string; parentId?: string | null; position?: number },
  audit?: KnowledgeAuditEntry,
) {
  const create = (h: DbHandle) =>
    wikiPages.insert(h, { id: newId('knowledgeWikiPage'), baseId: i.baseId, slug: i.slug, title: i.title });
  const hasStruct = i.parentId !== undefined || i.position !== undefined;
  if (!hasStruct && !audit) return create(db);
  return db.transaction(async (tx) => {
    let row = await create(tx);
    if (hasStruct) row = await applyWikiStructureTx(tx, row, { parentId: i.parentId, position: i.position });
    await auditInTx(tx, audit, row.id);
    return row;
  });
}

export const listWikiSourcesByPageIds = (db: DbHandle, pageIds: string[]) =>
  pageIds.length ? C.listRows(db, kws, { where: [inArray(kws.pageId, pageIds)] }) : Promise.resolve([]);
export const getWikiPage = wikiPages.get;
export const listWikiPages = (db: Database, baseId: string, o?: PageOptions) =>
  wikiPages.page(db, { where: [eq(kwp.baseId, baseId)], ...pageOpts(o) });

export const saveWikiDraft = (
  db: Database,
  pageId: string,
  i: {
    markdown: string;
    sourceChunkIds: string[];
    model: string;
    generatedBy: WikiVerRow['generatedBy'];
    expectedVersion?: string | null;
    structure?: WikiStructure;
  },
  audit?: KnowledgeAuditEntry,
) =>
  db.transaction(async (tx) => {
    const page = await lockWikiPageTx(tx, pageId, i.expectedVersion);
    if (!page) return null;
    if (i.structure) await applyWikiStructureTx(tx, page, i.structure);
    const ver = await wikiVers.insert(tx, {
      id: newId('knowledgeWikiVersion'),
      pageId,
      version: sql`(select coalesce(max(${kwv.version}), 0) + 1 from ${kwv} where ${kwv.pageId} = ${pageId})`,
      ...C.pickCols(i, 'markdown', 'sourceChunkIds', 'model', 'generatedBy'),
    });
    await auditInTx(tx, audit, pageId);
    return ver;
  });

export async function publishWikiVersionTx(tx: Transaction, pageId: string, verId: string) {
  const preview = await wikiPages.get(tx, pageId);
  const ver = preview && (await wikiVers.getByParent(tx, pageId, verId));
  if (!preview || !ver) return null;
  if (ver.generatedBy === 'sdk' && !ver.sourceChunkIds.length) fail('CONFLICT', '模型生成的 Wiki 没有来源，不能发布');
  await lockWikiSourceScope(tx, preview.baseId, ver.sourceChunkIds);
  const page = await wikiPages.lock(tx, pageId);
  if (!page) return null;
  const checked = await usableSourceChunks(tx, page, ver.sourceChunkIds);
  if (checked.unusable > 0) fail('CONFLICT', '草稿引用的来源已删除或禁用，请重新生成后再发布');
  const row = await wikiPages.update(tx, pageId, {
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

export const listWikiVersions = (db: Database, pageId: string, o?: PageOptions) =>
  wikiVers.page(db, { where: [eq(kwv.pageId, pageId)], column: kwv.version, ...pageOpts(o) });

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
    const page = await lockWikiPageTx(tx, pageId, expectedVersionId);
    if (!page) return null;
    const row = await applyWikiStructureTx(tx, page, rest);
    await auditInTx(tx, audit, row.id);
    return row;
  });

export async function getWikiVersionDiff(db: Database, pageId: string, fromId: string, toId: string) {
  const vers = await wikiVers.listByParent(db, pageId, inArray(kwv.id, [fromId, toId]));
  const [from, to] = [vers.find((v) => v.id === fromId), vers.find((v) => v.id === toId)];
  if (!from || !to) return null;
  const { added: addedLines, removed: removedLines } = diffLines(from.markdown, to.markdown);
  const [fromS, toS] = [new Set(from.sourceChunkIds), new Set(to.sourceChunkIds)];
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
