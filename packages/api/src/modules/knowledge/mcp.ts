import { INVALID_CURSOR_MESSAGE, KNOWLEDGE_BASE_DISABLED_MESSAGE, knowledgeVersionImagePath } from '@agentport/core';
import { type Database, isCanonicalTimestamp, repo } from '@agentport/db';
import * as S from '@agentport/shared';
import type { CallToolResult, McpHttpHandler } from '@modelcontextprotocol/server';
import { sql } from 'drizzle-orm';
import { z } from 'zod';

import { toIso } from '../../lib/iso.js';
import * as M from '../mcp-kit.js';
import { QUOTE_LIMIT, searchKnowledge } from './retrieval.js';

interface ServerInput {
  db: Database;
  baseId: string;
  serverId: string;
  runId: string;
  secretKey: string;
  knowledgeDir: string;
  signal?: AbortSignal | undefined;
}

const K = repo.knowledge;
const VISUAL_MIMES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
const baseIdArg = z.object({
  baseId: z.string().optional().describe('Must be the bound knowledge base ID; other bases are rejected.'),
});
const cursorSchema = z.object({
  updatedAt: z.string().refine(isCanonicalTimestamp),
  id: z
    .string()
    .min(1)
    .refine((s) => !s.includes('\u0000')),
  kind: z.enum(['document', 'faq', 'wiki']),
});
function err(code: string, msg: string, resource?: string): never {
  throw new M.ToolCallError(code, msg, resource);
}
function assertCurVer(t: S.KnowledgeTarget, cur: string | null, req: string | undefined) {
  if (cur === null) {
    const w = t.kind === 'wiki';
    err('NOT_FOUND', w ? 'Wiki 页面没有可读的线上版本' : '文档不存在或尚未就绪', w ? 'wiki_page' : 'document');
  }
  if (req !== undefined && req !== cur) err('VERSION_NOT_CURRENT', '只能读取当前有效版本');
  return cur;
}

type ChunkRow = {
  id: string;
  content: string;
  heading: string | null;
  pageFrom: number | null;
  pageTo: number | null;
  locator: S.KnowledgeSearchHit['locator'];
  metadata: Record<string, unknown>;
};
const EMPTY_SCORES = { keyword: null, vector: null, rrf: 0, rerank: null };

function citationOf(
  m: { target: S.KnowledgeTarget; versionId: string; title: string; sourceUrl: string | null },
  c: Partial<ChunkRow> & { id: string; content: string; image?: S.KnowledgeSearchHit['image'] },
): S.KnowledgeSearchHit {
  const p = c.image === undefined && c.metadata ? S.knowledgeImageChunkMetadataSchema.safeParse(c.metadata) : null;
  return {
    chunkId: c.id,
    documentId: m.target.id,
    versionId: m.versionId,
    target: m.target,
    targetVersionId: m.versionId,
    title: m.title,
    heading: c.heading ?? null,
    quote: Array.from(c.content).slice(0, QUOTE_LIMIT).join(''),
    pageFrom: c.pageFrom ?? null,
    pageTo: c.pageTo ?? null,
    locator: c.locator ?? null,
    parentContent: null,
    sourceUrl: m.sourceUrl,
    score: 0,
    scoreKind: 'rrf',
    scores: EMPTY_SCORES,
    image: c.image !== undefined ? c.image : p?.success ? p.data.image : null,
    faq: null,
  };
}

