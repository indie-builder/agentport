import { readFile } from 'node:fs/promises';
import * as core from '@agentport/core';
import { type Database, isCanonicalTimestamp, repo } from '@agentport/db';
import * as sp from '@agentport/shared';
import type { CallToolResult, McpHttpHandler } from '@modelcontextprotocol/server';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { toolError } from '../../lib/mcp.js';
import { QUOTE_LIMIT, searchKnowledge } from './retrieval.js';

export interface KnowledgeServerInput {
  db: Database;
  baseId: string;
  serverId: string;
  runId: string;
  secretKey: string;
  knowledgeDir: string;
  signal?: AbortSignal | undefined;
}

class KnowledgeMcpError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function kerr(code: string, msg: string): never {
  throw new KnowledgeMcpError(code, msg);
}

const rk = repo.knowledge;
const VISUAL_MIMES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
const baseIdArg = z.object({
  baseId: z
    .string()
    .optional()
    .describe('Must be the bound knowledge base ID; other bases are rejected.'),
});
const searchSchema = sp.knowledgeSearchQuerySchema
  .omit({ diagnostics: true })
  .extend(baseIdArg.shape);
const readSchema = sp.knowledgeReadInputSchema.extend(baseIdArg.shape);
const listSchema = sp.knowledgeListInputSchema.extend(baseIdArg.shape);
const readImgSchema = sp.knowledgeReadImageInputSchema.extend(baseIdArg.shape);
const jsonResult = (value: object): CallToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(value) }],
});

function currentVersionOf(
  target: sp.KnowledgeTarget,
  current: string | null,
  expected?: string,
): string {
  if (current === null)
    kerr(
      target.kind === 'wiki' ? 'WIKI_NOT_FOUND' : 'DOCUMENT_NOT_FOUND',
      target.kind === 'wiki' ? 'Wiki 页面没有可读的线上版本' : '文档不存在或尚未就绪',
    );
  if (expected !== undefined && expected !== current)
    kerr('VERSION_NOT_CURRENT', '只能读取当前有效版本');
  return current;
}

function citationOf(
  meta: { target: sp.KnowledgeTarget; versionId: string; title: string; sourceUrl: string | null },
  chunk: {
    id: string;
    content: string;
    heading: string | null;
    pageFrom: number | null;
    pageTo: number | null;
    locator: sp.KnowledgeSearchHit['locator'];
    metadata?: Record<string, unknown>;
  },
): sp.KnowledgeSearchHit {
  const parsed = chunk.metadata
    ? sp.knowledgeImageChunkMetadataSchema.safeParse(chunk.metadata)
    : null;
  return {
    chunkId: chunk.id,
    documentId: meta.target.id,
    versionId: meta.versionId,
    target: meta.target,
    targetVersionId: meta.versionId,
    title: meta.title,
    heading: chunk.heading,
    quote: Array.from(chunk.content).slice(0, QUOTE_LIMIT).join(''),
    pageFrom: chunk.pageFrom,
    pageTo: chunk.pageTo,
    locator: chunk.locator,
    parentContent: null,
    sourceUrl: meta.sourceUrl,
    score: 0,
    scoreKind: 'rrf',
    scores: { keyword: null, vector: null, rrf: 0, rerank: null },
    image: parsed?.success ? parsed.data.image : null,
    faq: null,
  };
}

/** offset 是 Unicode code point 下标，不能用 UTF-16 的 String.slice 直接切。 */
function paginate(text: string, offset: number, limit: number) {
  const chars = Array.from(text);
  const total = chars.length;
  const start = Math.min(offset, total);
  const end = Math.min(start + limit, total);
  return {
    markdown: chars.slice(start, end).join(''),
    offset: start,
    nextOffset: end < total ? end : null,
    totalCharacters: total,
  };
}

const plainCite = (
  meta: { target: sp.KnowledgeTarget; versionId: string; title: string; sourceUrl: string | null },
  id: string,
  content: string,
  heading: string | null = null,
) => [citationOf(meta, { id, content, heading, pageFrom: null, pageTo: null, locator: null })];

