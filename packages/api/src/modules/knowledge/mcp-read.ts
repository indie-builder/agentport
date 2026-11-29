import { type Database, repo } from '@agentport/db';
import type {
  KnowledgeReadInput,
  KnowledgeReadResult,
  KnowledgeSearchHit,
  KnowledgeTarget,
} from '@agentport/shared';
import { knowledgeImageChunkMetadataSchema } from '@agentport/shared';
import { sql } from 'drizzle-orm';
import type { KnowledgeServerInput } from './read-image.js';
import { QUOTE_LIMIT } from './retrieval.js';

export class KnowledgeReadError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'KnowledgeReadError';
  }
}

function currentVersionOf(target: KnowledgeTarget, current: string | null): string {
  if (current === null) {
    throw new KnowledgeReadError(
      target.kind === 'wiki' ? 'WIKI_NOT_FOUND' : 'DOCUMENT_NOT_FOUND',
      target.kind === 'wiki' ? 'Wiki 页面没有可读的线上版本' : '文档不存在或尚未就绪',
    );
  }
  return current;
}

interface TextChunk {
  id: string;
  content: string;
  heading: string | null;
  pageFrom: number | null;
  pageTo: number | null;
  locator: KnowledgeSearchHit['locator'];
  metadata: Record<string, unknown>;
}

async function loadDocumentBody(db: Database, versionId: string) {
  const result = await db.execute<{
    id: string;
    content: string;
    heading: string | null;
    page_from: number | null;
    page_to: number | null;
    locator: KnowledgeSearchHit['locator'];
    metadata: Record<string, unknown>;
  }>(sql`
    select id, content, heading, page_from, page_to, locator, metadata
    from knowledge_chunks
    where version_id = ${versionId}
      and enabled
      and coalesce(index_role, 'leaf') = 'leaf'
    order by ordinal, id
  `);
  let markdown = '';
  let codePoints = 0;
  const ranges: Array<{ chunk: TextChunk; start: number; end: number }> = [];
  for (const row of result) {
    const separator = markdown.length === 0 ? '' : '\n\n';
    const start = codePoints + Array.from(separator).length;
    markdown += separator + row.content;
    const length = Array.from(row.content).length;
    ranges.push({
      chunk: {
        id: row.id,
        content: row.content,
        heading: row.heading,
        pageFrom: row.page_from,
        pageTo: row.page_to,
        locator: row.locator,
        metadata: row.metadata,
      },
      start,
      end: start + length,
    });
    codePoints = start + length;
  }
  return { markdown, ranges };
}

function citationOf(
  input: { target: KnowledgeTarget; versionId: string; title: string; sourceUrl: string | null },
  chunk: {
    id: string;
    content: string;
    heading: string | null;
    pageFrom: number | null;
    pageTo: number | null;
    locator: KnowledgeSearchHit['locator'];
    metadata?: Record<string, unknown>;
  },
): KnowledgeSearchHit {
  const parsed = chunk.metadata
    ? knowledgeImageChunkMetadataSchema.safeParse(chunk.metadata)
    : null;
  return {
    chunkId: chunk.id,
    documentId: input.target.id,
    versionId: input.versionId,
    target: input.target,
    targetVersionId: input.versionId,
    title: input.title,
    heading: chunk.heading,
    quote: Array.from(chunk.content).slice(0, QUOTE_LIMIT).join(''),
    pageFrom: chunk.pageFrom,
    pageTo: chunk.pageTo,
    locator: chunk.locator,
    parentContent: null,
    sourceUrl: input.sourceUrl,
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

export async function readKnowledgeTarget(
  input: KnowledgeServerInput,
  args: KnowledgeReadInput,
): Promise<KnowledgeReadResult> {
  const { db, baseId } = input;
  const { target, versionId, offset, limit } = args;

  if (target.kind === 'wiki') {
    const readable = await repo.knowledge.getReadableWikiPage(db, baseId, target.id);
    if (!readable) throw new KnowledgeReadError('WIKI_NOT_FOUND', 'Wiki 页面不存在或不可读');
    const { page, version } = readable;
    const current = currentVersionOf(target, page.currentVersionId);
    if (version.id !== current)
      throw new KnowledgeReadError('WIKI_NOT_FOUND', 'Wiki 线上正文不存在');
    if (versionId !== undefined && versionId !== current) {
      throw new KnowledgeReadError('VERSION_NOT_CURRENT', '只能读取当前有效版本');
    }
    const paged = paginate(version.markdown, offset, limit);
    return {
      target,
      versionId: current,
      title: page.title,
      sourceUrl: null,
      ...paged,
      citations: [
        citationOf(
          { target, versionId: current, title: page.title, sourceUrl: null },
          {
            id: `wiki:${page.id}:${current}`,
            content: version.markdown,
            heading: null,
            pageFrom: null,
            pageTo: null,
            locator: null,
          },
        ),
      ],
    };
  }

  const document = await repo.knowledge.getReadableDocument(db, baseId, target.id);
  const expectedKind = target.kind === 'faq' ? 'faq' : 'document';
  if (!document || document.contentKind !== expectedKind) {
    throw new KnowledgeReadError('DOCUMENT_NOT_FOUND', '文档不存在或不可读');
  }
  const current = currentVersionOf(target, document.currentVersionId);
  if (versionId !== undefined && versionId !== current) {
    throw new KnowledgeReadError('VERSION_NOT_CURRENT', '只能读取当前有效版本');
  }

  if (target.kind === 'faq') {
    const version = await repo.knowledge.getVersion(db, current);
    const faq = version?.faq ?? null;
    if (!faq) throw new KnowledgeReadError('DOCUMENT_NOT_FOUND', 'FAQ 发布版正文不存在');
    const markdown = `${faq.question}\n\n${faq.answers.join('\n\n')}`;
    const page = paginate(markdown, offset, limit);
    return {
      target,
      versionId: current,
      title: document.title,
      sourceUrl: document.sourceUrl,
      ...page,
      citations: [
        citationOf(
          { target, versionId: current, title: document.title, sourceUrl: document.sourceUrl },
          {
            id: `faq:${document.id}:${current}`,
            content: markdown,
            heading: faq.question,
            pageFrom: null,
            pageTo: null,
            locator: null,
          },
        ),
      ],
    };
  }

  const body = await loadDocumentBody(db, current);
  const page = paginate(body.markdown, offset, limit);
  const end = page.offset + Array.from(page.markdown).length;
  return {
    target,
    versionId: current,
    title: document.title,
    sourceUrl: document.sourceUrl,
    ...page,
    citations: body.ranges
      .filter((range) => range.start < end && range.end > page.offset)
      .map((range) =>
        citationOf(
          { target, versionId: current, title: document.title, sourceUrl: document.sourceUrl },
          range.chunk,
        ),
      ),
  };
}
