import {
  composeChunkIndexText,
  DOCUMENT_VERSION_STALE_MESSAGE,
  fail,
  KNOWLEDGE_DOCUMENT_NOT_FOUND_MESSAGE,
  segmentForSearch,
} from '@agentport/core';
import { isRecord } from '@agentport/core/record';
import { KNOWLEDGE_EMBEDDING_DIMENSIONS } from '@agentport/shared';
import { and, asc, eq, getTableColumns, inArray, type SQL, sql } from 'drizzle-orm';

import type { Database, DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import * as C from './crud.js';
import * as KB from './knowledge-bases.js';
import {
  type AuditEntry,
  type ChunkRow,
  chunks,
  conflict,
  createVersion,
  type CreateVersionInput,
  type DocRow,
  docs,
  omit,
  requireDoc,
  stale,
  syncCurrentVersionChunksTx,
  versions,
} from './knowledge-versions.js';
import { containsPattern } from './like.js';

const { knowledgeChunks: kc, knowledgeDocuments: kd, knowledgeDocumentVersions: kdv, knowledgeJobs: kj } = S;

export type NewChunk = Omit<
  typeof kc.$inferInsert,
  'id' | 'baseId' | 'documentId' | 'versionId' | 'folderId' | 'createdAt' | 'updatedAt'
>;
type InsertChunksInput = {
  baseId: string;
  documentId: string;
  versionId: string;
  folderId: string | null;
  chunks: NewChunk[];
};

export async function insertChunks(db: DbHandle, { chunks: list, ...scope }: InsertChunksInput): Promise<void> {
  if (!list.length) return;
  const rows = list.map((c) => ({ id: newId('knowledgeChunk'), ...scope, ...c }));
  await C.insertBatched(db, kc, rows);
}

export const insertDocChunks = (
  tx: Transaction,
  doc: Pick<DocRow, 'baseId' | 'folderId'>,
  docId: string,
  versionId: string,
  list: NewChunk[],
) => insertChunks(tx, { baseId: doc.baseId, documentId: docId, versionId, folderId: doc.folderId, chunks: list });

export const replaceChunks = (db: Database, i: InsertChunksInput & { jobId: string; isAborted: () => boolean }) =>
  db.transaction(async (tx) => {
    const { baseId, documentId: docId, versionId: verId, jobId, isAborted } = i;
    const doc = await docs.lock(tx, docId, eq(kd.baseId, baseId));
    const ver = await versions.lock(tx, verId, eq(kdv.documentId, docId));
    const bound = ver?.metadata.faqImport === undefined ? ver?.metadata.indexingJobId : ver.metadata.faqImportJobId;
    const badDraft = !doc || doc.currentVersionId === verId || ver?.metadata.publication !== 'draft' || bound !== jobId;
    conflict(badDraft, '只能替换本任务绑定的未发布草稿分块');
    const jobWhere = [
      eq(kj.id, jobId),
      eq(kj.type, 'ingest'),
      eq(kj.baseId, baseId),
      eq(kj.documentId, docId),
      eq(kj.status, 'running'),
    ];
    const job = await C.forShare(tx, kj, ...jobWhere);
    const p = job?.payload;
    const badJob = p?.type !== 'ingest' || p.publish !== 'draft' || p.documentId !== docId || p.versionId !== verId;
    conflict(badJob || isAborted(), '草稿索引任务已失效或取消');
    await tx.delete(kc).where(eq(kc.versionId, verId));
    await insertChunks(tx, { ...i, chunks: i.chunks.map((c) => ({ ...c, isCurrentVersion: false })) });
    conflict(isAborted(), '草稿索引任务已取消');
  });

const READ_VERSION_TEXT_BATCH = 32;

export async function readVersionText(db: Database, verId: string, maxChars: number) {
  if (maxChars <= 0) return '';
  const parts: string[] = [];
  let total = 0;
  let lastOrdinal: number | null = null;
  let lastId: string | null = null;
  while (total < maxChars) {
    const cursorCond: SQL | undefined =
      lastOrdinal === null || lastId === null
        ? undefined
        : sql`(${kc.ordinal}, ${kc.id}) > (${lastOrdinal}, ${lastId})`;
    const rows = await db
      .select({ id: kc.id, ordinal: kc.ordinal, content: kc.content })
      .from(kc)
      .where(and(eq(kc.versionId, verId), eq(kc.enabled, true), cursorCond))
      .orderBy(asc(kc.ordinal), asc(kc.id))
      .limit(READ_VERSION_TEXT_BATCH);
    if (!rows.length) break;
    for (const row of rows) {
      const trimmed = row.content.trim();
      if (trimmed) {
        total += (parts.length ? 2 : 0) + trimmed.length;
        parts.push(trimmed);
        if (total >= maxChars) break;
      }
      lastOrdinal = row.ordinal;
      lastId = row.id;
    }
    if (rows.length < READ_VERSION_TEXT_BATCH) break;
  }
  return parts.join('\n\n').slice(0, maxChars);
}

export const listChunks = (db: DbHandle, verId: string, o?: KB.PageOptions) =>
  chunks.page(db, { where: [eq(kc.versionId, verId)], column: kc.ordinal, direction: 'asc', ...KB.pageOpts(o) });

export async function getParentContentsByOrdinal(
  db: DbHandle,
  versionId: string,
  parentOrdinals: readonly number[],
): Promise<Map<number, string>> {
  const unique = [...new Set(parentOrdinals.filter((n) => Number.isInteger(n) && n >= 0))];
  const out = new Map<number, string>();
  if (!unique.length) return out;
  const rows = await db
    .select({ ordinal: kc.ordinal, content: kc.content })
    .from(kc)
    .where(and(eq(kc.versionId, versionId), inArray(kc.ordinal, unique)));
  for (const r of rows) out.set(r.ordinal, r.content);
  return out;
}

const CHUNK_OMIT = ['baseId', 'folderId', 'searchVector', 'isCurrentVersion', 'createdAt', 'updatedAt'] as const;
const CHUNK_SUMMARY_COLS = omit(getTableColumns(kc), [...CHUNK_OMIT, 'searchText', 'embedding'] as const);
const chunkAsc = C.orderPair(kc.ordinal, kc.id, 'asc');

type ChunkSummaryOmit = (typeof CHUNK_OMIT)[number] | 'searchText' | 'embedding';
type ChunkSummaryRow = Omit<ChunkRow, ChunkSummaryOmit> & { parentContent?: string | null };

export async function listChunkSummaries(
  db: DbHandle,
  verId: string,
  o?: KB.PageOptions & { includeParentContent?: boolean },
): Promise<C.CursorPage<ChunkSummaryRow> | null> {
  const page = await C.keysetPage(db, {
    table: kc,
    ...KB.pageOpts(o),
    column: kc.ordinal,
    direction: 'asc',
    where: [eq(kc.versionId, verId)],
    load: ({ where, limit }) =>
      db
        .select(CHUNK_SUMMARY_COLS)
        .from(kc)
        .where(where)
        .orderBy(...chunkAsc)
        .limit(limit),
  });
  if (!page || !o?.includeParentContent) return page;
  const parentOrdinals = page.items.map((c) => c.parentOrdinal).filter((n): n is number => typeof n === 'number');
  const parentMap = await getParentContentsByOrdinal(db, verId, parentOrdinals);
  return {
    ...page,
    items: page.items.map((c) => ({
      ...c,
      parentContent: c.parentOrdinal === null ? null : (parentMap.get(c.parentOrdinal) ?? null),
    })),
  };
}

type ImageSort = 'newest' | 'document';
type ImageCursor = { s: 'newest'; u: string; d: string; n: string } | { s: 'document'; d: string; n: string };

const okCursorStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && !v.includes('\u0000');
function decodeImageCursor(raw: string, sort: ImageSort): ImageCursor | null {
  const p = C.decodeJsonCursor(raw);
  if (!p || !okCursorStr(p.d) || !okCursorStr(p.n)) return null;
  if (sort === 'newest') {
    return p.s === 'newest' && typeof p.u === 'string' && C.isCanonicalTimestamp(p.u)
      ? { s: 'newest', u: p.u, d: p.d, n: p.n }
      : null;
  }
  return p.s === 'document' ? { s: 'document', d: p.d, n: p.n } : null;
}

type ImgRow = Record<'documentId' | 'documentTitle' | 'versionId' | 'name' | 'mimeType' | 'updated_at_cursor', string> &
  Record<'page' | 'caption' | 'ocrText', string | null> & { is_anchor: boolean; updated_at: Date | string };

export async function listImageAssets(
  db: DbHandle,
  baseId: string,
  f: KB.PageOptions & { q?: string; documentId?: string; sort?: ImageSort } = {},
) {
  const sort: ImageSort = f.sort ?? 'newest';
  const limit = KB.pageLimit(f);
  const cursor = f.cursor == null ? null : decodeImageCursor(f.cursor, sort);
  if (f.cursor != null && !cursor) return null;
  const docFilter = f.documentId ? sql`and d.id = ${f.documentId}` : sql``;
  const qWhere = f.q
    ? sql`where (img->>'name' ilike ${containsPattern(f.q)} or ct.caption ilike ${containsPattern(f.q)} or ct.ocr_text ilike ${containsPattern(f.q)})`
    : sql``;
  const baseCtes = sql`
    with docs as (
      select d.id as "documentId", d.title as "documentTitle", v.id as "versionId", v.images, d.updated_at, ${C.cursorValueSql(sql`d.updated_at`)} as updated_at_cursor
      from knowledge_documents d join knowledge_document_versions v on v.id = d.current_version_id and v.document_id = d.id
      where d.base_id = ${baseId} and d.content_kind = 'document' ${docFilter} and ${KB.readableDocumentSql('d')} and v.images <> '[]'::jsonb
    ), chunk_text as (
      select c.version_id, c.metadata->'image'->>'name' as name,
        string_agg(c.content, E'\\n' order by c.ordinal) filter (where c.metadata->>'imageRole' = 'caption') as caption,
        string_agg(c.content, E'\\n' order by c.ordinal) filter (where c.metadata->>'imageRole' = 'ocr') as ocr_text
      from knowledge_chunks c where c.version_id in (select "versionId" from docs) and c.kind = 'image' and c.enabled and c.metadata->>'imageRole' in ('caption', 'ocr')
      group by c.version_id, c.metadata->'image'->>'name'
    ), imgs as (
      select d."documentId", d."documentTitle", d."versionId", img->>'name' as name, img->>'mimeType' as "mimeType",
        img->>'page' as page, ct.caption, ct.ocr_text as "ocrText", d.updated_at, d.updated_at_cursor
      from docs d cross join lateral jsonb_array_elements(d.images) as img
      left join chunk_text ct on ct.version_id = d."versionId" and ct.name = img->>'name' ${qWhere}
    )`;
  const query =
    sort === 'document'
      ? cursor
        ? sql`${baseCtes}, anc as (select "documentTitle" from imgs where "documentId" = ${cursor.d} and name = ${cursor.n} limit 1)
            (select false as is_anchor, x.* from imgs x join anc on (x."documentTitle", x."documentId", x.name) > (anc."documentTitle", ${cursor.d}, ${cursor.n})
             order by x."documentTitle" asc, x."documentId" asc, x.name asc limit ${limit + 1})
            union all select true, null, "documentTitle", null, null, null, null, null, null, null, null from anc
            order by is_anchor desc, "documentTitle" asc, "documentId" asc, name asc`
        : sql`${baseCtes} select false as is_anchor, x.* from imgs x order by x."documentTitle" asc, x."documentId" asc, x.name asc limit ${limit + 1}`
      : cursor
        ? sql`${baseCtes}, anc as (select updated_at_cursor from imgs where "documentId" = ${cursor.d} and name = ${cursor.n} limit 1)
            (select false as is_anchor, x.* from imgs x join anc on (x.updated_at, x."documentId", x.name) < (anc.updated_at_cursor::timestamptz, ${cursor.d}, ${cursor.n})
             order by x.updated_at desc, x."documentId" desc, x.name desc limit ${limit + 1})
            union all select true, null, null, null, null, null, null, null, null, null, updated_at_cursor from anc
            order by is_anchor desc, updated_at desc, "documentId" desc, name desc`
        : sql`${baseCtes} select false as is_anchor, x.* from imgs x order by x.updated_at desc, x."documentId" desc, x.name desc limit ${limit + 1}`;
  const rawRows = (await db.execute(query)) as ImgRow[];
  if (cursor && rawRows[0]?.is_anchor !== true) return null;
  const rows = (cursor ? rawRows.slice(1) : rawRows).filter((r) => !r.is_anchor && r.documentId !== null);
  const page = rows.slice(0, limit);
  const last = rows.length > limit ? page.at(-1) : undefined;
  return {
    items: page.map(({ is_anchor: _, updated_at, updated_at_cursor: __, page: pg, ...r }) => {
      const n = pg !== null && /^-?[0-9]+$/u.test(pg) ? Number(pg) : Number.NaN;
      return { ...r, page: Number.isSafeInteger(n) ? n : null, createdAt: KB.toDate(updated_at) };
    }),
    nextCursor: last
      ? C.encodeJsonCursor(
          sort === 'document'
            ? { s: 'document', d: last.documentId, n: last.name }
            : { s: 'newest', u: last.updated_at_cursor, d: last.documentId, n: last.name },
        )
      : null,
  };
}

export async function countEditedChunks(db: DbHandle, verId: string) {
  const edited = await chunks.countByParent(db, verId, eq(kc.editedByUser, true));
  if (edited > 0) return edited;
  const meta = await C.val(db, kdv, kdv.metadata, eq(kdv.id, verId));
  return isRecord(meta?.manualChanges) && Object.keys(meta.manualChanges).length > 0 ? 1 : 0;
}

export const getChunk = chunks.get;

export async function patchChunkEmbeddings(
  db: DbHandle,
  updates: ReadonlyArray<{ id: string; embedding: number[] | null }>,
): Promise<void> {
  for (let off = 0; off < updates.length; off += 200) {
    const rows = updates
      .slice(off, off + 200)
      .map((u) => sql`(${u.id}, ${u.embedding ? `[${u.embedding.join(',')}]` : null})`);
    const vals = sql.join(rows, sql`, `);
    const dims = sql.raw(String(KNOWLEDGE_EMBEDDING_DIMENSIONS));
    await db.execute(
      sql`update knowledge_chunks as c set embedding = v.embedding::halfvec(${dims}), updated_at = now() from (values ${vals}) as v(id, embedding) where c.id = v.id`,
    );
  }
}

type AddChunk = Omit<
  NewChunk,
  'ordinal' | 'parentOrdinal' | 'indexRole' | 'locator' | 'pageFrom' | 'pageTo' | 'editedByUser'
>;
type ChunkPatch = C.PatchOf<Pick<ChunkRow, 'content' | 'heading' | 'searchText' | 'embedding' | 'enabled'>>;
type ChunkMutation =
  | { type: 'add'; chunk: AddChunk }
  | { type: 'update'; chunkId: string; patch: ChunkPatch }
  | { type: 'delete'; chunkId: string };

const MANUAL_CHUNK = { pageFrom: null, pageTo: null, locator: null, editedByUser: true } as const;
const ADD_CHUNK_DEF = { ...MANUAL_CHUNK, indexRole: 'leaf' as const, parentOrdinal: null };

type ChunkOrderSeed = { id: string; ordinal: number; parentOrdinal: number | null };
type ChunkCloneMapping = { old_id: string; new_id: string; new_ordinal: number; new_parent_ordinal: number | null };

async function cloneChunksInSql(
  tx: Transaction,
  scope: { baseId: string; documentId: string; versionId: string; folderId: string | null },
  sourceVersionId: string,
  mappings: ChunkCloneMapping[],
) {
  if (!mappings.length) return;
  for (let off = 0; off < mappings.length; off += 500) {
    const batch = mappings.slice(off, off + 500);
    await tx.execute(sql`
      insert into knowledge_chunks (
        id, base_id, document_id, version_id, folder_id,
        ordinal, parent_ordinal, index_role, kind, heading,
        content, search_text, embedding, enabled, edited_by_user,
        page_from, page_to, locator, token_count, metadata, generated_questions
      )
      select
        m.new_id, ${scope.baseId}, ${scope.documentId}, ${scope.versionId}, ${scope.folderId},
        m.new_ordinal, m.new_parent_ordinal, c.index_role, c.kind, c.heading,
        c.content, c.search_text, c.embedding, c.enabled, c.edited_by_user,
        c.page_from, c.page_to, c.locator, c.token_count, c.metadata, c.generated_questions
      from knowledge_chunks c
      join jsonb_to_recordset(${JSON.stringify(batch)}::text::jsonb)
        as m(old_id text, new_id text, new_ordinal int, new_parent_ordinal int)
        on c.id = m.old_id
      where c.version_id = ${sourceVersionId}
    `);
  }
}

export const editDocumentChunks = (
  db: Database,
  i: {
    documentId: string;
    expectedVersionId: string;
    mutation: ChunkMutation;
    preparedVersion: Omit<CreateVersionInput, 'documentId' | 'origin' | 'parentVersionId'> & { id: string };
    audit?: AuditEntry;
  },
) =>
  db.transaction(async (tx) => {
    const { documentId: id, expectedVersionId: expId, mutation, preparedVersion: pv, audit } = i;
    const doc = (await docs.lock(tx, id)) ?? fail('NOT_FOUND', KNOWLEDGE_DOCUMENT_NOT_FOUND_MESSAGE);
    stale(!doc.currentVersionId || doc.currentVersionId !== expId, DOCUMENT_VERSION_STALE_MESSAGE);
    const parentMeta = await C.val(tx, kdv, kdv.metadata, eq(kdv.id, expId));
    const existing: ChunkOrderSeed[] = await tx
      .select({ id: kc.id, ordinal: kc.ordinal, parentOrdinal: kc.parentOrdinal })
      .from(kc)
      .where(eq(kc.versionId, expId))
      .orderBy(asc(kc.ordinal), asc(kc.id));
    const targetSeed =
      mutation.type === 'add'
        ? null
        : (existing.find((c) => c.id === mutation.chunkId) ?? fail('NOT_FOUND', '分块不存在或不属于当前版本'));
    const kept = mutation.type === 'delete' ? existing.filter((c) => c !== targetSeed) : existing;
    const ordMap = new Map(kept.map((c, idx) => [c.ordinal, idx]));
    const cloneMappings: ChunkCloneMapping[] = [];
    let targetNewOrdinal: number | null = null;
    let targetNewParentOrdinal: number | null = null;
    for (const [ordinal, c] of kept.entries()) {
      const pOrd = c.parentOrdinal === null ? null : (ordMap.get(c.parentOrdinal) ?? null);
      if (mutation.type === 'update' && c === targetSeed) {
        targetNewOrdinal = ordinal;
        targetNewParentOrdinal = pOrd;
      } else {
        cloneMappings.push({
          old_id: c.id,
          new_id: newId('knowledgeChunk'),
          new_ordinal: ordinal,
          new_parent_ordinal: pOrd,
        });
      }
    }
    const targetRow =
      mutation.type === 'update' && targetSeed
        ? ((
            await tx
              .select({
                id: kc.id,
                indexRole: kc.indexRole,
                kind: kc.kind,
                heading: kc.heading,
                content: kc.content,
                enabled: kc.enabled,
                editedByUser: kc.editedByUser,
                pageFrom: kc.pageFrom,
                pageTo: kc.pageTo,
                locator: kc.locator,
                metadata: kc.metadata,
              })
              .from(kc)
              .where(eq(kc.id, targetSeed.id))
              .limit(1)
          )[0] ?? fail('NOT_FOUND', '分块不存在或不属于当前版本'))
        : null;

    const textEdit =
      mutation.type === 'update' && (mutation.patch.content !== undefined || mutation.patch.heading !== undefined);
    const change =
      mutation.type === 'delete' ? 'deleted' : mutation.type === 'add' ? 'added' : textEdit ? 'edited' : 'enabled';
    const editedOrd = mutation.type === 'add' ? kept.length : mutation.type === 'update' ? targetNewOrdinal : null;

    const audio = parentMeta?.audio ?? pv.metadata?.audio;
    const prevMc = isRecord(pv.metadata?.manualChanges) ? pv.metadata.manualChanges : {};
    const manualChanges = { ...prevMc, [mutation.type === 'add' ? 'added' : mutation.chunkId]: change };
    const metadata = { ...pv.metadata, ...(isRecord(audio) && { audio: { ...audio, segments: [] } }), manualChanges };
    const ver = await createVersion(tx, { ...pv, documentId: id, origin: 'manual', parentVersionId: expId, metadata });
    const scope = { baseId: doc.baseId, documentId: doc.id, versionId: ver.id, folderId: doc.folderId };

    await cloneChunksInSql(tx, scope, expId, cloneMappings);

    if (mutation.type === 'add') {
      const { metadata: addMeta = {}, enabled = true } = mutation.chunk;
      await insertDocChunks(tx, doc, doc.id, ver.id, [
        { ...ADD_CHUNK_DEF, ...mutation.chunk, ordinal: kept.length, metadata: addMeta, enabled },
      ]);
    } else if (mutation.type === 'update' && targetRow && targetNewOrdinal !== null) {
      const p = mutation.patch;
      const content = p.content !== undefined && p.content !== targetRow.content ? p.content : undefined;
      const changed = content !== undefined || (p.heading !== undefined && p.heading !== targetRow.heading);
      const { image: _, imageRole: __, ...meta } = targetRow.metadata;
      const nextMeta = changed ? { ...meta, originalChunkId: targetRow.id } : targetRow.metadata;
      const nextHeading = p.heading !== undefined ? p.heading : targetRow.heading;
      const nextEnabled = p.enabled !== undefined ? p.enabled : targetRow.enabled;
      const nextEdited = changed ? true : targetRow.editedByUser;
      const nextPageFrom = changed ? null : targetRow.pageFrom;
      const nextPageTo = changed ? null : targetRow.pageTo;
      const nextLocator = changed ? null : targetRow.locator;
      if (content !== undefined) {
        await insertDocChunks(tx, doc, doc.id, ver.id, [
          {
            ordinal: targetNewOrdinal,
            parentOrdinal: targetNewParentOrdinal,
            indexRole: targetRow.indexRole,
            kind: targetRow.kind,
            heading: nextHeading,
            content,
            searchText: p.searchText ?? content,
            embedding: p.embedding ?? null,
            enabled: nextEnabled,
            editedByUser: nextEdited,
            pageFrom: nextPageFrom,
            pageTo: nextPageTo,
            locator: nextLocator,
            tokenCount: Math.ceil(content.length / 2),
            metadata: nextMeta,
          },
        ]);
      } else {
        // 未改正文时在 SQL 侧直接复制原 embedding，避免 1024 维向量进入 JS 堆。
        const newTargetId = newId('knowledgeChunk');
        await tx.execute(sql`
          insert into knowledge_chunks (
            id, base_id, document_id, version_id, folder_id,
            ordinal, parent_ordinal, index_role, kind, heading,
            content, search_text, embedding, enabled, edited_by_user,
            page_from, page_to, locator, token_count, metadata, generated_questions
          )
          select
            ${newTargetId}, ${scope.baseId}, ${scope.documentId}, ${scope.versionId}, ${scope.folderId},
            ${targetNewOrdinal}, ${targetNewParentOrdinal}, c.index_role, c.kind, ${nextHeading},
            c.content, c.search_text, c.embedding, ${nextEnabled}, ${nextEdited},
            ${nextPageFrom}, ${nextPageTo}, ${nextLocator === null ? sql`null` : sql`${JSON.stringify(nextLocator)}::text::jsonb`}, c.token_count,
            ${JSON.stringify(nextMeta)}::text::jsonb, c.generated_questions
          from knowledge_chunks c
          where c.id = ${targetRow.id} and c.version_id = ${expId}
        `);
      }
    }

    const document = requireDoc(await docs.update(tx, doc.id, { currentVersionId: ver.id, updatedAt: new Date() }));
    await syncCurrentVersionChunksTx(tx, doc.id, ver.id);
    const chunk =
      editedOrd === null ? null : await C.getOne(tx, kc, eq(kc.versionId, ver.id), eq(kc.ordinal, editedOrd));
    await KB.markWikiStaleByDocumentsTx(tx, [doc.id]);
    await KB.auditInTx(tx, audit, doc.id);
    return { document, chunk };
  });

export const updateChunkQuestions = (
  db: DbHandle,
  chunkId: string,
  questions: string[],
  opts?: { searchText?: string | undefined; audit?: AuditEntry | undefined },
) =>
  KB.auditedRow(db, opts?.audit, (h) =>
    chunks.update(h, chunkId, {
      generatedQuestions: questions,
      ...(opts?.searchText !== undefined && { searchText: opts.searchText }),
      updatedAt: new Date(),
    }),
  );

export const updateImageChunkEvidence = (
  db: Database,
  i: { baseId: string; assetKey: string; documentId?: string; ocrText?: string; caption?: string; audit?: AuditEntry },
) =>
  db.transaction(async (tx) => {
    const existing = await tx
      .select()
      .from(kc)
      .where(
        and(
          eq(kc.baseId, i.baseId),
          eq(kc.isCurrentVersion, true),
          eq(kc.kind, 'image'),
          C.optEq(kc.documentId, i.documentId),
          sql`${kc.metadata} -> 'image' ->> 'name' = ${i.assetKey}`,
        ),
      )
      .orderBy(asc(kc.ordinal), asc(kc.id))
      .for('update');
    const template = existing[0];
    if (!template) return null;
    const now = new Date();
    const updatedChunkIds: string[] = [];
    const roles: ReadonlyArray<readonly ['ocr' | 'caption', string]> = [
      ...(i.ocrText !== undefined ? ([['ocr', i.ocrText]] as const) : []),
      ...(i.caption !== undefined ? ([['caption', i.caption]] as const) : []),
    ];
    for (const [role, text] of roles) {
      const matched = existing.filter(
        (c) =>
          c.documentId === template.documentId && c.versionId === template.versionId && c.metadata.imageRole === role,
      );
      if (matched.length) {
        for (const c of matched) {
          await tx
            .update(kc)
            .set({
              content: text,
              searchText: segmentForSearch(composeChunkIndexText(text, c.generatedQuestions)),
              editedByUser: true,
              embedding: null,
              tokenCount: Math.ceil(text.length / 2),
              updatedAt: now,
            })
            .where(eq(kc.id, c.id));
          updatedChunkIds.push(c.id);
        }
      } else {
        const [maxRow] = await tx
          .select({ maxOrd: sql<number>`coalesce(max(${kc.ordinal}), -1)` })
          .from(kc)
          .where(eq(kc.versionId, template.versionId));
        const newChunkId = newId('knowledgeChunk');
        await tx.insert(kc).values({
          id: newChunkId,
          baseId: template.baseId,
          documentId: template.documentId,
          versionId: template.versionId,
          folderId: template.folderId,
          ordinal: (maxRow?.maxOrd ?? -1) + 1,
          parentOrdinal: null,
          indexRole: 'leaf',
          kind: 'image',
          heading: template.heading,
          content: text,
          searchText: segmentForSearch(text),
          embedding: null,
          enabled: true,
          isCurrentVersion: true,
          editedByUser: true,
          pageFrom: template.pageFrom,
          pageTo: template.pageTo,
          locator: template.locator,
          tokenCount: Math.ceil(text.length / 2),
          metadata: { ...template.metadata, imageRole: role },
          createdAt: now,
          updatedAt: now,
        });
        updatedChunkIds.push(newChunkId);
      }
    }
    await KB.auditInTx(tx, i.audit, template.documentId, {
      baseId: i.baseId,
      assetKey: i.assetKey,
      updatedChunkIds,
    });
    return { updatedChunkIds, documentId: template.documentId, versionId: template.versionId };
  });