async function readKnowledgeTarget(
  { db, baseId }: KnowledgeServerInput,
  { target, versionId, offset, limit }: sp.KnowledgeReadInput,
): Promise<sp.KnowledgeReadResult> {
  if (target.kind === 'wiki') {
    const readable = await rk.getReadableWikiPage(db, baseId, target.id);
    if (!readable) kerr('WIKI_NOT_FOUND', 'Wiki 页面不存在或不可读');
    const { page, version } = readable;
    const current = currentVersionOf(target, page.currentVersionId, versionId);
    if (version.id !== current) kerr('WIKI_NOT_FOUND', 'Wiki 线上正文不存在');
    const meta = { target, versionId: current, title: page.title, sourceUrl: null };
    return {
      ...meta,
      ...paginate(version.markdown, offset, limit),
      citations: plainCite(meta, `wiki:${page.id}:${current}`, version.markdown),
    };
  }

  const doc = await rk.getReadableDocument(db, baseId, target.id);
  if (!doc || doc.contentKind !== (target.kind === 'faq' ? 'faq' : 'document'))
    kerr('DOCUMENT_NOT_FOUND', '文档不存在或不可读');
  const current = currentVersionOf(target, doc.currentVersionId, versionId);
  const meta = { target, versionId: current, title: doc.title, sourceUrl: doc.sourceUrl };

  if (target.kind === 'faq') {
    const faq = (await rk.getVersion(db, current))?.faq ?? null;
    if (!faq) kerr('DOCUMENT_NOT_FOUND', 'FAQ 发布版正文不存在');
    const md = `${faq.question}\n\n${faq.answers.join('\n\n')}`;
    return {
      ...meta,
      ...paginate(md, offset, limit),
      citations: plainCite(meta, `faq:${doc.id}:${current}`, md, faq.question),
    };
  }

  const chunks = await db.execute<{
    id: string;
    content: string;
    heading: string | null;
    page_from: number | null;
    page_to: number | null;
    locator: sp.KnowledgeSearchHit['locator'];
    metadata: Record<string, unknown>;
  }>(sql`
    select id, content, heading, page_from, page_to, locator, metadata from knowledge_chunks
    where version_id = ${current} and enabled and coalesce(index_role, 'leaf') = 'leaf' order by ordinal, id
  `);
  let markdown = '';
  let codePoints = 0;
  const ranges: Array<{ chunk: Parameters<typeof citationOf>[1]; start: number; end: number }> = [];
  for (const r of chunks) {
    const sep = markdown.length === 0 ? '' : '\n\n';
    const start = codePoints + Array.from(sep).length;
    markdown += sep + r.content;
    const len = Array.from(r.content).length;
    const chunk = {
      id: r.id,
      content: r.content,
      heading: r.heading,
      pageFrom: r.page_from,
      pageTo: r.page_to,
      locator: r.locator,
      metadata: r.metadata,
    };
    ranges.push({ chunk, start, end: start + len });
    codePoints = start + len;
  }
  const page = paginate(markdown, offset, limit);
  const end = page.offset + Array.from(page.markdown).length;
  return {
    ...meta,
    ...page,
    citations: ranges
      .filter((r) => r.start < end && r.end > page.offset)
      .map((r) => citationOf(meta, r.chunk)),
  };
}

