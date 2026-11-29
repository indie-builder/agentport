import { sql } from 'drizzle-orm';
import type { Database } from '../../client.js';
import { containsPattern } from '../like.js';
import {
  cursorValueSql,
  decodeJsonCursor,
  encodeJsonCursor,
  isCanonicalTimestamp,
} from '../pagination.js';
import { type Page, type PageOptions, pageLimit, readableDocumentSql, toDate } from './shared.js';

export interface ImageAssetRow {
  documentId: string;
  documentTitle: string;
  versionId: string;
  name: string;
  mimeType: string;
  page: number | null;
  caption: string | null;
  ocrText: string | null;
  createdAt: Date;
}

export interface ListImageAssetsFilter extends PageOptions {
  q?: string;
}

interface ImageAssetQueryRow {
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
}

function toPageNumber(value: string | null): number | null {
  if (value === null || !/^-?[0-9]+$/u.test(value)) return null;
  const page = Number(value);
  return Number.isSafeInteger(page) ? page : null;
}

function isNonEmptySafeString(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && !value.includes('\u0000');
}

function decodeImageCursor(raw: string): { u: string; d: string; n: string } | null {
  const parsed = decodeJsonCursor(raw);
  if (parsed === null) return null;
  const { u, d, n } = parsed;
  if (
    typeof u !== 'string' ||
    !isCanonicalTimestamp(u) ||
    !isNonEmptySafeString(d) ||
    !isNonEmptySafeString(n)
  ) {
    return null;
  }
  return { u, d, n };
}

function imageChunkSubquery(role: 'caption' | 'ocr') {
  return sql`(
    select string_agg(c.content, E'\\n' order by c.ordinal) from knowledge_chunks c
    where c.version_id = v.id and c.kind = 'image' and c.enabled
      and c.metadata->'image'->>'name' = img->>'name' and c.metadata->>'imageRole' = ${role}
  )`;
}

export async function listImageAssets(
  db: Database,
  baseId: string,
  filter: ListImageAssetsFilter = {},
): Promise<Page<ImageAssetRow> | null> {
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
    const [anchor] = (await db.execute(sql`
      select x.updated_at_cursor from ${images}
      where x.document_id = ${cursor.d} and x.name = ${cursor.n} ${qFilter} limit 1
    `)) as Pick<ImageAssetQueryRow, 'updated_at_cursor'>[];
    if (!anchor) return null;
    bound = sql`(x.updated_at, x.document_id, x.name) < (${anchor.updated_at_cursor}::timestamptz, ${cursor.d}, ${cursor.n})`;
  }
  const rows = (await db.execute(sql`
    select * from ${images} where ${bound} ${qFilter}
    order by x.updated_at desc, x.document_id desc, x.name desc limit ${limit + 1}
  `)) as ImageAssetQueryRow[];
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    items: page.map((row) => ({
      documentId: row.document_id,
      documentTitle: row.document_title,
      versionId: row.version_id,
      name: row.name,
      mimeType: row.mime_type,
      page: toPageNumber(row.page),
      caption: row.caption,
      ocrText: row.ocr_text,
      createdAt: toDate(row.updated_at),
    })),
    nextCursor:
      rows.length > limit && last
        ? encodeJsonCursor({ u: last.updated_at_cursor, d: last.document_id, n: last.name })
        : null,
  };
}
