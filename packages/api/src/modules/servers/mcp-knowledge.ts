import { createConcurrencyLimit, KNOWLEDGE_BASE_DISABLED_MESSAGE } from '@agentport/core';
import { type Database, repo, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import type { McpServer } from '@modelcontextprotocol/server';
import { and, desc, eq, inArray, lt, or, type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';

import { requireResource, resourceAccessFilter } from '../../http/access.js';
import type { AuthenticatedApiToken } from '../../http/api-token.js';
import type { RequestContext } from '../../http/context.js';
import { searchKnowledge } from '../knowledge/retrieval.js';
import * as M from '../mcp-kit.js';

const K = repo.knowledge;
const B = schema.knowledgeBases;
const MAX_BASES_LIST = 100;
const MAX_MULTI_SEARCH_BASES = 20;
const MULTI_BASE_CONCURRENCY = 6;

export interface PlatformKnowledgeMcpAuth {
  isPlatformToken: boolean;
  tok?: AuthenticatedApiToken | undefined;
}

export function resolveExternalSearchForBase(
  settings: Pick<S.KnowledgeBaseSettings, 'retrievalDefaults'> | undefined,
  query: S.ExternalKnowledgeSearchInput,
) {
  const d = settings?.retrievalDefaults;
  return {
    q: query.query,
    limit: query.topK ?? d?.topK ?? 10,
    kinds: query.kinds ?? d?.kinds ?? (['document', 'faq', 'wiki'] as const),
    rerank: query.rerank ?? d?.rerank ?? true,
    minVectorScore: query.minVectorScore ?? d?.minVectorScore ?? 0.3,
    onlyRecommended: query.onlyRecommended ?? d?.onlyRecommended ?? false,
    faqPriority: query.faqPriority ?? d?.faqPriority ?? false,
    faqDirectAnswerThreshold: query.faqDirectAnswerThreshold ?? d?.faqDirectAnswerThreshold ?? 0.9,
    folders: [] as string[],
    tags: [] as string[],
    diagnostics: false as const,
  };
}

export async function listScopedKnowledgeBases(
  db: Database,
  opts: {
    access: S.ResourceAccessFilter | null;
    allowedKnowledgeBaseIds: readonly string[] | null;
    activeOnly?: boolean;
    requestedIds?: readonly string[];
    limit: number;
    cursor?: string;
  },
) {
  if (opts.allowedKnowledgeBaseIds !== null && opts.allowedKnowledgeBaseIds.length === 0) {
    return { items: [], nextCursor: null };
  }
  const where: SQL[] = [];
  if (opts.access) {
    const scopeSql = repo.access.resourceScopeWhere(opts.access, B.id, B.ownerBusinessId);
    if (scopeSql) where.push(scopeSql);
  }
  if (opts.allowedKnowledgeBaseIds !== null) where.push(inArray(B.id, [...opts.allowedKnowledgeBaseIds]));
  if (opts.activeOnly) where.push(eq(B.status, 'active'));
  if (opts.requestedIds?.length) where.push(inArray(B.id, [...opts.requestedIds]));

  if (opts.cursor !== undefined) {
    if (opts.cursor.includes('\u0000')) return null;
    const [anchor] = await db
      .select({ id: B.id, createdAt: B.createdAt })
      .from(B)
      .where(and(...where, eq(B.id, opts.cursor)))
      .limit(1);
    if (!anchor) return null;
    const bound = or(lt(B.createdAt, anchor.createdAt), and(eq(B.createdAt, anchor.createdAt), lt(B.id, anchor.id)));
    if (bound) where.push(bound);
  }

  const rows = await db
    .select({
      id: B.id,
      slug: B.slug,
      name: B.name,
      description: B.description,
      status: B.status,
      settings: B.settings,
      updatedAt: B.updatedAt,
    })
    .from(B)
    .where(where.length ? and(...where) : undefined)
    .orderBy(desc(B.createdAt), desc(B.id))
    .limit(opts.limit + 1);

  const items = rows.slice(0, opts.limit);
  const nextCursor = rows.length > opts.limit ? (items.at(-1)?.id ?? null) : null;
  return { items, nextCursor };
}

export async function searchMultipleBases(
  db: Database,
  bases: ReadonlyArray<{ id: string; name: string; settings?: S.KnowledgeBaseSettings }>,
  query: S.ExternalKnowledgeSearchInput,
  opts: { secretKey: string; signal?: AbortSignal | undefined },
): Promise<S.MultiBaseSearchResult> {
  if (bases.length === 0) return { degraded: false, hits: [], warnings: [] };
  const limit = createConcurrencyLimit(MULTI_BASE_CONCURRENCY);
  const perBaseResults = await Promise.all(
    bases.map((base) =>
      limit(async () => {
        try {
          const res = await searchKnowledge(db, base.id, resolveExternalSearchForBase(base.settings, query), {
            secretKey: opts.secretKey,
            ...(opts.signal !== undefined && { signal: opts.signal }),
          });
          return { base, res, error: null as string | null };
        } catch (err) {
          return { base, res: null, error: S.errorText(err) };
        }
      }),
    ),
  );

  let degraded = false;
  const warnings: S.KnowledgeSearchWarning[] = [];
  const seenWarnings = new Set<string>();
  const pushWarning = (w: S.KnowledgeSearchWarning) => {
    const key = `${w.code}:${w.message}`;
    if (seenWarnings.has(key)) return;
    seenWarnings.add(key);
    warnings.push(w);
  };

  const scoreKinds = new Set<string>();
  for (const entry of perBaseResults) {
    if (!entry.res) continue;
    for (const hit of entry.res.hits) scoreKinds.add(hit.scoreKind);
  }
  const mixedScoreKinds = scoreKinds.size > 1;
  const allHits: S.MultiBaseSearchHit[] = [];

  for (const entry of perBaseResults) {
    if (!entry.res) {
      degraded = true;
      pushWarning({
        code: 'embedding_unavailable',
        message: `知识库「${entry.base.name}」检索失败：${entry.error ?? '未知错误'}`,
      });
      continue;
    }
    if (entry.res.degraded) degraded = true;
    for (const w of entry.res.warnings) pushWarning({ code: w.code, message: `[${entry.base.name}] ${w.message}` });
    for (const [rankIdx, hit] of entry.res.hits.entries()) {
      const normalizedScore = mixedScoreKinds ? Number((1 / (61 + rankIdx)).toFixed(6)) : hit.score;
      allHits.push({
        baseId: entry.base.id,
        baseName: entry.base.name,
        documentId: hit.documentId,
        documentTitle: hit.title,
        chunkId: hit.chunkId,
        content: hit.quote,
        score: normalizedScore,
        locator: hit.locator,
        kind: hit.target.kind,
      });
    }
  }

  allHits.sort((a, b) => b.score - a.score || a.baseId.localeCompare(b.baseId) || a.chunkId.localeCompare(b.chunkId));
  return {
    degraded,
    hits: allHits.slice(0, query.topK ?? 10),
    warnings,
  };
}

const listBasesInput = z.object({
  limit: z.number().int().min(1).max(MAX_BASES_LIST).default(50),
});

const searchInput = z.object({
  baseId: z.string().optional().describe('Optional knowledge base ID; omit to search across all allowed active bases.'),
  query: z.string().trim().min(1).max(500),
  topK: z.number().int().min(1).max(50).optional(),
  kinds: z.array(S.knowledgeTargetKindSchema).min(1).optional(),
  rerank: z.boolean().optional(),
  minVectorScore: z.number().min(-1).max(1).optional(),
});

const readInput = z.object({
  baseId: z.string().min(1),
  kind: S.knowledgeTargetKindSchema.default('document'),
  id: z.string().min(1),
  offset: z.number().int().nonnegative().default(0),
  limit: z.number().int().min(1).max(50_000).default(12_000),
});

const listDocumentsInput = z.object({
  baseId: z.string().min(1),
  q: z.string().max(200).optional(),
  status: S.knowledgeDocumentStatusSchema.optional(),
  limit: z.number().int().min(1).max(100).default(30),
  cursor: z.string().optional(),
});

function paginateChars(text: string, offset: number, limit: number) {
  const chars = Array.from(text);
  const start = Math.min(offset, chars.length);
  const end = Math.min(start + limit, chars.length);
  return {
    markdown: chars.slice(start, end).join(''),
    offset: start,
    nextOffset: end < chars.length ? end : null,
    totalCharacters: chars.length,
  };
}

async function resolveAllowedBase(ctx: RequestContext, auth: PlatformKnowledgeMcpAuth, baseId: string) {
  if (!S.isTypeId('knowledgeBase', baseId)) throw new M.ToolCallError('INVALID_INPUT', '无效的知识库 ID');
  const allowedIds = auth.tok?.allowedKnowledgeBaseIds ?? null;
  if (allowedIds !== null && !allowedIds.includes(baseId)) {
    throw new M.ToolCallError('FORBIDDEN', 'API token 未授权访问该知识库');
  }
  const base = await K.getBase(ctx.db, baseId);
  if (!base) throw new M.ToolCallError('NOT_FOUND', '知识库不存在', 'knowledge_base');
  if (!auth.isPlatformToken) {
    try {
      await requireResource(ctx, base, 'knowledge.read', 'knowledge_base', 'read', '知识库不存在');
    } catch {
      throw new M.ToolCallError('NOT_FOUND', '知识库不存在或无权访问', 'knowledge_base');
    }
  }
  return base;
}

async function getAccessScope(ctx: RequestContext, auth: PlatformKnowledgeMcpAuth) {
  return auth.isPlatformToken ? null : resourceAccessFilter(ctx, 'knowledge.read', 'knowledge_base', 'read');
}

export function registerPlatformKnowledgeMcpTools(
  server: McpServer,
  ctx: RequestContext,
  auth: PlatformKnowledgeMcpAuth,
): void {
  const allowedIds = auth.tok?.allowedKnowledgeBaseIds ?? null;

  M.registerMcpTool(
    server,
    'knowledge_list_bases',
    'List accessible knowledge bases that this token can query.',
    listBasesInput,
    (args) =>
      M.guardTool(async () => {
        const parsed = listBasesInput.parse(args);
        const access = await getAccessScope(ctx, auth);
        const page = await listScopedKnowledgeBases(ctx.db, {
          access,
          allowedKnowledgeBaseIds: allowedIds,
          activeOnly: true,
          limit: parsed.limit,
        });
        const bases = (page?.items ?? []).map(({ id, slug, name, description, status, updatedAt }) => ({
          id,
          slug,
          name,
          description,
          status,
          updatedAt,
        }));
        return M.jsonContent({ bases });
      }),
  );

  M.registerMcpTool(
    server,
    'knowledge_search',
    'Search one knowledge base (when baseId is specified) or across all accessible active knowledge bases.',
    searchInput,
    (args, rCtx) =>
      M.guardTool(async () => {
        const parsed = searchInput.parse(args);
        const searchOpts: S.ExternalKnowledgeSearchInput = {
          query: parsed.query,
          ...(parsed.topK !== undefined && { topK: parsed.topK }),
          ...(parsed.kinds !== undefined && { kinds: parsed.kinds }),
          ...(parsed.rerank !== undefined && { rerank: parsed.rerank }),
          ...(parsed.minVectorScore !== undefined && { minVectorScore: parsed.minVectorScore }),
        };
        if (parsed.baseId !== undefined) {
          const base = await resolveAllowedBase(ctx, auth, parsed.baseId);
          if (base.status !== 'active') throw new M.ToolCallError('BASE_DISABLED', KNOWLEDGE_BASE_DISABLED_MESSAGE);
          const result = await searchKnowledge(
            ctx.db,
            base.id,
            resolveExternalSearchForBase(base.settings, searchOpts),
            {
              secretKey: ctx.config.APP_SECRET_KEY,
              signal: rCtx.mcpReq.signal,
            },
          );
          return M.jsonContent({
            baseId: base.id,
            baseName: base.name,
            hits: result.hits,
            degraded: result.degraded,
            warnings: result.warnings,
            directAnswer: result.directAnswer,
          });
        }
        const access = await getAccessScope(ctx, auth);
        const page = await listScopedKnowledgeBases(ctx.db, {
          access,
          allowedKnowledgeBaseIds: allowedIds,
          activeOnly: true,
          limit: MAX_MULTI_SEARCH_BASES,
        });
        const result = await searchMultipleBases(ctx.db, page?.items ?? [], searchOpts, {
          secretKey: ctx.config.APP_SECRET_KEY,
          signal: rCtx.mcpReq.signal,
        });
        return M.jsonContent(result);
      }),
  );

  M.registerMcpTool(
    server,
    'knowledge_read',
    'Read the current readable markdown content of a document, FAQ, or published wiki page from an accessible knowledge base.',
    readInput,
    (args) =>
      M.guardTool(async () => {
        const parsed = readInput.parse(args);
        const base = await resolveAllowedBase(ctx, auth, parsed.baseId);
        if (base.status !== 'active') throw new M.ToolCallError('BASE_DISABLED', KNOWLEDGE_BASE_DISABLED_MESSAGE);

        if (parsed.kind === 'wiki') {
          const r = await K.getReadableWikiPage(ctx.db, base.id, parsed.id);
          if (!r || !r.page.currentVersionId || r.version.id !== r.page.currentVersionId) {
            throw new M.ToolCallError('NOT_FOUND', 'Wiki 页面不存在或不可读', 'wiki_page');
          }
          return M.jsonContent({
            baseId: base.id,
            target: { kind: 'wiki', id: r.page.id },
            versionId: r.page.currentVersionId,
            title: r.page.title,
            ...paginateChars(r.version.markdown, parsed.offset, parsed.limit),
          });
        }

        const doc = await K.getReadableDocument(ctx.db, base.id, parsed.id);
        if (!doc || !doc.currentVersionId || doc.contentKind !== parsed.kind) {
          throw new M.ToolCallError('NOT_FOUND', '文档不存在或尚未就绪', 'document');
        }
        if (parsed.kind === 'faq') {
          const faq = (await K.getVersion(ctx.db, doc.currentVersionId))?.faq ?? null;
          if (!faq) throw new M.ToolCallError('NOT_FOUND', 'FAQ 正文不存在', 'document');
          const md = `${faq.question}\n\n${faq.answers.join('\n\n')}`;
          return M.jsonContent({
            baseId: base.id,
            target: { kind: 'faq', id: doc.id },
            versionId: doc.currentVersionId,
            title: doc.title,
            ...paginateChars(md, parsed.offset, parsed.limit),
          });
        }

        const rows = (await ctx.db.execute(
          sql`select content from knowledge_chunks where version_id = ${doc.currentVersionId} and enabled and index_role = 'leaf' order by ordinal, id`,
        )) as Array<{ content: string }>;
        const md = rows.map((r) => r.content).join('\n\n');
        return M.jsonContent({
          baseId: base.id,
          target: { kind: 'document', id: doc.id },
          versionId: doc.currentVersionId,
          title: doc.title,
          ...paginateChars(md, parsed.offset, parsed.limit),
        });
      }),
  );

  M.registerMcpTool(
    server,
    'knowledge_list_documents',
    'List documents in an accessible knowledge base.',
    listDocumentsInput,
    (args) =>
      M.guardTool(async () => {
        const parsed = listDocumentsInput.parse(args);
        const base = await resolveAllowedBase(ctx, auth, parsed.baseId);
        const page = await K.listDocuments(ctx.db, {
          baseId: base.id,
          limit: parsed.limit,
          ...(parsed.cursor !== undefined && { cursor: parsed.cursor }),
          ...(parsed.q !== undefined && parsed.q.trim() !== '' && { q: parsed.q.trim() }),
          ...(parsed.status !== undefined && { status: parsed.status }),
        });
        if (!page) throw new M.ToolCallError('INVALID_INPUT', '游标无效');
        const tags = await K.getDocumentTagNames(
          ctx.db,
          page.items.map((d) => d.id),
        );
        return M.jsonContent({
          items: page.items.map((d) => ({
            id: d.id,
            baseId: d.baseId,
            folderId: d.folderId,
            title: d.title,
            contentKind: d.contentKind,
            status: d.status,
            tags: tags.get(d.id) ?? [],
            updatedAt: d.updatedAt.toISOString(),
          })),
          nextCursor: page.nextCursor,
        });
      }),
  );
}