type ListCursor = { updatedAt: string; id: string; kind: sp.KnowledgeTarget['kind'] };
const cursorTimeSql = (alias: string) =>
  sql`to_char(${sql.raw(alias)}.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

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
    const c = parsed as Partial<ListCursor>;
    if (
      typeof c.updatedAt === 'string' &&
      isCanonicalTimestamp(c.updatedAt) &&
      typeof c.id === 'string' &&
      c.id !== '' &&
      !c.id.includes('\u0000') &&
      (c.kind === 'document' || c.kind === 'faq' || c.kind === 'wiki')
    )
      return c as ListCursor;
  }
  kerr('INVALID_INPUT', core.INVALID_CURSOR_MESSAGE);
}

async function listReadable(
  db: Database,
  baseId: string,
  input: sp.KnowledgeListInput,
): Promise<sp.KnowledgeListResult> {
  const cursor = decodeCursor(input.cursor);
  const limit = input.limit;
  const parts = [];
  const docKinds = input.kinds.filter((k) => k !== 'wiki');
  if (docKinds.length > 0) {
    parts.push(sql`select d.id, d.title, d.folder_id, d.updated_at, ${cursorTimeSql('d')} as cursor_updated_at, d.content_kind as kind, d.current_version_id as version_id
      from knowledge_documents d where d.base_id = ${baseId} and ${rk.readableDocumentSql('d')}
        and d.content_kind = any(array[${sql.join(
          docKinds.map((k) => sql`${k}`),
          sql`, `,
        )}]::text[])`);
  }
  if (input.kinds.includes('wiki')) {
    parts.push(sql`select p.id, p.title, null::text as folder_id, p.updated_at, ${cursorTimeSql('p')} as cursor_updated_at, 'wiki'::text as kind, p.current_version_id as version_id
      from knowledge_wiki_pages p where ${rk.readableWikiPageSql('p', baseId)}`);
  }
  const union = sql.join(parts, sql` union all `);
  if (cursor !== null) {
    const [anchor] = await db.execute<{ id: string }>(
      sql`select id from (${union}) items where id = ${cursor.id} and kind = ${cursor.kind} limit 1`,
    );
    if (!anchor) kerr('INVALID_INPUT', core.INVALID_CURSOR_MESSAGE);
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
    kind: sp.KnowledgeTarget['kind'];
    version_id: string;
  }>(sql`
    with items as (${union})
    select id, title, folder_id, updated_at, cursor_updated_at, kind, version_id from items ${after} order by updated_at desc, id desc, kind desc limit ${limit + 1}
  `);
  const rows = result.slice(0, limit);
  const tags = await rk.getDocumentTagNames(
    db,
    rows.filter((r) => r.kind !== 'wiki').map((r) => r.id),
  );
  const last = rows.at(-1);
  return {
    items: rows.map((r) => ({
      target: { kind: r.kind, id: r.id },
      versionId: r.version_id,
      title: r.title,
      folderId: r.folder_id,
      tags: r.kind === 'wiki' ? [] : (tags.get(r.id) ?? []),
      updatedAt:
        r.updated_at instanceof Date
          ? r.updated_at.toISOString()
          : new Date(r.updated_at).toISOString(),
    })),
    nextCursor:
      result.length > limit && last
        ? Buffer.from(
            JSON.stringify({ updatedAt: last.cursor_updated_at, id: last.id, kind: last.kind }),
          ).toString('base64url')
        : null,
  };
}

async function readKnowledgeImage(
  input: KnowledgeServerInput,
  args: sp.KnowledgeReadImageInput,
): Promise<{ result: sp.KnowledgeReadImageResult; image?: { mimeType: string; data: string } }> {
  const base = await rk.getBase(input.db, input.baseId);
  if (base?.status !== 'active') kerr('BASE_DISABLED', core.KNOWLEDGE_BASE_DISABLED_MESSAGE);
  if (base.settings.imageProcessing?.enabled !== true)
    kerr('IMAGE_PROCESSING_DISABLED', '该知识库未启用图片处理');
  const chunk = await rk.getChunk(input.db, args.chunkId);
  const metadata = chunk ? sp.knowledgeImageChunkMetadataSchema.safeParse(chunk.metadata) : null;
  if (
    !chunk ||
    chunk.baseId !== input.baseId ||
    !chunk.enabled ||
    chunk.kind !== 'image' ||
    !metadata?.success
  )
    kerr('CHUNK_NOT_FOUND', '图片分块不存在或不可读');
  const doc = await rk.getReadableDocument(input.db, input.baseId, chunk.documentId);
  if (!doc || doc.currentVersionId !== chunk.versionId || doc.contentKind === 'wiki')
    kerr('DOCUMENT_NOT_READY', '文档未就绪或该分块不属于当前可读版本');
  const version = await rk.getVersion(input.db, chunk.versionId);
  const image = version?.images.find((e) => e.name === metadata.data.image.name);
  if (!version || !image) kerr('IMAGE_NOT_FOUND', '图片不在当前版本图片清单中');
  const meta = {
    target: {
      kind: doc.contentKind === 'faq' ? ('faq' as const) : ('document' as const),
      id: doc.id,
    },
    versionId: version.id,
    title: doc.title,
    sourceUrl: doc.sourceUrl,
  };
  const result: sp.KnowledgeReadImageResult = {
    hit: {
      ...citationOf(meta, chunk),
      image: { name: image.name, mimeType: image.mimeType, page: image.page },
    },
    description: chunk.content,
  };
  if (args.format === 'description') return { result };
  if (!VISUAL_MIMES.has(image.mimeType))
    kerr(
      'UNSUPPORTED_MEDIA_TYPE',
      `图片格式 ${image.mimeType} 不能直接供视觉模型读取，请使用 format=description`,
    );
  const path = core.knowledgeVersionImagePath(input.knowledgeDir, doc.id, version.id, image.name);
  const data = await readFile(path).catch(() => null);
  if (!data) kerr('IMAGE_NOT_FOUND', '图片文件缺失，请重新解析该版本');
  if (data.length > sp.KNOWLEDGE_IMAGE_MAX_BYTES)
    kerr('PAYLOAD_TOO_LARGE', '图片超过 5MiB，不能直接供视觉模型读取，请使用 format=description');
  return { result, image: { mimeType: image.mimeType, data: data.toString('base64') } };
}

export function buildKnowledgeServer(input: KnowledgeServerInput): McpHttpHandler {
  return createMcpHandler(async () => {
    const server = new McpServer({ name: `kb-${input.baseId}`, version: '1.0.0' });
    const base = await rk.getBase(input.db, input.baseId);
    const guard = (reqId: string | undefined): CallToolResult | null =>
      base?.status !== 'active'
        ? toolError('BASE_DISABLED', core.KNOWLEDGE_BASE_DISABLED_MESSAGE)
        : reqId !== undefined && reqId !== input.baseId
          ? toolError('BASE_MISMATCH', '只能访问当前绑定的知识库')
          : null;
    const run = async (reqId: string | undefined, fn: () => Promise<CallToolResult>) => {
      const denied = guard(reqId);
      if (denied) return denied;
      try {
        return await fn();
      } catch (err) {
        if (err instanceof KnowledgeMcpError) return toolError(err.code, err.message);
        throw err;
      }
    };

    const searchDesc =
      'Search the knowledge base bound to this connection and return cited chunks. Use it for factual questions the bound documents, FAQs or wiki pages may answer; it cannot reach any other base. Results carry hits with citations, a degraded flag and warnings when retrieval fell back, and directAnswer when an FAQ answers directly.';
    server.registerTool(
      'knowledge_search',
      { description: searchDesc, inputSchema: searchSchema },
      async ({ baseId, ...q }, ctx) => {
        const denied = guard(baseId);
        if (denied) return denied;
        const opts = { secretKey: input.secretKey, signal: input.signal ?? ctx.mcpReq.signal };
        const r = await searchKnowledge(input.db, input.baseId, { ...q, diagnostics: false }, opts);
        return jsonResult({
          hits: r.hits,
          degraded: r.degraded,
          warnings: r.warnings,
          directAnswer: r.directAnswer,
        });
      },
    );

    const readDesc =
      'Read the current readable version of one document, FAQ or published wiki page as markdown. Use it when a search hit is not enough. Long content is paged with offset (Unicode code-point index) and limit; the result carries nextOffset while more remains. Only targets readable from the bound base can be read; anything else fails with an error.';
    server.registerTool(
      'knowledge_read',
      { description: readDesc, inputSchema: readSchema },
      ({ baseId, ...readIn }) =>
        run(baseId, async () => jsonResult(await readKnowledgeTarget(input, readIn))),
    );

    const listDesc =
      'List readable documents, FAQs and published wiki pages in the knowledge base bound to this connection. Use it to discover what exists before searching, or to find IDs for knowledge_read. Filter by kinds; page with cursor and limit. A disabled base fails with BASE_DISABLED, and another base ID is rejected.';
    server.registerTool(
      'knowledge_list',
      { description: listDesc, inputSchema: listSchema },
      ({ baseId, ...listIn }) =>
        run(baseId, async () => jsonResult(await listReadable(input.db, input.baseId, listIn))),
    );

    if (base?.settings.imageProcessing?.enabled === true) {
      const imgDesc =
        'Read one image hit returned by knowledge_search. format=description (default) returns the stored OCR/caption text as JSON; format=image returns the original image plus its JSON metadata for vision models. chunkId must come from a prior search hit. Only available when image processing is enabled on the base; invalid parameters fail with an error.';
      server.registerTool(
        'knowledge_read_image',
        { description: imgDesc, inputSchema: readImgSchema },
        ({ baseId, ...imgIn }, ctx) =>
          run(baseId, async () => {
            const { result, image } = await readKnowledgeImage(
              { ...input, signal: input.signal ?? ctx.mcpReq.signal },
              imgIn,
            );
            const content = [
              { type: 'text' as const, text: JSON.stringify(result) },
              ...(image
                ? [{ type: 'image' as const, data: image.data, mimeType: image.mimeType }]
                : []),
            ];
            return { content };
          }),
      );
    }
    return server;
  });
}
