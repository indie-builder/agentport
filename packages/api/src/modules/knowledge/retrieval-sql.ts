import { type Database, repo } from '@agentport/db';
import type { KnowledgeFaq, KnowledgeSearchQuery } from '@agentport/shared';
import { knowledgeLocatorSchema } from '@agentport/shared';
import { type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';

const PER_PATH = 50;
export const ALL_KINDS = ['document', 'faq', 'wiki'] as const;
type SearchKind = (typeof ALL_KINDS)[number];

export type SearchQuery = Omit<
  KnowledgeSearchQuery,
  | 'kinds'
  | 'minVectorScore'
  | 'diagnostics'
  | 'onlyRecommended'
  | 'faqPriority'
  | 'faqDirectAnswerThreshold'
> & {
  kinds?: readonly SearchKind[];
  minVectorScore?: number;
  diagnostics?: boolean;
  onlyRecommended?: boolean;
  faqPriority?: boolean;
  faqDirectAnswerThreshold?: number;
};

export interface SearchScope {
  baseId: string;
  query: SearchQuery;
  imageProcessingEnabled: boolean;
  profileId: string;
}

const searchRowSchema = z.object({
  chunk_id: z.string(),
  document_id: z.string(),
  version_id: z.string(),
  heading: z.string().nullable(),
  content: z.string(),
  page_from: z.number().nullable(),
  page_to: z.number().nullable(),
  title: z.string(),
  source_url: z.string().nullable(),
  metadata: z.record(z.string(), z.unknown()),
  content_kind: z.string(),
  locator: knowledgeLocatorSchema.nullable(),
  parent_ordinal: z.number().nullable(),
  wiki_page_id: z.string().nullable(),
  wiki_version_id: z.string().nullable(),
  rank: z.number(),
});

export type SearchRow = z.infer<typeof searchRowSchema>;

function folderTagFilter(alias: string, query: SearchQuery): SQL {
  const a = sql.raw(alias);
  const folders =
    query.folders.length === 0
      ? sql``
      : sql`and ${a}.folder_id = any(array[${sql.join(
          query.folders.map((folder) => sql`${folder}`),
          sql`, `,
        )}]::text[])`;
  const tags =
    query.tags.length === 0
      ? sql``
      : sql`and (select count(distinct t.name) from knowledge_document_tags dt
          join knowledge_tags t on t.id = dt.tag_id
          where dt.document_id = ${a}.id and t.name = any(array[${sql.join(
            query.tags.map((tag) => sql`${tag}`),
            sql`, `,
          )}]::text[])) = ${query.tags.length}`;
  return sql`${folders} ${tags}`;
}

function scopeFilter(scope: SearchScope): SQL {
  const { baseId, query } = scope;
  const kindList = sql.join(
    (query.kinds ?? ALL_KINDS).map((kind) => sql`${kind}`),
    sql`, `,
  );
  const wikiSourceFilters =
    query.folders.length > 0 || query.tags.length > 0
      ? sql`and exists (
        select 1 from knowledge_wiki_sources wf
        join knowledge_documents df on df.id = wf.document_id
        where wf.page_id = d.metadata ->> 'wikiPageId'
          ${folderTagFilter('df', query)}
      )`
      : sql``;
  const images = scope.imageProcessingEnabled ? sql`` : sql`and c.metadata -> 'image' is null`;
  return sql`c.base_id = ${baseId}
    and c.enabled
    and d.current_version_id = c.version_id
    and ${repo.knowledge.readableDocumentSql('d')}
    and d.content_kind = any(array[${kindList}]::text[])
    and coalesce(c.index_role, 'leaf') = 'leaf'
    and (d.content_kind = 'wiki' or (1 = 1 ${folderTagFilter('d', query)}))
    and (d.content_kind <> 'wiki' or (exists (
      select 1 from knowledge_wiki_pages p
      where p.id = d.metadata ->> 'wikiPageId'
        and p.current_version_id = v.metadata ->> 'wikiVersionId'
        and ${repo.knowledge.readableWikiPageSql('p', baseId)}
    ) ${wikiSourceFilters}))
    ${images}`;
}

const selectedColumns = sql`c.id as chunk_id, c.document_id, c.version_id, c.heading, c.content,
  c.page_from, c.page_to, c.metadata, c.locator, c.parent_ordinal,
  d.title, d.source_url, d.content_kind,
  d.metadata ->> 'wikiPageId' as wiki_page_id,
  v.metadata ->> 'wikiVersionId' as wiki_version_id`;

export async function keywordSearch(
  db: Database,
  scope: SearchScope,
  segmented: string,
): Promise<SearchRow[]> {
  if (segmented.length === 0) return [];
  const result = await db.execute<SearchRow>(sql`
    select ${selectedColumns},
      ts_rank_cd(c.search_vector, plainto_tsquery('simple', ${segmented})) as rank
    from knowledge_chunks c
    join knowledge_documents d on d.id = c.document_id
    join knowledge_document_versions v on v.id = c.version_id
    where ${scopeFilter(scope)}
      and coalesce(c.metadata ->> 'imageRole', '') <> 'vector'
      and c.search_vector @@ plainto_tsquery('simple', ${segmented})
    order by rank desc, c.id
    limit ${PER_PATH}
  `);
  return z.array(searchRowSchema).parse(result);
}

export async function vectorSearchRows(
  db: Database,
  scope: SearchScope,
  vector: number[],
  minScore: number,
  roleClause: SQL,
): Promise<SearchRow[]> {
  const literal = `[${vector.join(',')}]`;
  const result = await db.execute<SearchRow>(sql`
    select ${selectedColumns}, 1 - (c.embedding <=> ${literal}::vector) as rank
    from knowledge_chunks c
    join knowledge_documents d on d.id = c.document_id
    join knowledge_document_versions v on v.id = c.version_id
    where ${scopeFilter(scope)}
      and v.embedding_profile_id = ${scope.profileId}
      and ${roleClause}
      and c.embedding is not null
      and 1 - (c.embedding <=> ${literal}::vector) >= ${minScore}
    order by c.embedding <=> ${literal}::vector
    limit ${PER_PATH}
  `);
  return z.array(searchRowSchema).parse(result);
}

export async function loadFaqData(
  db: Database,
  versionIds: string[],
): Promise<Map<string, KnowledgeFaq>> {
  if (versionIds.length === 0) return new Map();
  const result = await db.execute<{ id: string; faq: KnowledgeFaq | null }>(sql`
    select id, faq from knowledge_document_versions
    where id = any(array[${sql.join(
      versionIds.map((id) => sql`${id}`),
      sql`, `,
    )}]::text[])
  `);
  return new Map(result.flatMap((row) => (row.faq === null ? [] : [[row.id, row.faq] as const])));
}

export async function loadParents(db: Database, hits: SearchRow[]): Promise<Map<string, string>> {
  const wanted = hits.filter((row) => row.parent_ordinal !== null && row.content_kind !== 'faq');
  if (wanted.length === 0) return new Map();
  const versionIds = [...new Set(wanted.map((row) => row.version_id))];
  const ordinals = [...new Set(wanted.map((row) => row.parent_ordinal))];
  const result = await db.execute<{ version_id: string; parent_ordinal: number; content: string }>(
    sql`
    select c.version_id, c.parent_ordinal, c.content
    from knowledge_chunks c
    where c.version_id = any(array[${sql.join(
      versionIds.map((id) => sql`${id}`),
      sql`, `,
    )}]::text[])
      and c.parent_ordinal = any(array[${sql.join(
        ordinals.map((ordinal) => sql`${ordinal}`),
        sql`, `,
      )}]::int[])
      and c.enabled
      and coalesce(c.index_role, 'leaf') = 'leaf'
    order by c.version_id, c.parent_ordinal, c.ordinal, c.id
  `,
  );
  const contexts = new Map<string, string>();
  for (const row of result) {
    const key = `${row.version_id}:${row.parent_ordinal}`;
    const current = contexts.get(key);
    contexts.set(key, current === undefined ? row.content : `${current}\n\n${row.content}`);
  }
  return contexts;
}

export async function countPendingWikiIndex(db: Database, baseId: string): Promise<number> {
  const result = await db.execute<{ count: number }>(sql`
    select count(*)::int as count
    from knowledge_wiki_pages p
    where p.base_id = ${baseId}
      and p.status = 'published'
      and not exists (
        select 1 from knowledge_documents d
        join knowledge_document_versions v on v.id = d.current_version_id
        where d.base_id = p.base_id
          and d.content_kind = 'wiki'
          and d.status = 'ready'
          and d.metadata ->> 'wikiPageId' = p.id
          and v.metadata ->> 'wikiVersionId' = p.current_version_id
      )
  `);
  return result[0]?.count ?? 0;
}
