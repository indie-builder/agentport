import { DOCUMENT_VERSION_STALE_MESSAGE, fail, KNOWLEDGE_DOCUMENT_NOT_FOUND_MESSAGE } from '@agentport/core';
import { isRecord } from '@agentport/core/record';
import { asc, eq, getTableColumns, sql } from 'drizzle-orm';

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
    await insertChunks(tx, i);
    conflict(isAborted(), '草稿索引任务已取消');
  });

export async function readVersionText(db: Database, verId: string, maxChars: number) {
  const where = [eq(kc.versionId, verId), eq(kc.enabled, true)];
  const parts = await C.pluck(db, kc, kc.content, { where, orderBy: [asc(kc.ordinal), asc(kc.id)] });
  return parts
    .map((c) => c.trim())
    .filter(Boolean)
    .join('\n\n')
    .slice(0, maxChars);
}

export const listChunks = (db: Database, verId: string, o?: KB.PageOptions) =>
  chunks.page(db, { where: [eq(kc.versionId, verId)], column: kc.ordinal, direction: 'asc', ...KB.pageOpts(o) });

const CHUNK_OMIT = ['baseId', 'folderId', 'searchVector', 'createdAt', 'updatedAt'] as const;
const CHUNK_SUMMARY_COLS = omit(getTableColumns(kc), [...CHUNK_OMIT, 'searchText', 'embedding'] as const);
const CHUNK_SEED_OMIT = [...CHUNK_OMIT, 'id', 'documentId', 'versionId'] as const;
const chunkAsc = C.orderPair(kc.ordinal, kc.id, 'asc');

