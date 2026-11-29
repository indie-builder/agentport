import { AppError } from '@agentport/core';
import { type Database, repo, schema } from '@agentport/db';
import { and, desc, eq, sql } from 'drizzle-orm';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { z } from 'zod';
import { type PageQuery, pageOptions } from '../../../http/pagination.js';
import { mapCursorPage } from '../../../http/route-helpers.js';
import { createJob, enqueueKnowledgeJobAfterCommit, storeBlob } from '../service.js';
import { toWikiPage, toWikiVersion } from './mappers.js';
import { type KnowledgeDeps, notFound } from './shared.js';

const VERSION_NOT_IN_PAGE = '版本不存在或不属于该页面';
const WIKI_LINK_PATTERN = /\[\[([^[\]]+)\]\]/g;
const WIKI_GRAPH_NODE_LIMIT = 300;

type WikiPageRow = typeof schema.knowledgeWikiPages.$inferSelect;

interface WikiLinkToken {
  slug: string;
  anchor: string | null;
}

interface MarkdownNode {
  type: string;
  value?: string | undefined;
  children?: MarkdownNode[] | undefined;
}

function parseWikiLinkToken(raw: string): WikiLinkToken | null {
  const target = raw.split('|')[0]?.trim() ?? '';
  if (target.length === 0) return null;
  const [slugPart, ...anchorParts] = target.split('#');
  const slug = (slugPart ?? '').trim().toLowerCase().replace(/\s+/g, '-');
  if (slug.length === 0) return null;
  const anchor = anchorParts.join('#').trim();
  return { slug, anchor: anchor.length > 0 ? anchor : null };
}

