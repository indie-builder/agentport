import { diffLines, fail } from '@agentport/core';
import { and, desc, eq, inArray, type SQL, sql } from 'drizzle-orm';
import type { Database, DbHandle, Transaction } from '../../client.js';
import { newId } from '../../id.js';
import * as s from '../../schema.js';
import * as c from '../crud.js';
import { containsPattern } from '../like.js';
import {
  cursorValueSql,
  decodeJsonCursor,
  encodeJsonCursor,
  isCanonicalTimestamp,
  keysetQueryPage,
} from '../pagination.js';
import {
  type KnowledgeWikiPageRow,
  type KnowledgeWikiVersionRow,
  lockWikiSourceScope,
  markWikiStaleByDocumentsTx,
  type PageOptions,
  pageLimit,
  readableDocumentSql,
  toDate,
  usableSourceChunks,
} from './bases.js';

type WikiStructurePatch = {
  title?: string;
  slug?: string;
  parentId?: string | null;
  position?: number;
  expectedVersionId?: string | null;
};

export function createWikiPage(
  db: Database,
  input: {
    baseId: string;
    slug: string;
    title: string;
    parentId?: string | null | undefined;
    position?: number | undefined;
  },
) {
  const create = (handle: DbHandle) =>
    c.insertNew(handle, s.knowledgeWikiPages, 'knowledgeWikiPage', {
      baseId: input.baseId,
      slug: input.slug,
      title: input.title,
    });
  if (input.parentId === undefined && input.position === undefined) return create(db);
  return db.transaction(async (tx) =>
    applyWikiStructureTx(
      tx,
      await create(tx),
      c.definedPatch({ parentId: input.parentId, position: input.position }),
    ),
  );
}

export const listWikiSourcesByPageIds = (db: DbHandle, pageIds: string[]) =>
  pageIds.length === 0
    ? Promise.resolve([])
    : c.listWhere(db, s.knowledgeWikiSources, inArray(s.knowledgeWikiSources.pageId, pageIds));

export const getWikiPage = (db: DbHandle, id: string) => c.getById(db, s.knowledgeWikiPages, id);

export const listWikiPages = (db: Database, baseId: string, options: PageOptions = {}) =>
  keysetQueryPage(db, {
    table: s.knowledgeWikiPages,
    cursor: options.cursor,
    limit: pageLimit(options),
    where: [eq(s.knowledgeWikiPages.baseId, baseId)],
  });

async function lockWikiPageForEditTx(
  tx: Transaction,
  pageId: string,
  expectedVersion: string | null | undefined,
) {
  const page = await c.lockById(tx, s.knowledgeWikiPages, pageId);
  if (!page) return null;
  if (expectedVersion !== undefined) {
    // Wiki 版本号在页面行锁内递增，事务 now() 可能倒挂，必须按 version 倒序取最新版。
    const [latest] = await tx
      .select({ id: s.knowledgeWikiVersions.id })
      .from(s.knowledgeWikiVersions)
      .where(eq(s.knowledgeWikiVersions.pageId, pageId))
      .orderBy(desc(s.knowledgeWikiVersions.version))
      .limit(1);
    if ((latest?.id ?? null) !== expectedVersion)
      fail('CONFLICT_STALE', 'Wiki 页面已被修改，请刷新后重试');
  }
  return page;
}

export const saveWikiDraft = (
  db: Database,
  pageId: string,
  input: {
    markdown: string;
    sourceChunkIds: string[];
    model: string;
    generatedBy: KnowledgeWikiVersionRow['generatedBy'];
    expectedVersion?: string | null;
    structure?: Omit<WikiStructurePatch, 'expectedVersionId'>;
    sources?: Array<{
      documentId: string | null;
      versionId: string | null;
      chunkId: string | null;
    }>;
  },
) =>
  db.transaction(async (tx) => {
    const page = await lockWikiPageForEditTx(tx, pageId, input.expectedVersion);
    if (!page) return null;
    if (input.structure !== undefined) await applyWikiStructureTx(tx, page, input.structure);
    return c.insertRow(
      tx,
      s.knowledgeWikiVersions,
      {
        id: newId('knowledgeWikiVersion'),
        pageId,
        version: sql`(select coalesce(max(${s.knowledgeWikiVersions.version}), 0) + 1 from ${s.knowledgeWikiVersions} where ${s.knowledgeWikiVersions.pageId} = ${pageId})`,
        markdown: input.markdown,
        sourceChunkIds: input.sourceChunkIds,
        model: input.model,
        generatedBy: input.generatedBy,
      },
      'knowledge wiki version',
    );
  });

