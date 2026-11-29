import { AppError, ASR_PROFILE_INVALID_MESSAGE } from '@agentport/core';
import {
  ADMIN_PAGE_LIMIT_MAX,
  KNOWLEDGE_DOCUMENT_TITLE_MAX_CHARS,
  PAGE_LIMIT_DEFAULT,
  type ResourceAccessFilter,
} from '@agentport/shared';
import { and, asc, desc, eq, inArray, type SQL, sql } from 'drizzle-orm';
import type { Database, DbHandle, Transaction } from '../../client.js';
import { newId } from '../../id.js';
import * as s from '../../schema.js';
import { resourceScopeWhere } from '../access.js';
import * as c from '../crud.js';
import { prefixPattern } from '../like.js';
import { keysetPage, keysetQueryPage } from '../pagination.js';

export type KnowledgeBaseRow = typeof s.knowledgeBases.$inferSelect;
export type KnowledgeFolderRow = typeof s.knowledgeFolders.$inferSelect;
export type KnowledgeTagRow = typeof s.knowledgeTags.$inferSelect;
export type KnowledgeDocumentRow = typeof s.knowledgeDocuments.$inferSelect;
export type KnowledgeVersionRow = typeof s.knowledgeDocumentVersions.$inferSelect;
export type KnowledgeChunkRow = typeof s.knowledgeChunks.$inferSelect;
export type KnowledgeJobRow = typeof s.knowledgeJobs.$inferSelect;
export type KnowledgeSourceRow = typeof s.knowledgeSources.$inferSelect;
export type KnowledgeSourceRangeRow = typeof s.knowledgeSourceRanges.$inferSelect;
export type KnowledgeSyncRunRow = typeof s.knowledgeSyncRuns.$inferSelect;
export type KnowledgeSyncItemRow = typeof s.knowledgeSyncItems.$inferSelect;
export type KnowledgeWikiPageRow = typeof s.knowledgeWikiPages.$inferSelect;
export type KnowledgeWikiVersionRow = typeof s.knowledgeWikiVersions.$inferSelect;
export type KnowledgeModelProfileRow = typeof s.knowledgeModelProfiles.$inferSelect;

type SourceRangeSnapshot = Pick<
  KnowledgeSourceRangeRow,
  'id' | 'kind' | 'externalId' | 'ref' | 'paths' | 'enabled'
>;
export type SourceReadSnapshot = {
  sourceId: string;
  baseId: string;
  type: KnowledgeSourceRow['type'];
  config: Record<string, unknown>;
  secretsEncrypted: string | null;
  ranges: SourceRangeSnapshot[];
};
export type SourceDocumentPatch = Pick<
  KnowledgeDocumentRow,
  'title' | 'sourceUrl' | 'sourcePath' | 'mimeType' | 'sizeBytes' | 'metadata'
>;
export interface PageOptions {
  cursor?: string | null;
  limit?: number;
}

export const INSERT_CHUNK = 500;
export const toDate = (value: Date | string) => (value instanceof Date ? value : new Date(value));
export const clampDocumentTitle = (title: string) =>
  [...title].slice(0, KNOWLEDGE_DOCUMENT_TITLE_MAX_CHARS).join('');
export const pageLimit = (options: PageOptions) =>
  Math.min(Math.max(options.limit ?? PAGE_LIMIT_DEFAULT, 1), ADMIN_PAGE_LIMIT_MAX);

export function readableDocumentSql(alias: string): SQL {
  const d = sql.raw(alias);
  return sql`${d}.status = 'ready' and ${d}.current_version_id is not null and ${d}.disabled_reason is null
    and (${d}.source_connection_id is null or ${sourceScopeSql({ id: sql`${d}.id`, baseId: sql`${d}.base_id`, sourceConnectionId: sql`${d}.source_connection_id`, sourcePath: sql`${d}.source_path` })})`;
}

export function rangeCoversPathSql(sourcePath: SQL, paths: SQL = sql`r.paths`): SQL {
  return sql`(jsonb_array_length(${paths}) = 0 or (${sourcePath} is not null and exists (
    select 1 from jsonb_array_elements_text(${paths}) p where ${sourcePath} = p or left(${sourcePath}, char_length(p) + 1) = p || '/'
  )))`;
}

