import { fail } from '@agentport/core';
import { type Database, repo, schema } from '@agentport/db';
import { and, desc, eq, sql } from 'drizzle-orm';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { z } from 'zod';
import { type PageQuery, pageOptions } from '../../http/pagination.js';
import { mapCursorPage } from '../../http/route-helpers.js';
import * as s from './shared.js';

const VERSION_NOT_IN_PAGE = '版本不存在或不属于该页面';
const WIKI_LINK_RE = /\[\[([^[\]]+)\]\]/g;
const GRAPH_LIMIT = 300;
type WikiPageRow = typeof schema.knowledgeWikiPages.$inferSelect;
type MdNode = { type: string; value?: string | undefined; children?: MdNode[] | undefined };
const rk = repo.knowledge;

function parseWikiLink(raw: string) {
  const target = raw.split('|')[0]?.trim() ?? '';
  if (!target) return null;
  const [slugPart, ...anchorParts] = target.split('#');
  const slug = (slugPart ?? '').trim().toLowerCase().replace(/\s+/g, '-');
  return slug ? { slug, anchor: anchorParts.join('#').trim() || null } : null;
}

function extractWikiLinks(markdown: string) {
  const links: Array<{ slug: string; anchor: string | null }> = [];
  const seen = new Set<string>();
  const visit = (node: MdNode) => {
    if (node.type === 'code' || node.type === 'inlineCode' || node.type === 'html') return;
    if (node.type === 'text' && node.value) {
      for (const m of node.value.matchAll(WIKI_LINK_RE)) {
        const token = parseWikiLink(m[1] ?? '');
        if (!token) continue;
        const key = `${token.slug}#${token.anchor ?? ''}`;
        if (!seen.has(key) && seen.add(key)) links.push(token);
      }
    }
    for (const c of node.children ?? []) visit(c);
  };
  visit(fromMarkdown(markdown) as MdNode);
  return links;
}

const pageMdSchema = z.object({
  id: z.string(),
  slug: z.string(),
  title: z.string(),
  markdown: z.string().nullable(),
});

async function latestPageMarkdowns(db: Database, baseId: string, limit?: number) {
  const lim = limit === undefined ? sql`` : sql`limit ${limit}`;
  const rows = await db.execute<{
    id: string;
    slug: string;
    title: string;
    markdown: string | null;
  }>(sql`
    select p.id, p.slug, p.title, v.markdown from knowledge_wiki_pages p
    left join lateral (select wv.markdown from knowledge_wiki_versions wv where wv.page_id = p.id order by wv.version desc limit 1) v on true
    where p.base_id = ${baseId} order by p.created_at, p.id ${lim}
  `);
  return z.array(pageMdSchema).parse(rows);
}

const requirePage = async (db: Database, pageId: string) =>
  (await rk.getWikiPage(db, pageId)) ?? s.notFound('Wiki 页面');

async function findVersion(db: Database, pageId: string, versionId: string) {
  const t = schema.knowledgeWikiVersions;
  const [row] = await db
    .select()
    .from(t)
    .where(and(eq(t.id, versionId), eq(t.pageId, pageId)))
    .limit(1);
  return row ?? null;
}