export async function publishWikiVersionTx(tx: Transaction, pageId: string, versionId: string) {
  const preview = await c.getById(tx, s.knowledgeWikiPages, pageId);
  if (!preview) return null;
  const version = await c.getOneWhere(
    tx,
    s.knowledgeWikiVersions,
    and(eq(s.knowledgeWikiVersions.id, versionId), eq(s.knowledgeWikiVersions.pageId, pageId)),
  );
  if (!version) return null;
  if (version.generatedBy === 'sdk' && version.sourceChunkIds.length === 0)
    fail('CONFLICT', '模型生成的 Wiki 没有来源，不能发布');
  await lockWikiSourceScope(tx, preview.baseId, version.sourceChunkIds);
  const page = await c.lockById(tx, s.knowledgeWikiPages, pageId);
  if (!page) return null;
  const checked = await usableSourceChunks(tx, page, version.sourceChunkIds);
  if (checked.unusable > 0) fail('CONFLICT', '草稿引用的来源已删除或禁用，请重新生成后再发布');
  const row = await c.updateById(tx, s.knowledgeWikiPages, pageId, {
    currentVersionId: version.id,
    status: 'published',
    updatedAt: new Date(),
  });
  await c.replaceChildren(
    tx,
    s.knowledgeWikiSources,
    s.knowledgeWikiSources.pageId,
    pageId,
    checked.usable.map((src) => ({ pageId, ...src, stale: false })),
  );
  return row;
}

export const listWikiVersions = (db: Database, pageId: string, options: PageOptions = {}) =>
  keysetQueryPage(db, {
    table: s.knowledgeWikiVersions,
    cursor: options.cursor,
    limit: pageLimit(options),
    column: s.knowledgeWikiVersions.version,
    direction: 'desc',
    where: [eq(s.knowledgeWikiVersions.pageId, pageId)],
  });

export function readableWikiPageSql(alias: string, baseId: string): SQL {
  const p = sql.raw(alias);
  return sql`${p}.base_id = ${baseId} and ${p}.status = 'published' and ${p}.current_version_id is not null
    and not exists (
      select 1 from knowledge_wiki_sources ws where ws.page_id = ${p}.id and (
        ws.chunk_id is null or not exists (
          select 1 from knowledge_chunks kc join knowledge_documents d on d.id = kc.document_id
          where kc.id = ws.chunk_id and kc.base_id = ${p}.base_id and kc.enabled and kc.version_id = d.current_version_id and ${readableDocumentSql('d')}
        )
      )
    )`;
}

export async function getReadableWikiPage(db: Database, baseId: string, pageId: string) {
  return c.firstOrNull(
    await db
      .select({ page: s.knowledgeWikiPages, version: s.knowledgeWikiVersions })
      .from(s.knowledgeWikiPages)
      .innerJoin(
        s.knowledgeWikiVersions,
        and(
          eq(s.knowledgeWikiVersions.id, s.knowledgeWikiPages.currentVersionId),
          eq(s.knowledgeWikiVersions.pageId, s.knowledgeWikiPages.id),
        ),
      )
      .where(
        and(
          eq(s.knowledgeWikiPages.id, pageId),
          readableWikiPageSql('knowledge_wiki_pages', baseId),
        ),
      )
      .limit(1),
  );
}

async function applyWikiStructureTx(
  tx: Transaction,
  page: KnowledgeWikiPageRow,
  patch: Omit<WikiStructurePatch, 'expectedVersionId'>,
) {
  if (patch.parentId !== undefined && patch.parentId !== null) {
    const baseId = await c.pickVal(
      tx,
      s.knowledgeWikiPages,
      s.knowledgeWikiPages.baseId,
      eq(s.knowledgeWikiPages.id, patch.parentId),
    );
    if (!baseId) fail('NOT_FOUND', '父 Wiki 页面不存在');
    if (baseId !== page.baseId) fail('INVALID_INPUT', '父 Wiki 页面属于其他知识库');
    const cycle = await tx.execute<{ id: string }>(sql`
      with recursive ancestors as (
        select id, parent_id from knowledge_wiki_pages where id = ${patch.parentId}
        union all
        select p.id, p.parent_id from knowledge_wiki_pages p join ancestors a on p.id = a.parent_id
      )
      select id from ancestors where id = ${page.id} limit 1
    `);
    if (cycle.length > 0) fail('INVALID_INPUT', '不能把 Wiki 页面移动到自身或子孙页面下');
  }
  const updated = await c.updateById(tx, s.knowledgeWikiPages, page.id, {
    ...c.definedPatch(patch),
    updatedAt: new Date(),
  });
  if (!updated) throw new Error('knowledge wiki page update returned no row');
  return updated;
}

export const updateWikiPageStructure = (db: Database, pageId: string, patch: WikiStructurePatch) =>
  db.transaction(async (tx) => {
    const page = await lockWikiPageForEditTx(tx, pageId, patch.expectedVersionId);
    if (!page) return null;
    const { expectedVersionId: _expected, ...fields } = patch;
    return applyWikiStructureTx(tx, page, fields);
  });