function sourceScopeSql(doc: {
  id: SQL;
  baseId: SQL;
  sourceConnectionId: SQL;
  sourcePath: SQL;
}): SQL {
  return sql`exists (
    select 1 from knowledge_sources ks where ks.id = ${doc.sourceConnectionId} and ks.base_id = ${doc.baseId} and ks.status in ('active', 'paused')
      and exists (
        select 1 from knowledge_document_source_ranges dsr join knowledge_source_ranges r on r.id = dsr.range_id
        where dsr.document_id = ${doc.id} and r.source_id = ks.id and r.enabled and ${rangeCoversPathSql(doc.sourcePath)}
      )
  )`;
}

export async function sourceScopeAllowsDocument(db: DbHandle, document: KnowledgeDocumentRow) {
  if (document.sourceConnectionId === null) return true;
  const result = await db.execute<{ ok: boolean }>(sql`
    select ${sourceScopeSql({ id: sql`${document.id}`, baseId: sql`${document.baseId}`, sourceConnectionId: sql`${document.sourceConnectionId}`, sourcePath: sql`${document.sourcePath}::text` })} as ok
  `);
  return result[0]?.ok === true;
}

export function listRangeSnapshotsTx(
  tx: Transaction,
  sourceId: string,
): Promise<SourceRangeSnapshot[]> {
  const { id, kind, externalId, ref, paths, enabled } = s.knowledgeSourceRanges;
  return tx
    .select({ id, kind, externalId, ref, paths, enabled })
    .from(s.knowledgeSourceRanges)
    .where(eq(s.knowledgeSourceRanges.sourceId, sourceId))
    .orderBy(asc(id));
}

export async function sourceSnapshotMatchesTx(tx: Transaction, snapshot: SourceReadSnapshot) {
  const [source] = await tx
    .select({ id: s.knowledgeSources.id })
    .from(s.knowledgeSources)
    .where(
      and(
        eq(s.knowledgeSources.id, snapshot.sourceId),
        eq(s.knowledgeSources.status, 'active'),
        eq(s.knowledgeSources.baseId, snapshot.baseId),
        eq(s.knowledgeSources.type, snapshot.type),
        sql`${s.knowledgeSources.config} = ${JSON.stringify(snapshot.config)}::jsonb`,
        sql`${s.knowledgeSources.secretsEncrypted} is not distinct from ${snapshot.secretsEncrypted}`,
      ),
    )
    .for('share')
    .limit(1);
  if (!source) return false;
  const ranges = await listRangeSnapshotsTx(tx, snapshot.sourceId);
  return (
    ranges.length === snapshot.ranges.length &&
    ranges.every((r, i) => {
      const e = snapshot.ranges[i];
      return (
        e !== undefined &&
        r.id === e.id &&
        r.kind === e.kind &&
        r.externalId === e.externalId &&
        r.ref === e.ref &&
        r.enabled === e.enabled &&
        JSON.stringify(r.paths) === JSON.stringify(e.paths)
      );
    })
  );
}

export const disableDocumentsBySourceTx = (tx: Transaction, sourceId: string) =>
  tx
    .update(s.knowledgeDocuments)
    .set({
      status: 'disabled',
      disabledReason: sql`coalesce(${s.knowledgeDocuments.disabledReason}, 'source')`,
      updatedAt: new Date(),
    })
    .where(eq(s.knowledgeDocuments.sourceConnectionId, sourceId))
    .returning();

export async function usableSourceChunks(
  tx: DbHandle,
  page: KnowledgeWikiPageRow,
  chunkIds: string[],
) {
  const wanted = new Set(chunkIds);
  if (wanted.size === 0)
    return {
      usable: [] as Array<{ chunkId: string; documentId: string; versionId: string }>,
      unusable: 0,
    };
  const rows = await tx
    .select({
      chunkId: s.knowledgeChunks.id,
      documentId: s.knowledgeChunks.documentId,
      versionId: s.knowledgeChunks.versionId,
    })
    .from(s.knowledgeChunks)
    .innerJoin(s.knowledgeDocuments, eq(s.knowledgeDocuments.id, s.knowledgeChunks.documentId))
    .where(
      and(
        eq(s.knowledgeChunks.baseId, page.baseId),
        inArray(s.knowledgeChunks.id, [...wanted]),
        eq(s.knowledgeChunks.enabled, true),
        sql`${s.knowledgeDocuments.contentKind} <> 'wiki'`,
        readableDocumentSql('knowledge_documents'),
        eq(s.knowledgeChunks.versionId, s.knowledgeDocuments.currentVersionId),
      ),
    );
  return { usable: rows, unusable: wanted.size - rows.length };
}