export const listChunkSummaries = (db: Database, verId: string, o?: KB.PageOptions) =>
  C.keysetPage(db, {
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

const okCursorStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && !v.includes('\u0000');
function decodeImageCursor(raw: string) {
  const p = C.decodeJsonCursor(raw);
  return p && typeof p.u === 'string' && C.isCanonicalTimestamp(p.u) && okCursorStr(p.d) && okCursorStr(p.n)
    ? { u: p.u, d: p.d, n: p.n }
    : null;
}

type ImgRow = Record<'documentId' | 'documentTitle' | 'versionId' | 'name' | 'mimeType' | 'updated_at_cursor', string> &
  Record<'page' | 'caption' | 'ocrText', string | null> & { is_anchor: boolean; updated_at: Date | string };

export async function listImageAssets(db: Database, baseId: string, f: KB.PageOptions & { q?: string } = {}) {
  const limit = KB.pageLimit(f);
  const cursor = f.cursor == null ? null : decodeImageCursor(f.cursor);
  if (f.cursor != null && !cursor) return null;
  const qWhere = f.q
    ? sql`where (img->>'name' ilike ${containsPattern(f.q)} or ct.caption ilike ${containsPattern(f.q)} or ct.ocr_text ilike ${containsPattern(f.q)})`
    : sql``;
  const baseCtes = sql`
    with docs as (
      select d.id as "documentId", d.title as "documentTitle", v.id as "versionId", v.images, d.updated_at, ${C.cursorValueSql(sql`d.updated_at`)} as updated_at_cursor
      from knowledge_documents d join knowledge_document_versions v on v.id = d.current_version_id and v.document_id = d.id
      where d.base_id = ${baseId} and d.content_kind = 'document' and ${KB.readableDocumentSql('d')} and v.images <> '[]'::jsonb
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
  const rawRows = (await db.execute(
    cursor
      ? sql`${baseCtes}, anc as (select updated_at_cursor from imgs where "documentId" = ${cursor.d} and name = ${cursor.n} limit 1)
          (select false as is_anchor, x.* from imgs x join anc on (x.updated_at, x."documentId", x.name) < (anc.updated_at_cursor::timestamptz, ${cursor.d}, ${cursor.n})
           order by x.updated_at desc, x."documentId" desc, x.name desc limit ${limit + 1})
          union all select true, null, null, null, null, null, null, null, null, null, updated_at_cursor from anc
          order by is_anchor desc, updated_at desc, "documentId" desc, name desc`
      : sql`${baseCtes} select false as is_anchor, x.* from imgs x order by x.updated_at desc, x."documentId" desc, x.name desc limit ${limit + 1}`,
  )) as ImgRow[];
  if (cursor && rawRows[0]?.is_anchor !== true) return null;
  const rows = (cursor ? rawRows.slice(1) : rawRows).filter((r) => !r.is_anchor && r.documentId !== null);
  const page = rows.slice(0, limit);
  const last = rows.length > limit ? page.at(-1) : undefined;
  return {
    items: page.map(({ is_anchor: _, updated_at, updated_at_cursor: __, page: pg, ...r }) => {
      const n = pg !== null && /^-?[0-9]+$/u.test(pg) ? Number(pg) : Number.NaN;
      return { ...r, page: Number.isSafeInteger(n) ? n : null, createdAt: KB.toDate(updated_at) };
    }),
    nextCursor: last ? C.encodeJsonCursor({ u: last.updated_at_cursor, d: last.documentId, n: last.name }) : null,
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
    await db.execute(
      sql`update knowledge_chunks as c set embedding = v.embedding::vector, updated_at = now() from (values ${vals}) as v(id, embedding) where c.id = v.id`,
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

function mutateChunkSeeds(existing: ChunkRow[], m: ChunkMutation) {
  const target =
    m.type === 'add'
      ? null
      : (existing.find((c) => c.id === m.chunkId) ?? fail('NOT_FOUND', '分块不存在或不属于当前版本'));
  const kept = m.type === 'delete' ? existing.filter((c) => c !== target) : existing;
  const ordMap = new Map(kept.map((c, idx) => [c.ordinal, idx]));
  const newChunks: NewChunk[] = kept.map((c, ordinal) => {
    const pOrd = c.parentOrdinal === null ? null : (ordMap.get(c.parentOrdinal) ?? null);
    const base: NewChunk = { ...omit(c, CHUNK_SEED_OMIT), ordinal, parentOrdinal: pOrd };
    if (m.type !== 'update' || c !== target) return base;
    const p = m.patch;
    const content = p.content !== undefined && p.content !== c.content ? p.content : undefined;
    const changed = content !== undefined || (p.heading !== undefined && p.heading !== c.heading);
    const { image: _, imageRole: __, ...meta } = c.metadata;
    const textPatch =
      content === undefined
        ? {}
        : {
            content,
            searchText: p.searchText ?? content,
            embedding: p.embedding ?? null,
            tokenCount: Math.ceil(content.length / 2),
          };
    const editPatch = changed ? { ...MANUAL_CHUNK, metadata: { ...meta, originalChunkId: c.id } } : {};
    return { ...base, ...C.patchFields({ heading: p.heading, enabled: p.enabled }), ...textPatch, ...editPatch };
  });
  if (m.type === 'add') {
    const { metadata = {}, enabled = true } = m.chunk;
    newChunks.push({ ...ADD_CHUNK_DEF, ...m.chunk, ordinal: newChunks.length, metadata, enabled });
  }
  const editedOrd =
    m.type === 'add' ? newChunks.length - 1 : m.type === 'update' && target ? kept.indexOf(target) : null;
  const textEdit = m.type === 'update' && (m.patch.content !== undefined || m.patch.heading !== undefined);
  const change = m.type === 'delete' ? 'deleted' : m.type === 'add' ? 'added' : textEdit ? 'edited' : 'enabled';
  return { newChunks, editedOrd, change };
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
    const { newChunks, editedOrd, change } = mutateChunkSeeds(await chunks.listByParent(tx, expId), mutation);
    const audio = parentMeta?.audio ?? pv.metadata?.audio;
    const prevMc = isRecord(pv.metadata?.manualChanges) ? pv.metadata.manualChanges : {};
    const manualChanges = { ...prevMc, [mutation.type === 'add' ? 'added' : mutation.chunkId]: change };
    const metadata = { ...pv.metadata, ...(isRecord(audio) && { audio: { ...audio, segments: [] } }), manualChanges };
    const ver = await createVersion(tx, { ...pv, documentId: id, origin: 'manual', parentVersionId: expId, metadata });
    await insertDocChunks(tx, doc, doc.id, ver.id, newChunks);
    const document = requireDoc(await docs.update(tx, doc.id, { currentVersionId: ver.id, updatedAt: new Date() }));
    const chunk =
      editedOrd === null ? null : await C.getOne(tx, kc, eq(kc.versionId, ver.id), eq(kc.ordinal, editedOrd));
    await KB.markWikiStaleByDocumentsTx(tx, [doc.id]);
    await KB.auditInTx(tx, audit, doc.id);
    return { document, chunk };
  });
