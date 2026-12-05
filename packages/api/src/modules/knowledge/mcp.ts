import { readFile } from 'node:fs/promises';
import {
  INVALID_CURSOR_MESSAGE,
  KNOWLEDGE_BASE_DISABLED_MESSAGE,
  knowledgeVersionImagePath,
} from '@agentport/core';
import { type Database, isCanonicalTimestamp, repo } from '@agentport/db';
import * as S from '@agentport/shared';
import type { CallToolResult, McpHttpHandler } from '@modelcontextprotocol/server';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { toIso } from '../../lib/iso.js';
import { toolError } from '../../lib/mcp.js';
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
  baseId: z
    .string()
    .optional()
    .describe('Must be the bound knowledge base ID; other bases are rejected.'),
});

class McpErr extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const jsonRes = (v: unknown): CallToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(v) }],
});

function curVer(t: S.KnowledgeTarget, cur: string | null) {
  if (cur === null)
    throw new McpErr(
      t.kind === 'wiki' ? 'WIKI_NOT_FOUND' : 'DOCUMENT_NOT_FOUND',
      t.kind === 'wiki' ? 'Wiki 页面没有可读的线上版本' : '文档不存在或尚未就绪',
    );
  return cur;
}

function citationOf(
  meta: { target: S.KnowledgeTarget; versionId: string; title: string; sourceUrl: string | null },
  c: {
    id: string;
    content: string;
    heading?: string | null;
    pageFrom?: number | null;
    pageTo?: number | null;
    locator?: S.KnowledgeSearchHit['locator'];
    metadata?: Record<string, unknown>;
    image?: S.KnowledgeSearchHit['image'];
  },
): S.KnowledgeSearchHit {
  const p =
    c.image === undefined && c.metadata
      ? S.knowledgeImageChunkMetadataSchema.safeParse(c.metadata)
      : null;
  return {
    chunkId: c.id,
    documentId: meta.target.id,
    versionId: meta.versionId,
    target: meta.target,
    targetVersionId: meta.versionId,
    title: meta.title,
    heading: c.heading ?? null,
    quote: Array.from(c.content).slice(0, QUOTE_LIMIT).join(''),
    pageFrom: c.pageFrom ?? null,
    pageTo: c.pageTo ?? null,
    locator: c.locator ?? null,
    parentContent: null,
    sourceUrl: meta.sourceUrl,
    score: 0,
    scoreKind: 'rrf',
    scores: { keyword: null, vector: null, rrf: 0, rerank: null },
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
  input: ServerInput,
  { target, versionId, offset, limit }: S.KnowledgeReadInput,
): Promise<S.KnowledgeReadResult> {
  if (target.kind === 'wiki') {
    const r = await K.getReadableWikiPage(input.db, input.baseId, target.id);
    if (!r) throw new McpErr('WIKI_NOT_FOUND', 'Wiki 页面不存在或不可读');
    const cur = curVer(target, r.page.currentVersionId);
    if (r.version.id !== cur) throw new McpErr('WIKI_NOT_FOUND', 'Wiki 线上正文不存在');
    if (versionId !== undefined && versionId !== cur)
      throw new McpErr('VERSION_NOT_CURRENT', '只能读取当前有效版本');
    const meta = { target, versionId: cur, title: r.page.title, sourceUrl: null };
    return {
      ...meta,
      ...paginate(r.version.markdown, offset, limit),
      citations: [
        citationOf(meta, { id: `wiki:${r.page.id}:${cur}`, content: r.version.markdown }),
      ],
    };
  }
  const doc = await K.getReadableDocument(input.db, input.baseId, target.id);
  if (!doc || doc.contentKind !== (target.kind === 'faq' ? 'faq' : 'document'))
    throw new McpErr('DOCUMENT_NOT_FOUND', '文档不存在或不可读');
  const cur = curVer(target, doc.currentVersionId);
  if (versionId !== undefined && versionId !== cur)
    throw new McpErr('VERSION_NOT_CURRENT', '只能读取当前有效版本');
  const meta = { target, versionId: cur, title: doc.title, sourceUrl: doc.sourceUrl };

  if (target.kind === 'faq') {
    const faq = (await K.getVersion(input.db, cur))?.faq ?? null;
    if (!faq) throw new McpErr('DOCUMENT_NOT_FOUND', 'FAQ 发布版正文不存在');
    const md = `${faq.question}\n\n${faq.answers.join('\n\n')}`;
    return {
      ...meta,
      ...paginate(md, offset, limit),
      citations: [
        citationOf(meta, { id: `faq:${doc.id}:${cur}`, content: md, heading: faq.question }),
      ],
    };
  }
  const rows = await input.db.execute<{
    id: string;
    content: string;
    heading: string | null;
    page_from: number | null;
    page_to: number | null;
    locator: S.KnowledgeSearchHit['locator'];
    metadata: Record<string, unknown>;
  }>(
    sql`select id, content, heading, page_from, page_to, locator, metadata from knowledge_chunks where version_id = ${cur} and enabled and coalesce(index_role, 'leaf') = 'leaf' order by ordinal, id`,
  );
  let md = '';
  let cp = 0;
  const ranges = rows.map((r) => {
    const sep = md ? '\n\n' : '';
    const start = cp + sep.length;
    md += sep + r.content;
    cp = start + Array.from(r.content).length;
    return {
      start,
      end: cp,
      chunk: {
        id: r.id,
        content: r.content,
        heading: r.heading,
        pageFrom: r.page_from,
        pageTo: r.page_to,
        locator: r.locator,
        metadata: r.metadata,
      },
    };
  });
  const paged = paginate(md, offset, limit);
  const end = paged.offset + Array.from(paged.markdown).length;
  return {
    ...meta,
    ...paged,
    citations: ranges
      .filter((r) => r.start < end && r.end > paged.offset)
      .map((r) => citationOf(meta, r.chunk)),
  };
}

async function readImage(input: ServerInput, args: S.KnowledgeReadImageInput) {
  const base = await K.getBase(input.db, input.baseId);
  if (base?.status !== 'active') throw new McpErr('BASE_DISABLED', KNOWLEDGE_BASE_DISABLED_MESSAGE);
  if (base.settings.imageProcessing?.enabled !== true)
    throw new McpErr('IMAGE_PROCESSING_DISABLED', '该知识库未启用图片处理');
  const chunk = await K.getChunk(input.db, args.chunkId);
  const meta = chunk ? S.knowledgeImageChunkMetadataSchema.safeParse(chunk.metadata) : null;
  if (
    !chunk ||
    chunk.baseId !== input.baseId ||
    !chunk.enabled ||
    chunk.kind !== 'image' ||
    !meta?.success
  )
    throw new McpErr('CHUNK_NOT_FOUND', '图片分块不存在或不可读');
  const doc = await K.getReadableDocument(input.db, input.baseId, chunk.documentId);
  if (!doc || doc.currentVersionId !== chunk.versionId || doc.contentKind === 'wiki')
    throw new McpErr('DOCUMENT_NOT_READY', '文档未就绪或该分块不属于当前可读版本');
  const ver = await K.getVersion(input.db, chunk.versionId);
  const img = ver?.images.find((e) => e.name === meta.data.image.name);
  if (!ver || !img) throw new McpErr('IMAGE_NOT_FOUND', '图片不在当前版本图片清单中');
  const result: S.KnowledgeReadImageResult = {
    hit: citationOf(
      {
        target: { kind: doc.contentKind === 'faq' ? 'faq' : 'document', id: doc.id },
        versionId: ver.id,
        title: doc.title,
        sourceUrl: doc.sourceUrl,
      },
      { ...chunk, image: { name: img.name, mimeType: img.mimeType, page: img.page } },
    ),
    description: chunk.content,
  };
  if (args.format === 'description') return { result };
  if (!VISUAL_MIMES.has(img.mimeType))
    throw new McpErr(
      'UNSUPPORTED_MEDIA_TYPE',
      `图片格式 ${img.mimeType} 不能直接供视觉模型读取，请使用 format=description`,
    );
  const data = await readFile(
    knowledgeVersionImagePath(input.knowledgeDir, doc.id, ver.id, img.name),
  ).catch(() => null);
  if (!data) throw new McpErr('IMAGE_NOT_FOUND', '图片文件缺失，请重新解析该版本');
  if (data.length > S.KNOWLEDGE_IMAGE_MAX_BYTES)
    throw new McpErr(
      'PAYLOAD_TOO_LARGE',
      '图片超过 5MiB，不能直接供视觉模型读取，请使用 format=description',
    );
  return { result, image: { mimeType: img.mimeType, data: data.toString('base64') } };
}

type Cursor = { updatedAt: string; id: string; kind: S.KnowledgeTarget['kind'] };
function decodeCursor(v: string | undefined): Cursor | null {
  if (v === undefined) return null;
  const text = Buffer.from(v, 'base64url').toString('utf8');
  let p: unknown = null;
  if (Buffer.from(text, 'utf8').toString('base64url') === v) {
    try {
      p = JSON.parse(text);
    } catch {}
  }
  if (typeof p === 'object' && p !== null) {
    const c = p as Partial<Cursor>;
    if (
      typeof c.updatedAt === 'string' &&
      isCanonicalTimestamp(c.updatedAt) &&
      typeof c.id === 'string' &&
      c.id &&
      !c.id.includes('\u0000') &&
      (c.kind === 'document' || c.kind === 'faq' || c.kind === 'wiki')
    )
      return c as Cursor;
  }
  throw new McpErr('INVALID_INPUT', INVALID_CURSOR_MESSAGE);
}

const tsSql = (a: string) =>
  sql`to_char(${sql.raw(a)}.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

async function listReadable(
  db: Database,
  baseId: string,
  input: S.KnowledgeListInput,
): Promise<S.KnowledgeListResult> {
  const cur = decodeCursor(input.cursor);
  const parts = [];
  const dKinds = input.kinds.filter((k) => k !== 'wiki');
  if (dKinds.length)
    parts.push(sql`select d.id, d.title, d.folder_id, d.updated_at, ${tsSql('d')} as cursor_updated_at, d.content_kind as kind, d.current_version_id as version_id
      from knowledge_documents d where d.base_id = ${baseId} and ${K.readableDocumentSql('d')}
        and d.content_kind = any(array[${sql.join(
          dKinds.map((k) => sql`${k}`),
          sql`, `,
        )}]::text[])`);
  if (input.kinds.includes('wiki'))
    parts.push(sql`select p.id, p.title, null::text as folder_id, p.updated_at, ${tsSql('p')} as cursor_updated_at, 'wiki'::text as kind, p.current_version_id as version_id
      from knowledge_wiki_pages p where ${K.readableWikiPageSql('p', baseId)}`);
  const union = sql.join(parts, sql` union all `);
  if (cur) {
    const [a] = await db.execute<{ id: string }>(
      sql`select id from (${union}) items where id = ${cur.id} and kind = ${cur.kind} limit 1`,
    );
    if (!a) throw new McpErr('INVALID_INPUT', INVALID_CURSOR_MESSAGE);
  }
  const after = cur
    ? sql`where (updated_at, id, kind) < (${cur.updatedAt}::timestamptz, ${cur.id}, ${cur.kind})`
    : sql``;
  const res = await db.execute<{
    id: string;
    title: string;
    folder_id: string | null;
    updated_at: Date | string;
    cursor_updated_at: string;
    kind: S.KnowledgeTarget['kind'];
    version_id: string;
  }>(
    sql`with items as (${union}) select id, title, folder_id, updated_at, cursor_updated_at, kind, version_id from items ${after} order by updated_at desc, id desc, kind desc limit ${input.limit + 1}`,
  );
  const rows = res.slice(0, input.limit);
  const tags = await K.getDocumentTagNames(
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
      updatedAt: toIso(r.updated_at) ?? '',
    })),
    nextCursor:
      res.length > input.limit && last
        ? Buffer.from(
            JSON.stringify({ updatedAt: last.cursor_updated_at, id: last.id, kind: last.kind }),
          ).toString('base64url')
        : null,
  };
}

export function buildKnowledgeServer(input: ServerInput): McpHttpHandler {
  return createMcpHandler(async () => {
    const server = new McpServer({ name: `kb-${input.baseId}`, version: '1.0.0' });
    const base = await K.getBase(input.db, input.baseId);
    const active = base?.status === 'active';
    const run = async (reqBase: string | undefined, fn: () => Promise<CallToolResult>) => {
      if (!active) return toolError('BASE_DISABLED', KNOWLEDGE_BASE_DISABLED_MESSAGE);
      if (reqBase !== undefined && reqBase !== input.baseId)
        return toolError('BASE_MISMATCH', '只能访问当前绑定的知识库');
      try {
        return await fn();
      } catch (err) {
        if (err instanceof McpErr) return toolError(err.code, err.message);
        throw err;
      }
    };

    server.registerTool(
      'knowledge_search',
      {
        description:
          'Search the knowledge base bound to this connection and return cited chunks. Use it for factual questions the bound documents, FAQs or wiki pages may answer; it cannot reach any other base. Results carry hits with citations, a degraded flag and warnings when retrieval fell back, and directAnswer when an FAQ answers directly.',
        inputSchema: S.knowledgeSearchQuerySchema
          .omit({ diagnostics: true })
          .extend(baseIdArg.shape),
      },
      ({ baseId, ...q }, ctx) =>
        run(baseId, async () => {
          const { hits, degraded, warnings, directAnswer } = await searchKnowledge(
            input.db,
            input.baseId,
            { ...q, diagnostics: false },
            { secretKey: input.secretKey, signal: input.signal ?? ctx.mcpReq.signal },
          );
          return jsonRes({ hits, degraded, warnings, directAnswer });
        }),
    );
    server.registerTool(
      'knowledge_read',
      {
        description:
          'Read the current readable version of one document, FAQ or published wiki page as markdown. Use it when a search hit is not enough. Long content is paged with offset (Unicode code-point index) and limit; the result carries nextOffset while more remains. Only targets readable from the bound base can be read; anything else fails with an error.',
        inputSchema: S.knowledgeReadInputSchema.extend(baseIdArg.shape),
      },
      ({ baseId, ...a }) => run(baseId, async () => jsonRes(await readTarget(input, a))),
    );
    server.registerTool(
      'knowledge_list',
      {
        description:
          'List readable documents, FAQs and published wiki pages in the knowledge base bound to this connection. Use it to discover what exists before searching, or to find IDs for knowledge_read. Filter by kinds; page with cursor and limit. A disabled base fails with BASE_DISABLED, and another base ID is rejected.',
        inputSchema: S.knowledgeListInputSchema.extend(baseIdArg.shape),
      },
      ({ baseId, ...a }) =>
        run(baseId, async () => jsonRes(await listReadable(input.db, input.baseId, a))),
    );
    if (base?.settings.imageProcessing?.enabled === true) {
      server.registerTool(
        'knowledge_read_image',
        {
          description:
            'Read one image hit returned by knowledge_search. format=description (default) returns the stored OCR/caption text as JSON; format=image returns the original image plus its JSON metadata for vision models. chunkId must come from a prior search hit. Only available when image processing is enabled on the base; invalid parameters fail with an error.',
          inputSchema: S.knowledgeReadImageInputSchema.extend(baseIdArg.shape),
        },
        ({ baseId, ...a }, ctx) =>
          run(baseId, async () => {
            const { result, image } = await readImage(
              { ...input, signal: input.signal ?? ctx.mcpReq.signal },
              a,
            );
            return {
              content: [
                { type: 'text', text: JSON.stringify(result) },
                ...(image
                  ? [{ type: 'image' as const, data: image.data, mimeType: image.mimeType }]
                  : []),
              ],
            };
          }),
      );
    }
    return server;
  });
}