export async function lockWikiSourceScope(tx: Transaction, baseId: string, chunkIds: string[]) {
  const wanted = [...new Set(chunkIds)];
  if (wanted.length === 0) return;
  const rows = await tx
    .select({
      documentId: s.knowledgeChunks.documentId,
      sourceConnectionId: s.knowledgeDocuments.sourceConnectionId,
    })
    .from(s.knowledgeChunks)
    .innerJoin(s.knowledgeDocuments, eq(s.knowledgeDocuments.id, s.knowledgeChunks.documentId))
    .where(and(eq(s.knowledgeChunks.baseId, baseId), inArray(s.knowledgeChunks.id, wanted)));
  const sourceIds = [
    ...new Set(rows.map((r) => r.sourceConnectionId).filter((id): id is string => id != null)),
  ].sort();
  if (sourceIds.length > 0) {
    await tx
      .select({ id: s.knowledgeSources.id })
      .from(s.knowledgeSources)
      .where(inArray(s.knowledgeSources.id, sourceIds))
      .orderBy(asc(s.knowledgeSources.id))
      .for('share');
  }
  const documentIds = [...new Set(rows.map((r) => r.documentId))].sort();
  if (documentIds.length > 0) {
    await tx
      .select({ id: s.knowledgeDocuments.id })
      .from(s.knowledgeDocuments)
      .where(inArray(s.knowledgeDocuments.id, documentIds))
      .orderBy(asc(s.knowledgeDocuments.id))
      .for('share');
  }
}

export async function markWikiStaleByDocumentsTx(tx: Transaction, documentIds: string[]) {
  if (documentIds.length === 0) return 0;
  const linked = await tx
    .select({ pageId: s.knowledgeWikiSources.pageId })
    .from(s.knowledgeWikiSources)
    .where(inArray(s.knowledgeWikiSources.documentId, documentIds));
  const pageIds = [...new Set(linked.map((r) => r.pageId))].sort();
  if (pageIds.length === 0) return 0;
  const locked = await tx
    .select({ id: s.knowledgeWikiPages.id, status: s.knowledgeWikiPages.status })
    .from(s.knowledgeWikiPages)
    .where(inArray(s.knowledgeWikiPages.id, pageIds))
    .orderBy(asc(s.knowledgeWikiPages.id))
    .for('update');
  await tx
    .update(s.knowledgeWikiSources)
    .set({ stale: true })
    .where(inArray(s.knowledgeWikiSources.documentId, documentIds));
  const staleIds = locked
    .filter((p) => p.status === 'published' || p.status === 'stale')
    .map((p) => p.id);
  if (staleIds.length > 0) {
    await tx
      .update(s.knowledgeWikiPages)
      .set({ status: 'stale', updatedAt: new Date() })
      .where(inArray(s.knowledgeWikiPages.id, staleIds));
  }
  return pageIds.length;
}

type BaseInsert = typeof s.knowledgeBases.$inferInsert;
type ProfileInsert = typeof s.knowledgeModelProfiles.$inferInsert;

async function assertUsableAsrProfile(db: DbHandle, profileId: string) {
  const profile = await c.pickOne(
    db,
    s.knowledgeModelProfiles,
    { kind: s.knowledgeModelProfiles.kind, enabled: s.knowledgeModelProfiles.enabled },
    eq(s.knowledgeModelProfiles.id, profileId),
  );
  if (profile?.kind !== 'asr' || !profile.enabled)
    throw new AppError('INVALID_INPUT', ASR_PROFILE_INVALID_MESSAGE);
}

export async function createBase(
  db: DbHandle,
  input: Omit<BaseInsert, 'id' | 'createdAt' | 'updatedAt'> & { id?: string | undefined },
) {
  if (input.asrProfileId != null) await assertUsableAsrProfile(db, input.asrProfileId);
  const { id, ...rest } = input;
  return c.insertRow(
    db,
    s.knowledgeBases,
    { id: id ?? newId('knowledgeBase'), ...rest },
    'knowledge base',
  );
}

export const getBase = (db: Database, id: string) => c.getById(db, s.knowledgeBases, id);

export const listBases = (db: Database, options: PageOptions = {}, access?: ResourceAccessFilter) =>
  keysetQueryPage(db, {
    table: s.knowledgeBases,
    cursor: options.cursor,
    limit: pageLimit(options),
    where: [
      access
        ? resourceScopeWhere(access, s.knowledgeBases.id, s.knowledgeBases.ownerBusinessId)
        : undefined,
    ],
  });