function paginate(text: string, offset: number, limit: number) {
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

async function readTarget(
  inp: ServerInput,
  { target, versionId, offset, limit }: S.KnowledgeReadInput,
): Promise<S.KnowledgeReadResult> {
  if (target.kind === 'wiki') {
    const r = await K.getReadableWikiPage(inp.db, inp.baseId, target.id);
    if (!r) err('NOT_FOUND', 'Wiki 页面不存在或不可读', 'wiki_page');
    const cur = assertCurVer(target, r.page.currentVersionId, versionId);
    if (r.version.id !== cur) err('NOT_FOUND', 'Wiki 线上正文不存在', 'wiki_page');
    const m = { target, versionId: cur, title: r.page.title, sourceUrl: null };
    const cite = citationOf(m, { id: `wiki:${r.page.id}:${cur}`, content: r.version.markdown });
    return { ...m, ...paginate(r.version.markdown, offset, limit), citations: [cite] };
  }
  const doc = await K.getReadableDocument(inp.db, inp.baseId, target.id);
  if (!doc || doc.contentKind !== (target.kind === 'faq' ? 'faq' : 'document'))
    err('NOT_FOUND', '文档不存在或不可读', 'document');
  const cur = assertCurVer(target, doc.currentVersionId, versionId);
  const m = { target, versionId: cur, title: doc.title, sourceUrl: doc.sourceUrl };

  if (target.kind === 'faq') {
    const faq = (await K.getVersion(inp.db, cur))?.faq ?? null;
    if (!faq) err('NOT_FOUND', 'FAQ 发布版正文不存在', 'document');
    const md = `${faq.question}\n\n${faq.answers.join('\n\n')}`;
    const cite = citationOf(m, { id: `faq:${doc.id}:${cur}`, content: md, heading: faq.question });
    return { ...m, ...paginate(md, offset, limit), citations: [cite] };
  }
  const rows = (await inp.db.execute(
    sql`select id, content, heading, page_from as "pageFrom", page_to as "pageTo", locator, metadata from knowledge_chunks where version_id = ${cur} and enabled and index_role = 'leaf' order by ordinal, id`,
  )) as ChunkRow[];
  let md = '';
  let cp = 0;
  const ranges = rows.map((chunk) => {
    const sep = md ? '\n\n' : '';
    const start = cp + sep.length;
    md += sep + chunk.content;
    cp = start + Array.from(chunk.content).length;
    return { start, end: cp, chunk };
  });
  const paged = paginate(md, offset, limit);
  const end = paged.offset + Array.from(paged.markdown).length;
  const citations = ranges.filter((r) => r.start < end && r.end > paged.offset).map((r) => citationOf(m, r.chunk));
  return { ...m, ...paged, citations };
}

async function readImage(inp: ServerInput, args: S.KnowledgeReadImageInput) {
  const base = await K.getBase(inp.db, inp.baseId);
  if (base?.status !== 'active') err('BASE_DISABLED', KNOWLEDGE_BASE_DISABLED_MESSAGE);
  if (base.settings.imageProcessing?.enabled !== true) err('IMAGE_PROCESSING_DISABLED', '该知识库未启用图片处理');
  const chunk = await K.getChunk(inp.db, args.chunkId);
  const meta = chunk ? S.knowledgeImageChunkMetadataSchema.safeParse(chunk.metadata) : null;
  if (!chunk || chunk.baseId !== inp.baseId || !chunk.enabled || chunk.kind !== 'image' || !meta?.success)
    err('CHUNK_NOT_FOUND', '图片分块不存在或不可读');
  const doc = await K.getReadableDocument(inp.db, inp.baseId, chunk.documentId);
  if (!doc || doc.currentVersionId !== chunk.versionId || doc.contentKind === 'wiki')
    err('DOCUMENT_NOT_READY', '文档未就绪或该分块不属于当前可读版本');
  const ver = await K.getVersion(inp.db, chunk.versionId);
  const img = ver?.images.find((e) => e.name === meta.data.image.name);
  if (!ver || !img) err('IMAGE_NOT_FOUND', '图片不在当前版本图片清单中');
  const target: S.KnowledgeTarget = { kind: doc.contentKind === 'faq' ? 'faq' : 'document', id: doc.id };
  const hit = citationOf(
    { target, versionId: ver.id, title: doc.title, sourceUrl: doc.sourceUrl },
    { ...chunk, image: { name: img.name, mimeType: img.mimeType, page: img.page } },
  );
  const result: S.KnowledgeReadImageResult = { hit, description: chunk.content };
  if (args.format === 'description') return { result };
  if (!VISUAL_MIMES.has(img.mimeType))
    err('UNSUPPORTED_MEDIA_TYPE', `图片格式 ${img.mimeType} 不能直接供视觉模型读取，请使用 format=description`);
  const data = await Bun.file(knowledgeVersionImagePath(inp.knowledgeDir, doc.id, ver.id, img.name))
    .arrayBuffer()
    .then(
      (b) => Buffer.from(b),
      () => null,
    );
  if (!data) err('IMAGE_NOT_FOUND', '图片文件缺失，请重新解析该版本');
  if (data.length > S.KNOWLEDGE_IMAGE_MAX_BYTES)
    err('PAYLOAD_TOO_LARGE', '图片超过 5MiB，不能直接供视觉模型读取，请使用 format=description');
  return { result, image: { mimeType: img.mimeType, data: data.toString('base64') } };
}

function decodeCursor(v: string | undefined) {
  if (v === undefined) return null;
  const text = Buffer.from(v, 'base64url').toString('utf8');
  if (Buffer.from(text, 'utf8').toString('base64url') === v) {
    try {
      const p = cursorSchema.safeParse(JSON.parse(text));
      if (p.success) return p.data;
    } catch {}
  }
  err('INVALID_INPUT', INVALID_CURSOR_MESSAGE);
}

const tsSql = (a: string) => sql`to_char(${sql.raw(a)}.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

async function listReadable(db: Database, baseId: string, inp: S.KnowledgeListInput): Promise<S.KnowledgeListResult> {
  const cur = decodeCursor(inp.cursor);
  const parts = [];
  const dKinds = inp.kinds.filter((k) => k !== 'wiki');
  if (dKinds.length) {
    const ks = sql.join(
      dKinds.map((k) => sql`${k}`),
      sql`, `,
    );
    parts.push(sql`select d.id, d.title, d.folder_id, d.updated_at, ${tsSql('d')} as cursor_updated_at, d.content_kind as kind, d.current_version_id as version_id
      from knowledge_documents d where d.base_id = ${baseId} and ${K.readableDocumentSql('d')} and d.content_kind = any(array[${ks}]::text[])`);
  }
  if (inp.kinds.includes('wiki'))
    parts.push(sql`select p.id, p.title, null::text as folder_id, p.updated_at, ${tsSql('p')} as cursor_updated_at, 'wiki'::text as kind, p.current_version_id as version_id
      from knowledge_wiki_pages p where ${K.readableWikiPageSql('p', baseId)}`);
  const union = sql.join(parts, sql` union all `);
  if (cur) {
    const [a] = await db.execute<{ id: string }>(
      sql`select id from (${union}) items where id = ${cur.id} and kind = ${cur.kind} limit 1`,
    );
    if (!a) err('INVALID_INPUT', INVALID_CURSOR_MESSAGE);
  }
  const after = cur
    ? sql`where (updated_at, id, kind) < (${cur.updatedAt}::timestamptz, ${cur.id}, ${cur.kind})`
    : sql``;
  type Row = {
    id: string;
    title: string;
    folder_id: string | null;
    updated_at: Date | string;
    cursor_updated_at: string;
    kind: S.KnowledgeTarget['kind'];
    version_id: string;
  };
  const res = (await db.execute(
    sql`with items as (${union}) select id, title, folder_id, updated_at, cursor_updated_at, kind, version_id from items ${after} order by updated_at desc, id desc, kind desc limit ${inp.limit + 1}`,
  )) as Row[];
  const rows = res.slice(0, inp.limit);
  const tags = await K.getDocumentTagNames(
    db,
    rows.filter((r) => r.kind !== 'wiki').map((r) => r.id),
  );
  const last = rows.at(-1);
  const nextCursor =
    res.length > inp.limit && last
      ? Buffer.from(JSON.stringify({ updatedAt: last.cursor_updated_at, id: last.id, kind: last.kind })).toString(
          'base64url',
        )
      : null;
  const items = rows.map((r) => ({
    target: { kind: r.kind, id: r.id },
    versionId: r.version_id,
    title: r.title,
    folderId: r.folder_id,
    tags: r.kind === 'wiki' ? [] : (tags.get(r.id) ?? []),
    updatedAt: toIso(r.updated_at) ?? '',
  }));
  return { items, nextCursor };
}

const mcpSearchSchema = z.object({
  q: S.knowledgeSearchQuerySchema.shape.q,
  kinds: z
    .array(S.knowledgeTargetKindSchema)
    .min(1)
    .optional()
    .describe('Source kinds to search; omit to use the knowledge base default.'),
  folders: z.array(z.string()).optional().describe('Restrict the search to these folders.'),
  tags: z.array(z.string()).optional().describe('Return only entries carrying these tags.'),
  limit: z.number().int().min(1).max(50).optional().describe('Maximum number of hits; omit to use base default.'),
  rerank: z.boolean().optional().describe('Reorder hits with the rerank model; omit to use base default.'),
  minVectorScore: z
    .number()
    .min(-1)
    .max(1)
    .optional()
    .describe('Minimum similarity for text-vector recall; omit to use base default.'),
  onlyRecommended: z.boolean().optional().describe('Keep only recommended FAQ entries; omit to use base default.'),
  faqPriority: z
    .boolean()
    .optional()
    .describe('Place FAQ hits before other results and enable directAnswer; omit to use base default.'),
  faqDirectAnswerThreshold: z
    .number()
    .min(-1)
    .max(1)
    .optional()
    .describe('Raw-question cosine threshold for directAnswer; omit to use base default.'),
});

export function buildKnowledgeServer(inp: ServerInput): McpHttpHandler {
  return M.mcpServerHandler(`kb-${inp.baseId}`, async (server) => {
    const base = await K.getBase(inp.db, inp.baseId);
    const active = base?.status === 'active';
    const reg = <T extends z.ZodRawShape>(
      name: string,
      desc: string,
      schema: z.ZodObject<T>,
      fn: (args: z.infer<z.ZodObject<T>>, sig: AbortSignal) => Promise<CallToolResult>,
    ) =>
      M.registerMcpTool(server, name, desc, schema.extend(baseIdArg.shape), (raw, ctx) => {
        const { baseId } = raw as { baseId?: string | undefined };
        if (!active) return Promise.resolve(M.toolError('BASE_DISABLED', KNOWLEDGE_BASE_DISABLED_MESSAGE));
        if (baseId !== undefined && baseId !== inp.baseId)
          return Promise.resolve(M.toolError('BASE_MISMATCH', '只能访问当前绑定的知识库'));
        return M.guardTool(() => fn(schema.parse(raw), ctx.mcpReq.signal));
      });

    reg(
      'knowledge_search',
      'Search the knowledge base bound to this connection and return cited chunks. Use it for factual questions the bound documents, FAQs or wiki pages may answer; it cannot reach any other base. Results carry hits with citations, a degraded flag and warnings when retrieval fell back, and directAnswer when an FAQ answers directly.',
      mcpSearchSchema,
      async (q, sig) => {
        const r = await searchKnowledge(
          inp.db,
          inp.baseId,
          { ...q, diagnostics: false },
          { secretKey: inp.secretKey, signal: inp.signal ?? sig },
        );
        return M.jsonContent({
          hits: r.hits,
          degraded: r.degraded,
          warnings: r.warnings,
          directAnswer: r.directAnswer,
        });
      },
    );
    reg(
      'knowledge_read',
      'Read the current readable version of one document, FAQ or published wiki page as markdown. Use it when a search hit is not enough. Long content is paged with offset (Unicode code-point index) and limit; the result carries nextOffset while more remains. Only targets readable from the bound base can be read; anything else fails with an error.',
      S.knowledgeReadInputSchema,
      async (a) => M.jsonContent(await readTarget(inp, a)),
    );
    reg(
      'knowledge_list',
      'List readable documents, FAQs and published wiki pages in the knowledge base bound to this connection. Use it to discover what exists before searching, or to find IDs for knowledge_read. Filter by kinds; page with cursor and limit. A disabled base fails with BASE_DISABLED, and another base ID is rejected.',
      S.knowledgeListInputSchema,
      async (a) => M.jsonContent(await listReadable(inp.db, inp.baseId, a)),
    );
    if (base?.settings.imageProcessing?.enabled === true) {
      reg(
        'knowledge_read_image',
        'Read one image hit returned by knowledge_search. format=description (default) returns the stored OCR/caption text as JSON; format=image returns the original image plus its JSON metadata for vision models. chunkId must come from a prior search hit. Only available when image processing is enabled on the base; invalid parameters fail with an error.',
        S.knowledgeReadImageInputSchema,
        async (a, sig) => {
          const { result, image } = await readImage({ ...inp, signal: inp.signal ?? sig }, a);
          const extra = image ? [{ type: 'image' as const, data: image.data, mimeType: image.mimeType }] : [];
          return { content: [{ type: 'text', text: JSON.stringify(result) }, ...extra] };
        },
      );
    }
  });
}
