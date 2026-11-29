import { INVALID_CURSOR_MESSAGE } from '@agentport/core';
import { type Database, isCanonicalTimestamp, repo } from '@agentport/db';
import type { KnowledgeListInput, KnowledgeListResult, KnowledgeTarget } from '@agentport/shared';
import { sql } from 'drizzle-orm';
import { KnowledgeReadError } from './mcp-read.js';

interface ListCursor {
  updatedAt: string;
  id: string;
  kind: KnowledgeTarget['kind'];
}

function decodeCursor(value: string | undefined): ListCursor | null {
  if (value === undefined) return null;
  const text = Buffer.from(value, 'base64url').toString('utf8');
  let parsed: unknown = null;
  if (Buffer.from(text, 'utf8').toString('base64url') === value) {
    try {
      parsed = JSON.parse(text);
    } catch {}
  }
  if (typeof parsed === 'object' && parsed !== null) {
    const cursor = parsed as Partial<ListCursor>;
    if (
      typeof cursor.updatedAt === 'string' &&
      isCanonicalTimestamp(cursor.updatedAt) &&
      typeof cursor.id === 'string' &&
      cursor.id !== '' &&
      !cursor.id.includes('\u0000') &&
      (cursor.kind === 'document' || cursor.kind === 'faq' || cursor.kind === 'wiki')
    ) {
      return cursor as ListCursor;
    }
  }
  throw new KnowledgeReadError('INVALID_INPUT', INVALID_CURSOR_MESSAGE);
}

const cursorTimeSql = (alias: string) =>
  sql`to_char(${sql.raw(alias)}.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

export async function listReadable(
  db: Database,
  baseId: string,
  input: KnowledgeListInput,
): Promise<KnowledgeListResult> {
  const cursor = decodeCursor(input.cursor);
  const limit = input.limit;
  const parts = [];
  const docKinds = input.kinds.filter((kind) => kind !== 'wiki');
  if (docKinds.length > 0) {
    parts.push(sql`select d.id, d.title, d.folder_id, d.updated_at, ${cursorTimeSql('d')} as cursor_updated_at, d.content_kind as kind,
        d.current_version_id as version_id
      from knowledge_documents d
      where d.base_id = ${baseId}
        and ${repo.knowledge.readableDocumentSql('d')}
        and d.content_kind = any(array[${sql.join(
          docKinds.map((kind) => sql`${kind}`),
          sql`, `,
        )}]::text[])`);
  }
  if (input.kinds.includes('wiki')) {
    parts.push(sql`select p.id, p.title, null::text as folder_id, p.updated_at, ${cursorTimeSql('p')} as cursor_updated_at,
        'wiki'::text as kind, p.current_version_id as version_id
      from knowledge_wiki_pages p
      where ${repo.knowledge.readableWikiPageSql('p', baseId)}`);
  }
  const union = sql.join(parts, sql` union all `);
  if (cursor !== null) {
    const [anchor] = await db.execute<{ id: string }>(sql`
      select id from (${union}) items where id = ${cursor.id} and kind = ${cursor.kind} limit 1
    `);
    if (!anchor) throw new KnowledgeReadError('INVALID_INPUT', INVALID_CURSOR_MESSAGE);
  }
  const after = cursor
    ? sql`where (updated_at, id, kind) < (${cursor.updatedAt}::timestamptz, ${cursor.id}, ${cursor.kind})`
    : sql``;
  const result = await db.execute<{
    id: string;
    title: string;
    folder_id: string | null;
    updated_at: Date | string;
    cursor_updated_at: string;
    kind: KnowledgeTarget['kind'];
    version_id: string;
  }>(sql`
    with items as (${union})
    select id, title, folder_id, updated_at, cursor_updated_at, kind, version_id
    from items
    ${after}
    order by updated_at desc, id desc, kind desc
    limit ${limit + 1}
  `);
  const rows = result.slice(0, limit);
  const tags = await repo.knowledge.getDocumentTagNames(
    db,
    rows.filter((row) => row.kind !== 'wiki').map((row) => row.id),
  );
  const last = rows.at(-1);
  return {
    items: rows.map((row) => ({
      target: { kind: row.kind, id: row.id } satisfies KnowledgeTarget,
      versionId: row.version_id,
      title: row.title,
      folderId: row.folder_id,
      tags: row.kind === 'wiki' ? [] : (tags.get(row.id) ?? []),
      updatedAt:
        row.updated_at instanceof Date
          ? row.updated_at.toISOString()
          : new Date(row.updated_at).toISOString(),
    })),
    nextCursor:
      result.length > limit && last
        ? Buffer.from(
            JSON.stringify({
              updatedAt: last.cursor_updated_at,
              id: last.id,
              kind: last.kind,
            } satisfies ListCursor),
          ).toString('base64url')
        : null,
  };
}