async function publishWithWikiIndex(deps: s.KnowledgeDeps, page: WikiPageRow, versionId: string) {
  const version = await findVersion(deps.db, page.id, versionId);
  if (!version) return null;
  const data = Buffer.from(version.markdown, 'utf8');
  const sha = await s.storeBlob(deps.config.KNOWLEDGE_DIR, data);
  const filename = `${page.slug}.md`;
  const td = schema.knowledgeDocuments;

  const committed = await deps.db.transaction(async (tx) => {
    const updated = await rk.publishWikiVersionTx(tx, page.id, version.id);
    if (!updated) return null;
    const where = and(
      eq(td.baseId, page.baseId),
      eq(td.contentKind, 'wiki'),
      sql`${td.metadata} ->> 'wikiPageId' = ${page.id}`,
    );
    const [existing] = await tx.select().from(td).where(where).limit(1);
    const metadata = {
      ...(existing?.metadata ?? {}),
      wikiPageId: page.id,
      wikiVersionId: version.id,
      originalFilename: filename,
    };
    const doc = existing
      ? ((await rk.updateDocument(tx, existing.id, { title: updated.title, metadata })) ?? existing)
      : await (async () => {
          await repo.governance.assertKnowledgeDocumentQuota(tx, page.baseId);
          return rk.createDocument(tx, {
            baseId: page.baseId,
            folderId: null,
            title: updated.title,
            sourceType: 'manual',
            sourceId: null,
            sourceUrl: null,
            sourcePath: null,
            mimeType: 'text/markdown',
            sizeBytes: data.length,
            contentKind: 'wiki',
            metadata,
          });
        })();
    const input = {
      blobSha256: sha,
      filename,
      mimeType: 'text/markdown',
      expectedCurrentVersionId: doc.currentVersionId,
    };
    const payload = {
      type: 'ingest' as const,
      documentId: doc.id,
      publish: 'automatic' as const,
      input,
      versionMetadata: { wikiPageId: page.id, wikiVersionId: version.id },
    };
    const job = await s.createJob(tx, { baseId: page.baseId, documentId: doc.id, payload });
    return { page: updated, jobId: job.id };
  });
  if (!committed) return null;
  await s.enqueueKnowledgeJobs(deps.log, [{ id: committed.jobId }]);
  await repo.governance.notifyKnowledgeDocumentQuota(deps.db, page.baseId);
  return committed.page;
}

export const listWikiPages = async (d: s.KnowledgeDeps, id: string, q: PageQuery) =>
  mapCursorPage(await rk.listWikiPages(d.db, id, pageOptions(q)), s.toWikiPage);
export const createWikiPage = async (
  d: s.KnowledgeDeps,
  baseId: string,
  body: s.KIn['bases']['createWikiPage']['body'],
) =>
  s.toWikiPage(
    await rk.createWikiPage(d.db, {
      baseId,
      slug: body.slug,
      title: body.title,
      ...s.compactPatch({ parentId: body.parentId, position: body.position }),
    }),
  );

export async function getWikiPage(deps: s.KnowledgeDeps, pageId: string, query: PageQuery) {
  const page = await requirePage(deps.db, pageId);
  const versions = mapCursorPage(
    await rk.listWikiVersions(deps.db, page.id, pageOptions(query)),
    s.toWikiVersion,
  );
  return { ...s.toWikiPage(page), versions: versions.items, nextCursor: versions.nextCursor };
}

export async function updateWikiPage(
  deps: s.KnowledgeDeps,
  pageId: string,
  body: s.KIn['wiki']['update']['body'],
) {
  const page = await requirePage(deps.db, pageId);
  const structure = s.compactPatch({
    title: body.title,
    parentId: body.parentId,
    position: body.position,
  });
  const hasStructure = Object.keys(structure).length > 0;
  if (body.markdown !== undefined) {
    const t = schema.knowledgeWikiVersions;
    const [prev] = await deps.db
      .select()
      .from(t)
      .where(eq(t.pageId, page.id))
      .orderBy(desc(t.version))
      .limit(1);
    await rk.saveWikiDraft(deps.db, page.id, {
      markdown: body.markdown,
      sourceChunkIds: prev?.sourceChunkIds ?? [],
      model: 'manual',
      generatedBy: 'manual',
      ...s.compactPatch({ expectedVersion: body.expectedVersion }),
      ...(hasStructure ? { structure } : {}),
    });
  } else if (hasStructure)
    await rk.updateWikiPageStructure(deps.db, page.id, {
      ...structure,
      ...s.compactPatch({ expectedVersionId: body.expectedVersion }),
    });
  return s.toWikiPage(await requirePage(deps.db, page.id));
}