export async function getWikiVersionDiff(
  db: Database,
  pageId: string,
  fromVersionId: string,
  toVersionId: string,
) {
  const versions = await c.listWhere(
    db,
    s.knowledgeWikiVersions,
    and(
      eq(s.knowledgeWikiVersions.pageId, pageId),
      inArray(s.knowledgeWikiVersions.id, [fromVersionId, toVersionId]),
    ),
  );
  const from = versions.find((v) => v.id === fromVersionId);
  const to = versions.find((v) => v.id === toVersionId);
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

export const markWikiStaleByDocument = (db: Database, documentId: string) =>
  db.transaction((tx) => markWikiStaleByDocumentsTx(tx, [documentId]));

const toPageNumber = (value: string | null) => {
  if (value === null || !/^-?[0-9]+$/u.test(value)) return null;
  const page = Number(value);
  return Number.isSafeInteger(page) ? page : null;
};

const isNonEmptySafeString = (v: unknown): v is string =>
  typeof v === 'string' && v !== '' && !v.includes('\u0000');

function decodeImageCursor(raw: string) {
  const parsed = decodeJsonCursor(raw);
  if (parsed === null) return null;
  const { u, d, n } = parsed;
  return typeof u === 'string' &&
    isCanonicalTimestamp(u) &&
    isNonEmptySafeString(d) &&
    isNonEmptySafeString(n)
    ? { u, d, n }
    : null;
}

const imageChunkSubquery = (role: 'caption' | 'ocr') => sql`(
  select string_agg(kc.content, E'\\n' order by kc.ordinal) from knowledge_chunks kc
  where kc.version_id = v.id and kc.kind = 'image' and kc.enabled and kc.metadata->'image'->>'name' = img->>'name' and kc.metadata->>'imageRole' = ${role}
)`;

type ImageAssetQueryRow = {
  document_id: string;
  document_title: string;
  version_id: string;
  name: string;
  mime_type: string;
  page: string | null;
  caption: string | null;
  ocr_text: string | null;
  updated_at: Date | string;
  updated_at_cursor: string;
};

export async function listImageAssets(
  db: Database,
  baseId: string,
  filter: PageOptions & { q?: string } = {},
) {
  const limit = pageLimit(filter);
  const cursor = filter.cursor == null ? null : decodeImageCursor(filter.cursor);
  if (filter.cursor != null && cursor === null) return null;
  const qFilter = filter.q
    ? sql`and (x.name ilike ${containsPattern(filter.q)} or x.caption ilike ${containsPattern(filter.q)} or x.ocr_text ilike ${containsPattern(filter.q)})`
    : sql``;
  const images = sql`(
    select d.id as document_id, d.title as document_title, v.id as version_id,
      img->>'name' as name, img->>'mimeType' as mime_type, img->>'page' as page,
      ${imageChunkSubquery('caption')} as caption, ${imageChunkSubquery('ocr')} as ocr_text,
      d.updated_at as updated_at, ${cursorValueSql(sql`d.updated_at`)} as updated_at_cursor
    from knowledge_documents d
    join knowledge_document_versions v on v.id = d.current_version_id and v.document_id = d.id
    cross join lateral jsonb_array_elements(v.images) as img
    where d.base_id = ${baseId} and d.content_kind = 'document' and ${readableDocumentSql('d')}
  ) x`;
  let bound = sql`true`;
  if (cursor !== null) {
    const [anchor] = (await db.execute(
      sql`select x.updated_at_cursor from ${images} where x.document_id = ${cursor.d} and x.name = ${cursor.n} ${qFilter} limit 1`,
    )) as Pick<ImageAssetQueryRow, 'updated_at_cursor'>[];
    if (!anchor) return null;
    bound = sql`(x.updated_at, x.document_id, x.name) < (${anchor.updated_at_cursor}::timestamptz, ${cursor.d}, ${cursor.n})`;
  }
  const rows = (await db.execute(
    sql`select * from ${images} where ${bound} ${qFilter} order by x.updated_at desc, x.document_id desc, x.name desc limit ${limit + 1}`,
  )) as ImageAssetQueryRow[];
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    items: page.map((r) => ({
      documentId: r.document_id,
      documentTitle: r.document_title,
      versionId: r.version_id,
      name: r.name,
      mimeType: r.mime_type,
      page: toPageNumber(r.page),
      caption: r.caption,
      ocrText: r.ocr_text,
      createdAt: toDate(r.updated_at),
    })),
    nextCursor:
      rows.length > limit && last
        ? encodeJsonCursor({ u: last.updated_at_cursor, d: last.document_id, n: last.name })
        : null,
  };
}
