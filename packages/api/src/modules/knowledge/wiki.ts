import * as C from '@agentport/core';
import { type Database, repo, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import { and, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';

import type { RequestContext as Ctx } from '../../http/context.js';
import { isPgCode } from '../../http/errors.js';
import { pageOptions, requireCursorPage } from '../../http/pagination.js';
import * as M from './common.js';
import { invalidatePendingWikiCount } from './retrieval.js';

const [K, H, WV] = [repo.knowledge, M.os, schema.knowledgeWikiVersions];
const VERSION_NOT_IN_PAGE = '版本不存在或不属于该页面';
const WIKI_LINK_RE = /\[\[([^[\]\n\0]+)\]\]/g;
const INLINE_HTML_RE =
  /<!--[\s\S]*?-->|<!-->|<![A-Za-z][^>]*>|<\?[\s\S]*?\?>|<!\[CDATA\[[\s\S]*?\]\]>|<\/[A-Za-z][A-Za-z0-9-]*\s*>|<[A-Za-z][A-Za-z0-9-]*(?:\s+[A-Za-z_:][A-Za-z0-9_.:-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*\s*\/?>/g;
const GRAPH_LIMIT = 300;

type WikiPageRow = typeof schema.knowledgeWikiPages.$inferSelect;

export function extractLinks(markdown: string) {
  const plain = Bun.markdown.render(
    markdown,
    {
      code: () => '\0',
      codespan: () => '\0',
      html: () => '\0',
      image: () => '\0',
      heading: (c) => `${c}\n`,
      paragraph: (c) => `${c}\n`,
      blockquote: (c) => `${c}\n`,
      list: (c) => `${c}\n`,
      listItem: (c) => `${c}\n`,
      hr: () => '\n',
      link: (c) => `\0${c}\0`,
      strong: (c) => `\0${c}\0`,
      emphasis: (c) => `\0${c}\0`,
    },
    { tables: false, strikethrough: false, autolinks: false, tasklists: false },
  );
  const sanitized = plain.replace(INLINE_HTML_RE, '\0');
  const [links, seen] = [[] as Array<{ slug: string; anchor: string | null }>, new Set<string>()];
  for (const m of sanitized.matchAll(WIKI_LINK_RE)) {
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
  return links;
}

const pageMdSchema = z.object({ id: z.string(), slug: z.string(), title: z.string(), markdown: z.string().nullable() });
const lintPageSchema = pageMdSchema.extend({
  status: S.knowledgeWikiPageStatusSchema,
  parentId: z.string().nullable(),
  position: z.number().int(),
  currentVersionId: z.string().nullable(),
});
const lintSourceSchema = z.object({
  pageId: z.string(),
  documentId: z.string().nullable(),
  versionId: z.string().nullable(),
  stale: z.boolean(),
  docCurrentVersionId: z.string().nullable(),
  docStatus: z.string().nullable(),
});
const ROOT_WIKI_SLUGS = new Set(['overview', 'index', 'home']);
const EMPTY_STUB_MIN_CHARS = 80;

export type WikiLintPageInput = z.infer<typeof lintPageSchema>;
export type WikiLintSourceInput = z.infer<typeof lintSourceSchema>;

export function lintWikiPages(
  pages: readonly WikiLintPageInput[],
  sources: readonly WikiLintSourceInput[],
): S.KnowledgeWikiLintResult {
  const bySlug = new Map(pages.map((p) => [p.slug.toLowerCase(), p]));
  const inbound = new Set<string>();
  const issues: S.KnowledgeWikiLintIssue[] = [];
  const byTitle = new Map<string, WikiLintPageInput[]>();

  for (const page of pages) {
    const md = page.markdown ?? '';
    const seenBroken = new Set<string>();
    for (const link of extractLinks(md)) {
      const target = bySlug.get(link.slug);
      if (target) {
        if (target.id !== page.id) inbound.add(target.id);
      } else if (!seenBroken.has(link.slug)) {
        seenBroken.add(link.slug);
        issues.push({
          pageId: page.id,
          pageSlug: page.slug,
          pageTitle: page.title,
          kind: 'broken_link',
          severity: 'error',
          targetSlug: link.slug,
          message: `页面引用了不存在的 Wiki 链接 [[${link.slug}]]`,
        });
      }
    }
    if (md.trim().length < EMPTY_STUB_MIN_CHARS) {
      issues.push({
        pageId: page.id,
        pageSlug: page.slug,
        pageTitle: page.title,
        kind: 'empty_stub',
        severity: 'info',
        targetSlug: null,
        message: `页面正文不足 ${EMPTY_STUB_MIN_CHARS} 字（当前 ${md.trim().length} 字）`,
      });
    }
    const normTitle = page.title.trim().toLowerCase().replace(/\s+/g, ' ');
    const list = byTitle.get(normTitle) ?? [];
    list.push(page);
    byTitle.set(normTitle, list);
  }

  const sourcesByPage = new Map<string, WikiLintSourceInput[]>();
  for (const src of sources) {
    const list = sourcesByPage.get(src.pageId) ?? [];
    list.push(src);
    sourcesByPage.set(src.pageId, list);
  }

  for (const page of pages) {
    if (page.status === 'published' && !ROOT_WIKI_SLUGS.has(page.slug.toLowerCase()) && !inbound.has(page.id)) {
      issues.push({
        pageId: page.id,
        pageSlug: page.slug,
        pageTitle: page.title,
        kind: 'orphan_page',
        severity: 'warning',
        targetSlug: null,
        message: '已发布页面没有任何入站 [[slug]] 链接（孤立页面）',
      });
    }
    const pageSources = sourcesByPage.get(page.id) ?? [];
    const hasStaleSource = pageSources.some(
      (s) =>
        s.stale ||
        s.documentId === null ||
        s.docStatus === null ||
        s.docStatus === 'disabled' ||
        s.versionId !== s.docCurrentVersionId,
    );
    if (page.status === 'stale' || hasStaleSource) {
      issues.push({
        pageId: page.id,
        pageSlug: page.slug,
        pageTitle: page.title,
        kind: 'stale_page',
        severity: 'warning',
        targetSlug: null,
        message: page.status === 'stale' ? '页面已标记为过期，需要重新生成或审校' : '页面引用的源文档版本已更新或失效',
      });
    }
  }

  for (const group of byTitle.values()) {
    if (group.length <= 1) continue;
    for (const page of group) {
      issues.push({
        pageId: page.id,
        pageSlug: page.slug,
        pageTitle: page.title,
        kind: 'duplicate_title',
        severity: 'warning',
        targetSlug: null,
        message: `存在 ${group.length} 个相同标题「${page.title}」的 Wiki 页面`,
      });
    }
  }

  const count = (kind: S.KnowledgeWikiLintIssue['kind']) => issues.filter((i) => i.kind === kind).length;
  return {
    issues,
    stats: {
      totalPages: pages.length,
      brokenLinks: count('broken_link'),
      orphanPages: count('orphan_page'),
      stalePages: count('stale_page'),
      emptyStubs: count('empty_stub'),
      duplicateTitles: count('duplicate_title'),
    },
  };
}

const loadBaseWikiPages = async (db: Database, baseId: string) =>
  z.array(lintPageSchema).parse(
    await db.execute(sql`
      select p.id, p.slug, p.title, p.status, p.parent_id as "parentId", p.position,
             p.current_version_id as "currentVersionId", coalesce(cv.markdown, lv.markdown) as markdown
      from knowledge_wiki_pages p
      left join knowledge_wiki_versions cv on cv.id = p.current_version_id and cv.page_id = p.id
      left join lateral (
        select wv.markdown from knowledge_wiki_versions wv where wv.page_id = p.id order by wv.version desc limit 1
      ) lv on p.current_version_id is null
      where p.base_id = ${baseId}
      order by p.created_at, p.id`),
  );

const loadBaseWikiSources = async (db: Database, baseId: string) =>
  z.array(lintSourceSchema).parse(
    await db.execute(sql`
      select ws.page_id as "pageId", ws.document_id as "documentId", ws.version_id as "versionId", ws.stale,
             d.current_version_id as "docCurrentVersionId", d.status as "docStatus"
      from knowledge_wiki_sources ws
      join knowledge_wiki_pages p on p.id = ws.page_id
      left join knowledge_documents d on d.id = ws.document_id
      where p.base_id = ${baseId}`),
  );

const latestMarkdowns = async (db: Database, baseId: string, limit?: number) =>
  z.array(pageMdSchema).parse(
    await db.execute(sql`
      select p.id, p.slug, p.title, v.markdown from knowledge_wiki_pages p
      left join lateral (select wv.markdown from knowledge_wiki_versions wv where wv.page_id = p.id order by wv.version desc limit 1) v on true
      where p.base_id = ${baseId} order by p.created_at, p.id ${limit === undefined ? sql`` : sql`limit ${limit}`}`),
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
  c: Ctx,
  page: WikiPageRow,
  versionId: string,
  audit?: { action: string; input?: unknown },
) {
  const version = (await getVer(c.db, page.id, versionId)) ?? C.fail('NOT_FOUND', VERSION_NOT_IN_PAGE);
  const data = Buffer.from(version.markdown, 'utf8');
  const [sha, filename, D] = [
    await M.storeBlob(c.config.KNOWLEDGE_DIR, data),
    `${page.slug}.md`,
    schema.knowledgeDocuments,
  ];
  const runTx = () =>
    c.db.transaction(async (tx) => {
      await M.lockBaseForQuotaTx(tx, page.baseId);
      const updated = await K.publishWikiVersionTx(tx, page.id, version.id);
      if (!updated) return null;
      const [existing] = await tx
        .select()
        .from(D)
        .where(
          and(eq(D.baseId, page.baseId), eq(D.contentKind, 'wiki'), sql`${D.metadata} ->> 'wikiPageId' = ${page.id}`),
        )
        .limit(1)
        .for('update');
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
          title: updated.title,
          sourceType: 'manual',
          mimeType: 'text/markdown',
          sizeBytes: data.length,
          contentKind: 'wiki',
          metadata,
        });
      }
      const payload = {
        type: 'ingest' as const,
        documentId: doc.id,
        publish: 'automatic' as const,
        input: {
          blobSha256: sha,
          filename,
          mimeType: 'text/markdown',
          expectedCurrentVersionId: doc.currentVersionId,
        },
        versionMetadata: { wikiPageId: page.id, wikiVersionId: version.id },
      };
      const job = await M.createJob(tx, payload, page.baseId, doc.id);
      await M.writeAuditTx(
        tx,
        c,
        audit?.action ?? 'knowledge.wiki.published',
        page.id,
        audit?.input ?? { baseId: page.baseId, versionId: version.id },
      );
      return { page: updated, jobId: job.id };
    });
  let res: Awaited<ReturnType<typeof runTx>>;
  try {
    res = await runTx();
  } catch (err) {
    if (!isPgCode(err, '23505')) throw err;
    res = await runTx();
  }
  const committed = res ?? C.fail('NOT_FOUND', VERSION_NOT_IN_PAGE);
  invalidatePendingWikiCount(c.db, page.baseId);
  await M.enqueueAfterCommit(c.log, { id: committed.jobId });
  await repo.governance.notifyKnowledgeDocumentQuota(c.db, page.baseId);
  return committed.page;
}

export const baseWikiHandlers = {
  wikiPages: H.bases.wikiPages.handler(async ({ input: { params, query }, context: c }) => {
    await M.authBase(c, params.id);
    return requireCursorPage(await K.listWikiPages(c.db, params.id, pageOptions(query)));
  }),
  createWikiPage: H.bases.createWikiPage.handler(async ({ input: { params, body: b }, context: c }) => {
    const base = await M.authBase(c, params.id, 'knowledge.content.manage');
    const row = {
      baseId: base.id,
      slug: b.slug,
      title: b.title,
      ...M.defined({ parentId: b.parentId, position: b.position }),
    };
    return K.createWikiPage(
      c.db,
      row,
      M.auditEntry(c, 'knowledge.wiki.created', undefined, { baseId: base.id, slug: b.slug }),
    );
  }),
  wikiGraph: H.bases.wikiGraph.handler(async ({ input: { params }, context: c }) => {
    await M.authBase(c, params.id);
    const rows = await latestMarkdowns(c.db, params.id, GRAPH_LIMIT + 1);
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
  get: H.wiki.get.handler(async ({ input: { params, query }, context: c }) => {
    const page = await M.authWiki(c, params.pageId);
    const versions = requireCursorPage(await K.listWikiVersions(c.db, page.id, pageOptions(query)));
    return { ...page, versions: versions.items, nextCursor: versions.nextCursor };
  }),
  update: H.wiki.update.handler(async ({ input: { params, body: b }, context: c }) => {
    const page = await M.authWiki(c, params.pageId, 'knowledge.publish');
    const structure = M.defined({ title: b.title, parentId: b.parentId, position: b.position });
    const hasStruct = Object.keys(structure).length > 0;
    const audit = M.auditEntry(c, 'knowledge.wiki.updated', page.id, {
      baseId: page.baseId,
      hasMarkdown: b.markdown !== undefined,
      fields: Object.keys(structure),
    });
    if (b.markdown !== undefined) {
      const [prev] = await c.db.select().from(WV).where(eq(WV.pageId, page.id)).orderBy(desc(WV.version)).limit(1);
      const draft = {
        markdown: b.markdown,
        sourceChunkIds: prev?.sourceChunkIds ?? [],
        model: 'manual',
        generatedBy: 'manual' as const,
        ...M.defined({ expectedVersion: b.expectedVersion }),
        ...(hasStruct && { structure }),
      };
      await K.saveWikiDraft(c.db, page.id, draft, audit);
    } else if (hasStruct)
      await K.updateWikiPageStructure(
        c.db,
        page.id,
        { ...structure, ...M.defined({ expectedVersionId: b.expectedVersion }) },
        audit,
      );
    return (await K.getWikiPage(c.db, page.id)) ?? M.notFound('Wiki 页面');
  }),
  generate: H.wiki.generate.handler(async ({ input: { params, body: b }, context: c }) => {
    const page = await M.authWiki(c, params.pageId, 'knowledge.execute');
    const payload = {
      type: 'wiki_generate' as const,
      baseId: page.baseId,
      pageId: page.id,
      ...M.defined({ instruction: b.instruction, sourceDocumentIds: b.sourceDocumentIds }),
    };
    return { jobId: (await M.enqueue(c, payload, page.baseId, null)).id };
  }),
  versions: H.wiki.versions.handler(async ({ input: { params, query }, context: c }) =>
    requireCursorPage(await K.listWikiVersions(c.db, (await M.authWiki(c, params.pageId)).id, pageOptions(query))),
  ),
  links: H.wiki.links.handler(async ({ input: { params }, context: c }) => {
    const page = await M.authWiki(c, params.pageId);
    const rows = await latestMarkdowns(c.db, page.baseId);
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
  diff: H.wiki.diff.handler(async ({ input: { params, query }, context: c }) => {
    const page = await M.authWiki(c, params.pageId);
    return (
      (await K.getWikiVersionDiff(c.db, page.id, query.fromVersionId, query.toVersionId)) ??
      C.fail('NOT_FOUND', VERSION_NOT_IN_PAGE)
    );
  }),
  publish: H.wiki.publish.handler(async ({ input: { params, body }, context: c }) =>
    publishWithIndex(c, await M.authWiki(c, params.pageId, 'knowledge.publish'), body.versionId),
  ),
  rollback: H.wiki.rollback.handler(async ({ input: { params, body }, context: c }) => {
    const page = await M.authWiki(c, params.pageId, 'knowledge.publish');
    const src = (await getVer(c.db, page.id, body.versionId)) ?? C.fail('NOT_FOUND', VERSION_NOT_IN_PAGE);
    const { markdown, sourceChunkIds, model, generatedBy } = src;
    const draft =
      (await K.saveWikiDraft(c.db, page.id, { markdown, sourceChunkIds, model, generatedBy })) ??
      M.notFound('Wiki 页面');
    await publishWithIndex(c, page, draft.id, {
      action: 'knowledge.wiki.rolled_back',
      input: { baseId: page.baseId, sourceVersionId: src.id, publishedVersionId: draft.id },
    });
    return draft;
  }),
  lint: H.wiki.lint.handler(async ({ input: { params }, context: c }) => {
    const base = await M.authBase(c, params.baseId);
    const [pages, sources] = await Promise.all([loadBaseWikiPages(c.db, base.id), loadBaseWikiSources(c.db, base.id)]);
    return lintWikiPages(pages, sources);
  }),
  rebuildLinks: H.wiki.rebuildLinks.handler(async ({ input: { params }, context: c }) => {
    const base = await M.authBase(c, params.baseId, 'knowledge.content.manage');
    const D = schema.knowledgeDocuments;
    const [pages, shadowDocs] = await Promise.all([
      loadBaseWikiPages(c.db, base.id),
      c.db
        .select({ id: D.id, metadata: D.metadata })
        .from(D)
        .where(and(eq(D.baseId, base.id), eq(D.contentKind, 'wiki'))),
    ]);
    const bySlug = new Map(pages.map((p) => [p.slug.toLowerCase(), p.id]));
    const shadowByPageId = new Map<string, { id: string; metadata: Record<string, unknown> }>();
    for (const d of shadowDocs) {
      if (typeof d.metadata.wikiPageId === 'string') shadowByPageId.set(d.metadata.wikiPageId, d);
    }

    const rebuiltAt = new Date().toISOString();
    let updatedPages = 0;
    let totalLinks = 0;
    let brokenLinks = 0;
    const shadowUpdates: Array<{ docId: string; metadata: Record<string, unknown> }> = [];
    const draftTouchIds: Array<{ pageId: string; position: number }> = [];

    for (const page of pages) {
      if (page.markdown === null) continue;
      const extracted = extractLinks(page.markdown);
      const outgoing = extracted.map((l) => ({
        targetPageId: bySlug.get(l.slug) ?? null,
        slug: l.slug,
        anchor: l.anchor,
      }));
      const broken = outgoing.filter((l) => l.targetPageId === null).map((l) => l.slug);
      totalLinks += outgoing.length;
      brokenLinks += broken.length;
      updatedPages += 1;

      const shadow = shadowByPageId.get(page.id);
      if (shadow) {
        shadowUpdates.push({
          docId: shadow.id,
          metadata: { ...shadow.metadata, wikiLinks: { outgoing, broken, rebuiltAt } },
        });
      } else {
        draftTouchIds.push({ pageId: page.id, position: page.position });
      }
    }

    for (const item of draftTouchIds) {
      await K.updateWikiPageStructure(c.db, item.pageId, { position: item.position });
    }
    await c.db.transaction(async (tx) => {
      for (const upd of shadowUpdates) {
        await K.updateDocument(tx, upd.docId, { metadata: upd.metadata });
      }
      await M.writeAuditTx(tx, c, 'knowledge.wiki.links_rebuilt', base.id, {
        updatedPages,
        totalLinks,
        brokenLinks,
      });
    });

    return { updatedPages, totalLinks, brokenLinks };
  }),
};