export async function updateBase(
  db: Database,
  id: string,
  patch: Partial<
    Pick<
      BaseInsert,
      | 'name'
      | 'description'
      | 'status'
      | 'embeddingProfileId'
      | 'rerankProfileId'
      | 'asrProfileId'
      | 'settings'
    >
  >,
) {
  if (patch.asrProfileId != null) await assertUsableAsrProfile(db, patch.asrProfileId);
  return c.updateById(db, s.knowledgeBases, id, c.touchPatch({ ...patch }));
}

export const deleteBase = (db: Database, id: string) => c.deleteById(db, s.knowledgeBases, id);

export async function listPinnedBaseIds(db: Database, businessId: string) {
  const rows = await db
    .select({ baseId: s.knowledgeBasePins.baseId })
    .from(s.knowledgeBasePins)
    .where(eq(s.knowledgeBasePins.businessId, businessId))
    .orderBy(desc(s.knowledgeBasePins.pinnedAt));
  return rows.map((row) => row.baseId);
}

export async function setBasePin(
  db: Database,
  businessId: string,
  baseId: string,
  pinned: boolean,
) {
  if (pinned)
    await db.insert(s.knowledgeBasePins).values({ businessId, baseId }).onConflictDoNothing();
  else
    await db
      .delete(s.knowledgeBasePins)
      .where(
        and(eq(s.knowledgeBasePins.businessId, businessId), eq(s.knowledgeBasePins.baseId, baseId)),
      );
}

export const baseSlugExists = (db: DbHandle, slug: string) =>
  c.existsWhere(db, s.knowledgeBases, eq(s.knowledgeBases.slug, slug));

