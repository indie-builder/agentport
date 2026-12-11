import { AppError } from '@agentport/core';
import { type Database, repo, schema } from '@agentport/db';
import { and, desc, eq, sql } from 'drizzle-orm';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { z } from 'zod';

import { pageOptions, requireCursorPage } from '../../http/pagination.js';
import * as M from './common.js';

const K = repo.knowledge;
const WV = schema.knowledgeWikiVersions;
const VERSION_NOT_IN_PAGE = '版本不存在或不属于该页面';
const WIKI_LINK_RE = /\[\[([^[\]]+)\]\]/g;
const GRAPH_LIMIT = 300;

type WikiPageRow = typeof schema.knowledgeWikiPages.$inferSelect;
type MdNode = { type: string; value?: string; children?: MdNode[] };

function extractLinks(markdown: string) {
  const links: Array<{ slug: string; anchor: string | null }> = [];
  const seen = new Set<string>();
  const visit = (n: MdNode) => {
    if (n.type === 'code' || n.type === 'inlineCode' || n.type === 'html') return;
    if (n.type === 'text' && n.value) {
      for (const m of n.value.matchAll(WIKI_LINK_RE)) {
        const [slugPart, ...anchors] = ((m[1] ?? '').split('|')[0]?.trim() ?? '').split('#');
        const slug = (slugPart ?? '').trim().toLowerCase().replace(/\s+/g, '-');
        if (!slug) continue;
        const anchor = anchors.join('#').trim() || null;
        const key = `${slug}#${anchor ?? ''}`;
        if (!seen.has(key)) {
          seen.add(key);
          links.push({ slug, anchor });
        }
      }
    }
    for (const c of n.children ?? []) visit(c);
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
const latestMarkdowns = async (db: Database, baseId: string, limit?: number) =>
  z.array(pageMdSchema).parse(
    await db.execute(sql`
      select p.id, p.slug, p.title, v.markdown from knowledge_wiki_pages p
      left join lateral (select wv.markdown from knowledge_wiki_versions wv where wv.page_id = p.id order by wv.version desc limit 1) v on true
      where p.base_id = ${baseId} order by p.created_at, p.id ${limit === undefined ? sql`` : sql`limit ${limit}`}
    `),
  );

const getVer = async (db: Database, pageId: string, versionId: string) =>
  (
    await db
      .select()
      .from(WV)
      .where(and(eq(WV.id, versionId), eq(WV.pageId, pageId)))
      .limit(1)
  )[0] ?? null;

async function publishWithIndex(
  d: M.KnowledgeDeps,
  page: WikiPageRow,
  versionId: string,
  audit?: { action: string; input?: unknown },
) {
  const version = await getVer(d.db, page.id, versionId);
  if (!version) throw new AppError('NOT_FOUND', VERSION_NOT_IN_PAGE);
  const data = Buffer.from(version.markdown, 'utf8');
  const sha = await M.storeBlob(d.config.KNOWLEDGE_DIR, data);
  const filename = `${page.slug}.md`;
  const D = schema.knowledgeDocuments;
  const committed = await d.db.transaction(async (tx) => {
    const updated = await K.publishWikiVersionTx(tx, page.id, version.id);
    if (!updated) return null;
    const [existing] = await tx
      .select()
      .from(D)
      .where(
        and(eq(D.baseId, page.baseId), eq(D.contentKind, 'wiki'), sql`${D.metadata} ->> 'wikiPageId' = ${page.id}`),
      )
      .limit(1);
    const metadata = {
      ...existing?.metadata,
      wikiPageId: page.id,
      wikiVersionId: version.id,
      originalFilename: filename,
    };
    let doc: Awaited<ReturnType<typeof K.createDocument>>;
    if (existing) doc = (await K.updateDocument(tx, existing.id, { title: updated.title, metadata })) ?? existing;
    else {
      await repo.governance.assertKnowledgeDocumentQuota(tx, page.baseId);
      doc = await K.createDocument(tx, {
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
    const job = await M.createJob(tx, {
      baseId: page.baseId,
      documentId: doc.id,
      payload: {
        type: 'ingest',
        documentId: doc.id,
        publish: 'automatic',
        input: {
          blobSha256: sha,
          filename,
          mimeType: 'text/markdown',
          expectedCurrentVersionId: doc.currentVersionId,
        },
        versionMetadata: { wikiPageId: page.id, wikiVersionId: version.id },
      },
    });
    await M.writeAuditTx(
      tx,
      d,
      audit?.action ?? 'knowledge.wiki.published',
      page.id,
      audit?.input ?? { baseId: page.baseId, versionId: version.id },
    );
    return { page: updated, jobId: job.id };
  });
  if (!committed) throw new AppError('NOT_FOUND', VERSION_NOT_IN_PAGE);
  await M.enqueueAfterCommit(d.log, { id: committed.jobId });
  await repo.governance.notifyKnowledgeDocumentQuota(d.db, page.baseId);
  return committed.page;
}

export const baseWikiHandlers = {
  wikiPages: M.os.bases.wikiPages.handler(async ({ input, context }) => {
    await M.authBase(context, input.params.id);
    return M.pageOf(await K.listWikiPages(context.db, input.params.id, pageOptions(input.query)), M.withDates);
  }),
  createWikiPage: M.os.bases.createWikiPage.handler(async ({ input, context }) => {
    const base = await M.authBase(context, input.params.id, 'knowledge.content.manage');
    return M.withDates(
      await K.createWikiPage(
        context.db,
        {
          baseId: base.id,
          slug: input.body.slug,
          title: input.body.title,
          ...M.defined({ parentId: input.body.parentId, position: input.body.position }),
        },
        M.auditEntry(M.depsOf(context), 'knowledge.wiki.created', undefined, {
          baseId: base.id,
          slug: input.body.slug,
        }),
      ),
    );
  }),
  wikiGraph: M.os.bases.wikiGraph.handler(async ({ input, context }) => {
    await M.authBase(context, input.params.id);
    const rows = await latestMarkdowns(context.db, input.params.id, GRAPH_LIMIT + 1);
    const vis = rows.slice(0, GRAPH_LIMIT);
    const bySlug = new Map(vis.map((r) => [r.slug.toLowerCase(), r.id]));
    const edges = new Map<string, { from: string; to: string }>();
    for (const r of vis)
      if (r.markdown)
        for (const l of extractLinks(r.markdown)) {
          const to = bySlug.get(l.slug);
          if (to && to !== r.id) edges.set(`${r.id}:${to}`, { from: r.id, to });
        }
    return {
      nodes: vis.map(({ id, slug, title }) => ({ id, slug, title })),
      edges: [...edges.values()],
      truncated: rows.length > GRAPH_LIMIT,
    };
  }),
};

export const wikiHandlers = {
  get: M.os.wiki.get.handler(async ({ input, context }) => {
    const page = await M.authWiki(context, input.params.pageId);
    const versions = requireCursorPage(await K.listWikiVersions(context.db, page.id, pageOptions(input.query)));
    return {
      ...M.withDates(page),
      versions: versions.items.map(M.withCreated),
      nextCursor: versions.nextCursor,
    };
  }),
  update: M.os.wiki.update.handler(async ({ input, context }) => {
    const page = await M.authWiki(context, input.params.pageId, 'knowledge.publish');
    const d = M.depsOf(context);
    const b = input.body;
    const structure = M.defined({ title: b.title, parentId: b.parentId, position: b.position });
    const hasStruct = Object.keys(structure).length > 0;
    const audit = M.auditEntry(d, 'knowledge.wiki.updated', page.id, {
      baseId: page.baseId,
      hasMarkdown: b.markdown !== undefined,
      fields: Object.keys(structure),
    });
    if (b.markdown !== undefined) {
      const [prev] = await context.db
        .select()
        .from(WV)
        .where(eq(WV.pageId, page.id))
        .orderBy(desc(WV.version))
        .limit(1);
      await K.saveWikiDraft(
        context.db,
        page.id,
        {
          markdown: b.markdown,
          sourceChunkIds: prev?.sourceChunkIds ?? [],
          model: 'manual',
          generatedBy: 'manual',
          ...M.defined({ expectedVersion: b.expectedVersion }),
          ...(hasStruct && { structure }),
        },
        audit,
      );
    } else if (hasStruct) {
      await K.updateWikiPageStructure(
        context.db,
        page.id,
        {
          ...structure,
          ...M.defined({ expectedVersionId: b.expectedVersion }),
        },
        audit,
      );
    }
    const updated = await K.getWikiPage(context.db, page.id);
    if (!updated) M.notFound('Wiki 页面');
    return M.withDates(updated);
  }),
  generate: M.os.wiki.generate.handler(async ({ input, context }) => {
    const page = await M.authWiki(context, input.params.pageId, 'knowledge.execute');
    const job = await M.enqueue(
      M.depsOf(context),
      {
        type: 'wiki_generate',
        baseId: page.baseId,
        pageId: page.id,
        ...M.defined({
          instruction: input.body.instruction,
          sourceDocumentIds: input.body.sourceDocumentIds,
        }),
      },
      { baseId: page.baseId, documentId: null },
    );
    return { jobId: job.id };
  }),
  versions: M.os.wiki.versions.handler(async ({ input, context }) => {
    const page = await M.authWiki(context, input.params.pageId);
    return M.pageOf(await K.listWikiVersions(context.db, page.id, pageOptions(input.query)), M.withCreated);
  }),
  links: M.os.wiki.links.handler(async ({ input, context }) => {
    const page = await M.authWiki(context, input.params.pageId);
    const rows = await latestMarkdowns(context.db, page.baseId);
    const bySlug = new Map(rows.map((r) => [r.slug.toLowerCase(), r.id]));
    const cur = rows.find((r) => r.id === page.id);
    return {
      outgoing: (cur?.markdown ? extractLinks(cur.markdown) : []).map((l) => ({
        targetPageId: bySlug.get(l.slug) ?? null,
        anchor: l.anchor,
      })),
      incoming: rows.flatMap((r) =>
        r.id === page.id || !r.markdown
          ? []
          : extractLinks(r.markdown).flatMap((l) =>
              bySlug.get(l.slug) === page.id ? [{ sourcePageId: r.id, anchor: l.anchor }] : [],
            ),
      ),
    };
  }),
  diff: M.os.wiki.diff.handler(async ({ input, context }) => {
    const page = await M.authWiki(context, input.params.pageId);
    const diff = await K.getWikiVersionDiff(context.db, page.id, input.query.fromVersionId, input.query.toVersionId);
    if (!diff) throw new AppError('NOT_FOUND', VERSION_NOT_IN_PAGE);
    return diff;
  }),
  publish: M.os.wiki.publish.handler(async ({ input, context }) =>
    M.withDates(
      await publishWithIndex(
        M.depsOf(context),
        await M.authWiki(context, input.params.pageId, 'knowledge.publish'),
        input.body.versionId,
      ),
    ),
  ),
  rollback: M.os.wiki.rollback.handler(async ({ input, context }) => {
    const page = await M.authWiki(context, input.params.pageId, 'knowledge.publish');
    const d = M.depsOf(context);
    const src = await getVer(context.db, page.id, input.body.versionId);
    if (!src) throw new AppError('NOT_FOUND', VERSION_NOT_IN_PAGE);
    const draft = await K.saveWikiDraft(context.db, page.id, {
      markdown: src.markdown,
      sourceChunkIds: src.sourceChunkIds,
      model: src.model,
      generatedBy: src.generatedBy,
    });
    if (!draft) M.notFound('Wiki 页面');
    await publishWithIndex(d, page, draft.id, {
      action: 'knowledge.wiki.rolled_back',
      input: { baseId: page.baseId, sourceVersionId: src.id, publishedVersionId: draft.id },
    });
    return M.withCreated(draft);
  }),
};
