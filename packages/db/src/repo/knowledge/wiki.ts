import { diffLines, fail } from '@agentport/core';
import { and, desc, eq, inArray, type SQL, sql } from 'drizzle-orm';
import type { Database, DbHandle, Transaction } from '../../client.js';
import { newId } from '../../id.js';
import { knowledgeWikiPages, knowledgeWikiSources, knowledgeWikiVersions } from '../../schema.js';
import {
  firstOrNull,
  firstOrThrow,
  getById,
  getOneWhere,
  insertOne,
  replaceChildren,
} from '../crud.js';
import { keysetQueryPage } from '../pagination.js';
import { definedPatch } from '../query-helpers.js';
import {
  type KnowledgeWikiPageRow,
  type KnowledgeWikiVersionRow,
  lockById,
  lockWikiSourceScope,
  markWikiStaleByDocumentsTx,
  type Page,
  type PageOptions,
  pageLimit,
  readableDocumentSql,
  usableSourceChunks,
} from './shared.js';

export async function createWikiPage(
  db: Database,
  input: {
    baseId: string;
    slug: string;
    title: string;
    parentId?: string | null | undefined;
    position?: number | undefined;
  },
): Promise<KnowledgeWikiPageRow> {
  const create = async (handle: DbHandle): Promise<KnowledgeWikiPageRow> =>
    insertOne(
      await handle
        .insert(knowledgeWikiPages)
        .values({
          id: newId('knowledgeWikiPage'),
          baseId: input.baseId,
          slug: input.slug,
          title: input.title,
        })
        .returning(),
      'knowledge wiki page',
    );
  if (input.parentId === undefined && input.position === undefined) return create(db);
  return db.transaction(async (tx) => {
    const row = await create(tx);
    return applyWikiStructureTx(
      tx,
      row,
      definedPatch({ parentId: input.parentId, position: input.position }),
    );
  });
}

export async function listWikiSourcesByPageIds(
  db: DbHandle,
  pageIds: string[],
): Promise<Array<typeof knowledgeWikiSources.$inferSelect>> {
  if (pageIds.length === 0) return [];
  return db
    .select()
    .from(knowledgeWikiSources)
    .where(inArray(knowledgeWikiSources.pageId, pageIds));
}

export function getWikiPage(db: DbHandle, id: string): Promise<KnowledgeWikiPageRow | null> {
  return getById(db, knowledgeWikiPages, id);
}

export function listWikiPages(
  db: Database,
  baseId: string,
  options: PageOptions = {},
): Promise<Page<KnowledgeWikiPageRow> | null> {
  return keysetQueryPage(db, {
    table: knowledgeWikiPages,
    cursor: options.cursor,
    limit: pageLimit(options),
    where: [eq(knowledgeWikiPages.baseId, baseId)],
  });
}

export interface SaveWikiVersionInput {
  markdown: string;
  sourceChunkIds: string[];
  model: string;
  generatedBy: KnowledgeWikiVersionRow['generatedBy'];
  expectedVersion?: string | null;
  structure?: {
    title?: string;
    slug?: string;
    parentId?: string | null;
    position?: number;
  };
  sources?: Array<{ documentId: string | null; versionId: string | null; chunkId: string | null }>;
}

async function lockWikiPageForEditTx(
  tx: Transaction,
  pageId: string,
  expectedVersion: string | null | undefined,
): Promise<KnowledgeWikiPageRow | null> {
  const page = await lockById(tx, knowledgeWikiPages, pageId);
  if (!page) return null;
  if (expectedVersion !== undefined) {
    // Wiki 版本号在页面行锁内递增，事务 now() 可能倒挂，必须按 version 倒序取最新版。
    const [latest] = await tx
      .select({ id: knowledgeWikiVersions.id })
      .from(knowledgeWikiVersions)
      .where(eq(knowledgeWikiVersions.pageId, pageId))
      .orderBy(desc(knowledgeWikiVersions.version))
      .limit(1);
    if ((latest?.id ?? null) !== expectedVersion) {
      fail('CONFLICT_STALE', 'Wiki 页面已被修改，请刷新后重试');
    }
  }
  return page;
}