export async function getBaseSummary(db: Database, baseId: string) {
  const [row] = await db.execute<{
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
      (select count(*)::int from knowledge_sources src where src.base_id = b.id) as sources,
      (select count(*)::int from knowledge_folders f where f.base_id = b.id) as folders,
      (select count(*)::int from knowledge_tags t where t.base_id = b.id) as tags,
      last_job.id as last_job_id, last_job.type as last_job_type, last_job.status as last_job_status,
      last_job.created_at as last_job_created_at, last_job.updated_at as last_job_updated_at
    from knowledge_bases b
    left join lateral (
      select j.id, j.type, j.status, j.created_at, coalesce(j.ended_at, j.started_at, j.created_at) as updated_at
      from knowledge_jobs j where j.base_id = b.id order by j.created_at desc, j.id desc limit 1
    ) as last_job on true
    where b.id = ${baseId}
  `);
  if (!row) return null;
  return {
    documents: row.documents,
    faqs: row.faqs,
    wikiPages: row.wiki_pages,
    sources: row.sources,
    folders: row.folders,
    tags: row.tags,
    lastJob:
      row.last_job_id === null ||
      row.last_job_type === null ||
      row.last_job_status === null ||
      row.last_job_created_at === null ||
      row.last_job_updated_at === null
        ? null
        : {
            id: row.last_job_id,
            type: row.last_job_type,
            status: row.last_job_status as KnowledgeJobRow['status'],
            createdAt: toDate(row.last_job_created_at),
            updatedAt: toDate(row.last_job_updated_at),
          },
  };
}

export const listBaseActivity = (db: Database, baseId: string, options: PageOptions = {}) =>
  keysetPage(db, {
    table: s.auditLog,
    cursor: options.cursor,
    limit: pageLimit(options),
    where: [
      sql`(${s.auditLog.target} = ${baseId} or exists (select 1 from knowledge_documents d where d.id = ${s.auditLog.target} and d.base_id = ${baseId}) or exists (select 1 from knowledge_tags t where t.id = ${s.auditLog.target} and t.base_id = ${baseId}))`,
    ],
    load: async ({ where, limit }) => {
      const rows = await db.execute<{
        id: string;
        action: string;
        actor: string;
        status: string;
        target_kind: 'base' | 'document' | 'tag';
        created_at: Date | string;
      }>(sql`
        select ${s.auditLog.id}, ${s.auditLog.action}, ${s.auditLog.actor}, ${s.auditLog.status},
          case when ${s.auditLog.target} = ${baseId} then 'base'
            when exists (select 1 from knowledge_documents d where d.id = ${s.auditLog.target} and d.base_id = ${baseId}) then 'document'
            else 'tag' end as target_kind,
          ${s.auditLog.createdAt}
        from ${s.auditLog} where ${where} order by ${s.auditLog.createdAt} desc, ${s.auditLog.id} desc limit ${limit}
      `);
      return rows.map((r) => ({
        id: r.id,
        action: r.action,
        actor: r.actor,
        status: r.status,
        targetKind: r.target_kind,
        createdAt: toDate(r.created_at),
      }));
    },
  });

export const createFolder = (
  db: Database,
  input: { baseId: string; parentId: string | null; name: string; path: string },
) => c.insertNew(db, s.knowledgeFolders, 'knowledgeFolder', input);

export const listFolders = (db: Database, baseId: string, options: PageOptions = {}) =>
  keysetQueryPage(db, {
    table: s.knowledgeFolders,
    cursor: options.cursor,
    limit: pageLimit(options),
    column: s.knowledgeFolders.id,
    direction: 'asc',
    where: [eq(s.knowledgeFolders.baseId, baseId)],
  });

export const getFolder = (db: DbHandle, id: string) => c.getById(db, s.knowledgeFolders, id);

async function rewriteFolderPath(
  tx: Transaction,
  folder: KnowledgeFolderRow,
  nextParentId: string | null,
  nextName: string,
) {
  let nextPath = `/${nextName}`;
  if (nextParentId) {
    const parent = await getFolder(tx, nextParentId);
    if (!parent) throw new AppError('NOT_FOUND', '父文件夹不存在');
    if (parent.baseId !== folder.baseId)
      throw new AppError('INVALID_INPUT', '父文件夹属于其他知识库');
    if (parent.path === folder.path || parent.path.startsWith(`${folder.path}/`))
      throw new AppError('INVALID_INPUT', '不能移动到自身或子孙文件夹下');
    nextPath = `${parent.path}/${nextName}`;
  }
  const row = await c.updateById(tx, s.knowledgeFolders, folder.id, {
    parentId: nextParentId,
    name: nextName,
    path: nextPath,
  });
  if (!row) throw new Error('knowledge folder update returned no row');
  // JS length 按 UTF-16 计数，emoji 会多算一位；字符偏移交给 PG char_length。
  await tx.execute(sql`
    update ${s.knowledgeFolders} set path = ${nextPath} || substr(path, char_length(${folder.path}::text) + 1)
    where base_id = ${folder.baseId} and path like ${prefixPattern(`${folder.path}/`)}
  `);
  return row;
}

export const updateFolder = (
  db: Database,
  id: string,
  patch: { parentId?: string | null | undefined; name?: string | undefined },
) =>
  db.transaction(async (tx) => {
    const folder = await getFolder(tx, id);
    if (!folder) return null;
    return rewriteFolderPath(
      tx,
      folder,
      patch.parentId === undefined ? folder.parentId : patch.parentId,
      patch.name ?? folder.name,
    );
  });

export const deleteFolder = (db: Database, id: string) => c.deleteById(db, s.knowledgeFolders, id);

export const createModelProfile = (
  db: DbHandle,
  input: Omit<ProfileInsert, 'id' | 'createdAt' | 'updatedAt'>,
) => c.insertNew(db, s.knowledgeModelProfiles, 'knowledgeModelProfile', input);

export function listModelProfiles(db: Database) {
  const {
    id,
    kind,
    name,
    endpointUrl,
    model,
    dimensions,
    embeddingProtocol,
    imageInputEnabled,
    enabled,
    createdAt,
    updatedAt,
    secretsEncrypted,
  } = s.knowledgeModelProfiles;
  return db
    .select({
      id,
      kind,
      name,
      endpointUrl,
      model,
      dimensions,
      embeddingProtocol,
      imageInputEnabled,
      enabled,
      createdAt,
      updatedAt,
      hasSecret: sql<boolean>`${secretsEncrypted} is not null`,
    })
    .from(s.knowledgeModelProfiles)
    .orderBy(asc(kind), asc(name));
}

export const getModelProfileWithSecret = (db: Database, id: string) =>
  c.getById(db, s.knowledgeModelProfiles, id);

export const findModelProfileByName = (
  db: DbHandle,
  kind: KnowledgeModelProfileRow['kind'],
  name: string,
) =>
  c.getOneWhere(
    db,
    s.knowledgeModelProfiles,
    and(eq(s.knowledgeModelProfiles.kind, kind), eq(s.knowledgeModelProfiles.name, name)),
  );

export const deleteModelProfile = (db: Database, id: string) =>
  c.deleteById(db, s.knowledgeModelProfiles, id);

export const updateModelProfile = (
  db: Database,
  id: string,
  patch: Partial<
    Pick<
      ProfileInsert,
      | 'name'
      | 'endpointUrl'
      | 'model'
      | 'dimensions'
      | 'embeddingProtocol'
      | 'imageInputEnabled'
      | 'secretsEncrypted'
      | 'enabled'
    >
  >,
) => c.updateById(db, s.knowledgeModelProfiles, id, c.touchPatch({ ...patch }));