function extractWikiLinks(markdown: string): WikiLinkToken[] {
  const tree = fromMarkdown(markdown) as MarkdownNode;
  const links: WikiLinkToken[] = [];
  const seen = new Set<string>();
  const visit = (node: MarkdownNode): void => {
    if (node.type === 'code' || node.type === 'inlineCode' || node.type === 'html') return;
    if (node.type === 'text' && node.value) {
      for (const match of node.value.matchAll(WIKI_LINK_PATTERN)) {
        const token = parseWikiLinkToken(match[1] ?? '');
        if (!token) continue;
        const key = `${token.slug}#${token.anchor ?? ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        links.push(token);
      }
    }
    for (const child of node.children ?? []) visit(child);
  };
  visit(tree);
  return links;
}

const pageMarkdownRowSchema = z.object({
  id: z.string(),
  slug: z.string(),
  title: z.string(),
  markdown: z.string().nullable(),
});

async function latestPageMarkdowns(db: Database, baseId: string, limit?: number) {
  const result = await db.execute<{
    id: string;
    slug: string;
    title: string;
    markdown: string | null;
  }>(sql`
    select p.id, p.slug, p.title, v.markdown
    from knowledge_wiki_pages p
    left join lateral (
      select wv.markdown
      from knowledge_wiki_versions wv
      where wv.page_id = p.id
      order by wv.version desc
      limit 1
    ) v on true
    where p.base_id = ${baseId}
    order by p.created_at, p.id
    ${limit === undefined ? sql`` : sql`limit ${limit}`}
  `);
  return z.array(pageMarkdownRowSchema).parse(result);
}

async function requireWikiPage(db: Database, pageId: string) {
  const page = await repo.knowledge.getWikiPage(db, pageId);
  if (!page) notFound('Wiki 页面');
  return page;
}

async function findWikiVersion(db: Database, pageId: string, versionId: string) {
  const [row] = await db
    .select()
    .from(schema.knowledgeWikiVersions)
    .where(
      and(
        eq(schema.knowledgeWikiVersions.id, versionId),
        eq(schema.knowledgeWikiVersions.pageId, pageId),
      ),
    )
    .limit(1);
  return row ?? null;
}

async function publishWithWikiIndex(
  deps: KnowledgeDeps,
  page: WikiPageRow,
  versionId: string,
): Promise<WikiPageRow | null> {
  const version = await findWikiVersion(deps.db, page.id, versionId);
  if (!version) return null;
  const data = Buffer.from(version.markdown, 'utf8');
  const sha = await storeBlob(deps.config.KNOWLEDGE_DIR, data);
  const filename = `${page.slug}.md`;

  const committed = await deps.db.transaction(async (tx) => {
    const updated = await repo.knowledge.publishWikiVersionTx(tx, page.id, version.id);
    if (!updated) return null;
    const [existing] = await tx
      .select()
      .from(schema.knowledgeDocuments)
      .where(
        and(
          eq(schema.knowledgeDocuments.baseId, page.baseId),
          eq(schema.knowledgeDocuments.contentKind, 'wiki'),
          sql`${schema.knowledgeDocuments.metadata} ->> 'wikiPageId' = ${page.id}`,
        ),
      )
      .limit(1);
    const metadata = {
      ...(existing?.metadata ?? {}),
      wikiPageId: page.id,
      wikiVersionId: version.id,
      originalFilename: filename,
    };
    let document: Awaited<ReturnType<typeof repo.knowledge.createDocument>>;
    if (existing) {
      document =
        (await repo.knowledge.updateDocument(tx, existing.id, {
          title: updated.title,
          metadata,
        })) ?? existing;
    } else {
      await repo.governance.assertKnowledgeDocumentQuota(tx, page.baseId);
      document = await repo.knowledge.createDocument(tx, {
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
    }
    const job = await createJob(tx, {
      baseId: page.baseId,
      documentId: document.id,
      payload: {
        type: 'ingest',
        documentId: document.id,
        publish: 'automatic',
        input: {
          blobSha256: sha,
          filename,
          mimeType: 'text/markdown',
          expectedCurrentVersionId: document.currentVersionId,
        },
        versionMetadata: { wikiPageId: page.id, wikiVersionId: version.id },
      },
    });
    return { page: updated, jobId: job.id };
  });
  if (!committed) return null;
  await enqueueKnowledgeJobAfterCommit(deps.log, { id: committed.jobId });
  await repo.governance.notifyKnowledgeDocumentQuota(deps.db, page.baseId);
  return committed.page;
}

export async function listWikiPages(deps: KnowledgeDeps, id: string, query: PageQuery) {
  if (!(await repo.knowledge.getBase(deps.db, id))) notFound('知识库');
  return mapCursorPage(
    await repo.knowledge.listWikiPages(deps.db, id, pageOptions(query)),
    toWikiPage,
  );
}

export async function createWikiPage(
  deps: KnowledgeDeps,
  id: string,
  body: {
    slug: string;
    title: string;
    parentId?: string | null | undefined;
    position?: number | undefined;
  },
) {
  const base = await repo.knowledge.getBase(deps.db, id);
  if (!base) notFound('知识库');
  const row = await repo.knowledge.createWikiPage(deps.db, {
    baseId: base.id,
    slug: body.slug,
    title: body.title,
    ...(body.parentId === undefined ? {} : { parentId: body.parentId }),
    ...(body.position === undefined ? {} : { position: body.position }),
  });
  return toWikiPage(row);
}

export async function getWikiPage(deps: KnowledgeDeps, pageId: string, query: PageQuery) {
  const page = await requireWikiPage(deps.db, pageId);
  const versions = mapCursorPage(
    await repo.knowledge.listWikiVersions(deps.db, page.id, pageOptions(query)),
    toWikiVersion,
  );
  return { ...toWikiPage(page), versions: versions.items, nextCursor: versions.nextCursor };
}

export async function updateWikiPage(
  deps: KnowledgeDeps,
  pageId: string,
  body: {
    title?: string | undefined;
    markdown?: string | undefined;
    parentId?: string | null | undefined;
    position?: number | undefined;
    expectedVersion?: string | null | undefined;
  },
) {
  const page = await requireWikiPage(deps.db, pageId);
  const structure = {
    ...(body.title === undefined ? {} : { title: body.title }),
    ...(body.parentId === undefined ? {} : { parentId: body.parentId }),
    ...(body.position === undefined ? {} : { position: body.position }),
  };
  const hasStructure = Object.keys(structure).length > 0;
  if (body.markdown !== undefined) {
    const [previous] = await deps.db
      .select()
      .from(schema.knowledgeWikiVersions)
      .where(eq(schema.knowledgeWikiVersions.pageId, page.id))
      .orderBy(desc(schema.knowledgeWikiVersions.version))
      .limit(1);
    await repo.knowledge.saveWikiDraft(deps.db, page.id, {
      markdown: body.markdown,
      sourceChunkIds: previous?.sourceChunkIds ?? [],
      model: 'manual',
      generatedBy: 'manual',
      ...(body.expectedVersion === undefined ? {} : { expectedVersion: body.expectedVersion }),
      ...(hasStructure ? { structure } : {}),
    });
  } else if (hasStructure) {
    await repo.knowledge.updateWikiPageStructure(deps.db, page.id, {
      ...structure,
      ...(body.expectedVersion === undefined ? {} : { expectedVersionId: body.expectedVersion }),
    });
  }
  return toWikiPage(await requireWikiPage(deps.db, page.id));
}

export async function generateWiki(
  deps: KnowledgeDeps,
  pageId: string,
  body: { instruction?: string | undefined; sourceDocumentIds?: string[] | undefined },
) {
  const page = await requireWikiPage(deps.db, pageId);
  const job = await createJob(deps.db, {
    baseId: page.baseId,
    documentId: null,
    payload: {
      type: 'wiki_generate',
      baseId: page.baseId,
      pageId: page.id,
      ...(body.instruction === undefined ? {} : { instruction: body.instruction }),
      ...(body.sourceDocumentIds === undefined
        ? {}
        : { sourceDocumentIds: body.sourceDocumentIds }),
    },
  });
  await enqueueKnowledgeJobAfterCommit(deps.log, job);
  return { jobId: job.id };
}

export async function listWikiVersions(deps: KnowledgeDeps, pageId: string, query: PageQuery) {
  const page = await requireWikiPage(deps.db, pageId);
  return mapCursorPage(
    await repo.knowledge.listWikiVersions(deps.db, page.id, pageOptions(query)),
    toWikiVersion,
  );
}

export async function wikiLinks(deps: KnowledgeDeps, pageId: string) {
  const page = await requireWikiPage(deps.db, pageId);
  const rows = await latestPageMarkdowns(deps.db, page.baseId);
  const bySlug = new Map(rows.map((row) => [row.slug.toLowerCase(), row.id]));
  const current = rows.find((row) => row.id === page.id);
  const outgoing = (current?.markdown ? extractWikiLinks(current.markdown) : []).map((link) => ({
    targetPageId: bySlug.get(link.slug) ?? null,
    anchor: link.anchor,
  }));
  const incoming = rows.flatMap((row) =>
    row.id === page.id || !row.markdown
      ? []
      : extractWikiLinks(row.markdown).flatMap((link) =>
          bySlug.get(link.slug) === page.id ? [{ sourcePageId: row.id, anchor: link.anchor }] : [],
        ),
  );
  return { outgoing, incoming };
}

export async function wikiGraph(deps: KnowledgeDeps, baseId: string) {
  if (!(await repo.knowledge.getBase(deps.db, baseId))) notFound('知识库');
  const rows = await latestPageMarkdowns(deps.db, baseId, WIKI_GRAPH_NODE_LIMIT + 1);
  const visible = rows.slice(0, WIKI_GRAPH_NODE_LIMIT);
  const bySlug = new Map(visible.map((row) => [row.slug.toLowerCase(), row.id]));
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
    truncated: rows.length > WIKI_GRAPH_NODE_LIMIT,
  };
}

export async function wikiDiff(
  deps: KnowledgeDeps,
  pageId: string,
  query: { fromVersionId: string; toVersionId: string },
) {
  const page = await requireWikiPage(deps.db, pageId);
  const diff = await repo.knowledge.getWikiVersionDiff(
    deps.db,
    page.id,
    query.fromVersionId,
    query.toVersionId,
  );
  if (!diff) throw new AppError('NOT_FOUND', VERSION_NOT_IN_PAGE);
  return diff;
}

export async function publishWiki(deps: KnowledgeDeps, pageId: string, versionId: string) {
  const page = await requireWikiPage(deps.db, pageId);
  const updated = await publishWithWikiIndex(deps, page, versionId);
  if (!updated) throw new AppError('NOT_FOUND', VERSION_NOT_IN_PAGE);
  return toWikiPage(updated);
}

export async function rollbackWiki(deps: KnowledgeDeps, pageId: string, versionId: string) {
  const page = await requireWikiPage(deps.db, pageId);
  const source = await findWikiVersion(deps.db, page.id, versionId);
  if (!source) throw new AppError('NOT_FOUND', VERSION_NOT_IN_PAGE);
  const draft = await repo.knowledge.saveWikiDraft(deps.db, page.id, {
    markdown: source.markdown,
    sourceChunkIds: source.sourceChunkIds,
    model: source.model,
    generatedBy: source.generatedBy,
  });
  if (!draft) notFound('Wiki 页面');
  const published = await publishWithWikiIndex(deps, page, draft.id);
  if (!published) notFound('Wiki 页面');
  return toWikiVersion(draft);
}