export async function saveWikiDraft(
  db: Database,
  pageId: string,
  input: SaveWikiVersionInput,
): Promise<KnowledgeWikiVersionRow | null> {
  return db.transaction(async (tx) => {
    const page = await lockWikiPageForEditTx(tx, pageId, input.expectedVersion);
    if (!page) return null;
    if (input.structure !== undefined) await applyWikiStructureTx(tx, page, input.structure);
    return insertOne(
      await tx
        .insert(knowledgeWikiVersions)
        .values({
          id: newId('knowledgeWikiVersion'),
          pageId,
          version: sql`(select coalesce(max(${knowledgeWikiVersions.version}), 0) + 1 from ${knowledgeWikiVersions} where ${knowledgeWikiVersions.pageId} = ${pageId})`,
          markdown: input.markdown,
          sourceChunkIds: input.sourceChunkIds,
          model: input.model,
          generatedBy: input.generatedBy,
        })
        .returning(),
      'knowledge wiki version',
    );
  });
}

export async function publishWikiVersionTx(
  tx: Transaction,
  pageId: string,
  versionId: string,
): Promise<KnowledgeWikiPageRow | null> {
  const preview = await getById(tx, knowledgeWikiPages, pageId);
  if (!preview) return null;
  const version = await getOneWhere(
    tx,
    knowledgeWikiVersions,
    and(eq(knowledgeWikiVersions.id, versionId), eq(knowledgeWikiVersions.pageId, pageId)),
  );
  if (!version) return null;
  if (version.generatedBy === 'sdk' && version.sourceChunkIds.length === 0) {
    fail('CONFLICT', '模型生成的 Wiki 没有来源，不能发布');
  }
  await lockWikiSourceScope(tx, preview.baseId, version.sourceChunkIds);
  const page = await lockById(tx, knowledgeWikiPages, pageId);
  if (!page) return null;

  const checked = await usableSourceChunks(tx, page, version.sourceChunkIds);
  if (checked.unusable > 0) {
    fail('CONFLICT', '草稿引用的来源已删除或禁用，请重新生成后再发布');
  }
  const row = firstOrNull(
    await tx
      .update(knowledgeWikiPages)
      .set({ currentVersionId: version.id, status: 'published', updatedAt: new Date() })
      .where(eq(knowledgeWikiPages.id, pageId))
      .returning(),
  );
  await replaceChildren(
    tx,
    knowledgeWikiSources,
    knowledgeWikiSources.pageId,
    pageId,
    checked.usable.map((source) => ({ pageId, ...source, stale: false })),
  );
  return row;
}

export function publishWikiVersion(
  db: Database,
  pageId: string,
  versionId: string,
): Promise<KnowledgeWikiPageRow | null> {
  return db.transaction((tx) => publishWikiVersionTx(tx, pageId, versionId));
}

export function listWikiVersions(
  db: Database,
  pageId: string,
  options: PageOptions = {},
): Promise<Page<KnowledgeWikiVersionRow> | null> {
  return keysetQueryPage(db, {
    table: knowledgeWikiVersions,
    cursor: options.cursor,
    limit: pageLimit(options),
    column: knowledgeWikiVersions.version,
    direction: 'desc',
    where: [eq(knowledgeWikiVersions.pageId, pageId)],
  });
}

export function readableWikiPageSql(alias: string, baseId: string): SQL {
  const p = sql.raw(alias);
  return sql`${p}.base_id = ${baseId}
    and ${p}.status = 'published'
    and ${p}.current_version_id is not null
    and not exists (
      select 1 from knowledge_wiki_sources ws
      where ws.page_id = ${p}.id
        and (
          ws.chunk_id is null
          or not exists (
            select 1 from knowledge_chunks c
            join knowledge_documents d on d.id = c.document_id
            where c.id = ws.chunk_id
              and c.base_id = ${p}.base_id
              and c.enabled
              and c.version_id = d.current_version_id
              and ${readableDocumentSql('d')}
          )
        )
    )`;
}

export interface ReadableWikiPage {
  page: KnowledgeWikiPageRow;
  version: KnowledgeWikiVersionRow;
}