export async function generateWiki(
  deps: s.KnowledgeDeps,
  pageId: string,
  body: s.KIn['wiki']['generate']['body'],
) {
  const page = await requirePage(deps.db, pageId);
  const extra = s.compactPatch({
    instruction: body.instruction,
    sourceDocumentIds: body.sourceDocumentIds,
  });
  const payload = {
    type: 'wiki_generate' as const,
    baseId: page.baseId,
    pageId: page.id,
    ...extra,
  };
  return { jobId: (await s.enqueue(deps, payload, { baseId: page.baseId, documentId: null })).id };
}

export const listWikiVersions = async (deps: s.KnowledgeDeps, pageId: string, query: PageQuery) =>
  mapCursorPage(
    await rk.listWikiVersions(deps.db, (await requirePage(deps.db, pageId)).id, pageOptions(query)),
    s.toWikiVersion,
  );

export async function wikiLinks(deps: s.KnowledgeDeps, pageId: string) {
  const page = await requirePage(deps.db, pageId);
  const rows = await latestPageMarkdowns(deps.db, page.baseId);
  const bySlug = new Map(rows.map((r) => [r.slug.toLowerCase(), r.id]));
  const current = rows.find((r) => r.id === page.id);
  const outgoing = (current?.markdown ? extractWikiLinks(current.markdown) : []).map((l) => ({
    targetPageId: bySlug.get(l.slug) ?? null,
    anchor: l.anchor,
  }));
  const incoming = rows.flatMap((r) =>
    r.id === page.id || !r.markdown
      ? []
      : extractWikiLinks(r.markdown).flatMap((l) =>
          bySlug.get(l.slug) === page.id ? [{ sourcePageId: r.id, anchor: l.anchor }] : [],
        ),
  );
  return { outgoing, incoming };
}

export async function wikiGraph(deps: s.KnowledgeDeps, baseId: string) {
  if (!(await rk.getBase(deps.db, baseId))) s.notFound('知识库');
  const rows = await latestPageMarkdowns(deps.db, baseId, GRAPH_LIMIT + 1);
  const visible = rows.slice(0, GRAPH_LIMIT);
  const bySlug = new Map(visible.map((r) => [r.slug.toLowerCase(), r.id]));
  const edges = new Map<string, { from: string; to: string }>();
  for (const row of visible) {
    if (!row.markdown) continue;
    for (const link of extractWikiLinks(row.markdown)) {
      const to = bySlug.get(link.slug);
      if (to && to !== row.id) edges.set(`${row.id}:${to}`, { from: row.id, to });
    }
  }
  return {
    nodes: visible.map(({ id, slug, title }) => ({ id, slug, title })),
    edges: [...edges.values()],
    truncated: rows.length > GRAPH_LIMIT,
  };
}

export async function wikiDiff(
  deps: s.KnowledgeDeps,
  pageId: string,
  query: s.KIn['wiki']['diff']['query'],
) {
  const page = await requirePage(deps.db, pageId);
  return (
    (await rk.getWikiVersionDiff(deps.db, page.id, query.fromVersionId, query.toVersionId)) ??
    fail('NOT_FOUND', VERSION_NOT_IN_PAGE)
  );
}

export async function publishWiki(
  deps: s.KnowledgeDeps,
  pageId: string,
  body: s.KIn['wiki']['publish']['body'],
) {
  const updated =
    (await publishWithWikiIndex(deps, await requirePage(deps.db, pageId), body.versionId)) ??
    fail('NOT_FOUND', VERSION_NOT_IN_PAGE);
  return s.toWikiPage(updated);
}

export async function rollbackWiki(
  deps: s.KnowledgeDeps,
  pageId: string,
  body: s.KIn['wiki']['rollback']['body'],
) {
  const page = await requirePage(deps.db, pageId);
  const source =
    (await findVersion(deps.db, page.id, body.versionId)) ?? fail('NOT_FOUND', VERSION_NOT_IN_PAGE);
  const draft = await rk.saveWikiDraft(deps.db, page.id, {
    markdown: source.markdown,
    sourceChunkIds: source.sourceChunkIds,
    model: source.model,
    generatedBy: source.generatedBy,
  });
  if (!draft || !(await publishWithWikiIndex(deps, page, draft.id))) s.notFound('Wiki 页面');
  return s.toWikiVersion(draft);
}