export async function getReadableWikiPage(
  db: Database,
  baseId: string,
  pageId: string,
): Promise<ReadableWikiPage | null> {
  return firstOrNull(
    await db
      .select({ page: knowledgeWikiPages, version: knowledgeWikiVersions })
      .from(knowledgeWikiPages)
      .innerJoin(
        knowledgeWikiVersions,
        and(
          eq(knowledgeWikiVersions.id, knowledgeWikiPages.currentVersionId),
          eq(knowledgeWikiVersions.pageId, knowledgeWikiPages.id),
        ),
      )
      .where(
        and(eq(knowledgeWikiPages.id, pageId), readableWikiPageSql('knowledge_wiki_pages', baseId)),
      )
      .limit(1),
  );
}

export interface WikiPageStructurePatch {
  title?: string;
  slug?: string;
  parentId?: string | null;
  position?: number;
  expectedVersionId?: string | null;
}

async function applyWikiStructureTx(
  tx: Transaction,
  page: KnowledgeWikiPageRow,
  patch: Omit<WikiPageStructurePatch, 'expectedVersionId'>,
): Promise<KnowledgeWikiPageRow> {
  if (patch.parentId !== undefined && patch.parentId !== null) {
    const parent = firstOrNull(
      await tx
        .select({ baseId: knowledgeWikiPages.baseId })
        .from(knowledgeWikiPages)
        .where(eq(knowledgeWikiPages.id, patch.parentId))
        .limit(1),
    );
    if (!parent) fail('NOT_FOUND', '父 Wiki 页面不存在');
    if (parent.baseId !== page.baseId) fail('INVALID_INPUT', '父 Wiki 页面属于其他知识库');
    const cycle = await tx.execute<{ id: string }>(sql`
      with recursive ancestors as (
        select id, parent_id from knowledge_wiki_pages where id = ${patch.parentId}
        union all
        select p.id, p.parent_id
        from knowledge_wiki_pages p
        join ancestors a on p.id = a.parent_id
      )
      select id from ancestors where id = ${page.id} limit 1
    `);
    if (cycle.length > 0) fail('INVALID_INPUT', '不能把 Wiki 页面移动到自身或子孙页面下');
  }
  return firstOrThrow(
    await tx
      .update(knowledgeWikiPages)
      .set({ ...definedPatch(patch), updatedAt: new Date() })
      .where(eq(knowledgeWikiPages.id, page.id))
      .returning(),
    'knowledge wiki page update',
  );
}

export async function updateWikiPageStructure(
  db: Database,
  pageId: string,
  patch: WikiPageStructurePatch,
): Promise<KnowledgeWikiPageRow | null> {
  return db.transaction(async (tx) => {
    const page = await lockWikiPageForEditTx(tx, pageId, patch.expectedVersionId);
    if (!page) return null;
    const { expectedVersionId: _expected, ...fields } = patch;
    return applyWikiStructureTx(tx, page, fields);
  });
}

export async function getWikiVersionDiff(
  db: Database,
  pageId: string,
  fromVersionId: string,
  toVersionId: string,
): Promise<{
  fromVersionId: string;
  toVersionId: string;
  addedLines: string[];
  removedLines: string[];
  addedSourceChunkIds: string[];
  removedSourceChunkIds: string[];
} | null> {
  const versions = await db
    .select()
    .from(knowledgeWikiVersions)
    .where(
      and(
        eq(knowledgeWikiVersions.pageId, pageId),
        inArray(knowledgeWikiVersions.id, [fromVersionId, toVersionId]),
      ),
    );
  const from = versions.find((version) => version.id === fromVersionId);
  const to = versions.find((version) => version.id === toVersionId);
  if (!from || !to) return null;
  const { added: addedLines, removed: removedLines } = diffLines(from.markdown, to.markdown);
  const fromSources = new Set(from.sourceChunkIds);
  const toSources = new Set(to.sourceChunkIds);
  return {
    fromVersionId,
    toVersionId,
    addedLines,
    removedLines,
    addedSourceChunkIds: to.sourceChunkIds.filter((id) => !fromSources.has(id)),
    removedSourceChunkIds: from.sourceChunkIds.filter((id) => !toSources.has(id)),
  };
}

export function markWikiStaleByDocument(db: Database, documentId: string): Promise<number> {
  return db.transaction((tx) => markWikiStaleByDocumentsTx(tx, [documentId]));
}
