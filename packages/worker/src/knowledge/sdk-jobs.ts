import { mkdir, mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import * as core from '@agentport/core';
import { type Database, repo, schema } from '@agentport/db';
import * as shared from '@agentport/shared';
import {
  createSdkMcpServer,
  type Options,
  query,
  type SDKMessage,
  type SDKResultSuccess,
  type SDKUserMessage,
  tool,
} from '@anthropic-ai/claude-agent-sdk';
import { and, eq, inArray, sql } from 'drizzle-orm';
import sharp, { type Metadata } from 'sharp';
import { z } from 'zod';
import {
  hermeticQueryOptions,
  ONE_SHOT_NO_RESULT_MESSAGE,
  requireOneShotSuccess,
  runOneShotSdkQuery,
} from '../one-shot-sdk.js';
import { resolveTmpDir } from '../tmp.js';
import { KnowledgeCancelled } from './connector-kit.js';

const kr = repo.knowledge;
const {
  knowledgeChunks: tChunks,
  knowledgeDocuments: tDocs,
  knowledgeJobs: tJobs,
  knowledgeWikiPages: tWiki,
  knowledgeWikiSources: tWikiSrc,
} = schema;
type JobRow = typeof tJobs.$inferSelect;
type DocRow = typeof tDocs.$inferSelect;
type BaseRow = typeof schema.knowledgeBases.$inferSelect;
type ImageMediaType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

export type SdkQueryFn = (params: {
  prompt: string;
  options: Options;
}) => AsyncGenerator<SDKMessage, void>;
export type ImageQueryFn = (params: {
  prompt: string | AsyncIterable<SDKUserMessage>;
  options: Options;
}) => AsyncGenerator<SDKMessage, void>;

export interface SdkJobDeps {
  db: Database;
  config: {
    KNOWLEDGE_DIR: string;
    KNOWLEDGE_WIKI_MODEL?: string | undefined;
    KNOWLEDGE_SUMMARY_MODEL?: string | undefined;
    ANTHROPIC_BASE_URL: string | undefined;
  };
  signal: AbortSignal;
  queryFn?: SdkQueryFn;
}

const SDK_IMAGE_MIME = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const IMAGE_CANCELLED = '图片描述已取消';

export async function assertUsableImage(input: {
  mimeType: string;
  data: Uint8Array;
}): Promise<void> {
  if (!SDK_IMAGE_MIME.has(input.mimeType)) throw new Error(`不支持的图片 MIME: ${input.mimeType}`);
  if (input.data.length > shared.KNOWLEDGE_IMAGE_MAX_BYTES)
    throw new Error('图片超过 5MiB，不能供视觉模型直接读取');
  let meta: Metadata;
  try {
    meta = await sharp(input.data).metadata();
  } catch (err) {
    throw new Error(`图片无法解码：${shared.errorText(err)}`);
  }
  const pixels = (meta.width ?? 0) * (meta.pageHeight ?? meta.height ?? 0) * (meta.pages ?? 1);
  if (pixels === 0 || pixels > shared.KNOWLEDGE_IMAGE_MAX_PIXELS)
    core.fail('INVALID_INPUT', '图片像素超过上限，不能供视觉模型直接读取');
  try {
    await sharp(input.data, { limitInputPixels: shared.KNOWLEDGE_IMAGE_MAX_PIXELS })
      .raw()
      .toBuffer();
  } catch (err) {
    throw new Error(`图片无法解码：${shared.errorText(err)}`);
  }
  if (
    input.mimeType === 'image/png' &&
    Buffer.from(input.data.subarray(-8)).toString('latin1') !== 'IEND\xaeB\x60\x82'
  )
    throw new Error('图片无法解码：PNG 数据被截断');
}

function runOneShot(opts: {
  cwd: string;
  signal: AbortSignal;
  queryFn: ImageQueryFn;
  prompt: string | AsyncIterable<SDKUserMessage>;
  model: string;
  anthropicBaseUrl: string | undefined;
  maxTurns: number;
  maxBudgetUsd: number;
  extra?: Partial<Parameters<typeof hermeticQueryOptions>[0]>;
  onSuccess?: (msg: SDKResultSuccess) => void;
}) {
  return runOneShotSdkQuery({
    signal: opts.signal,
    cwd: opts.cwd,
    create: (abortController) => {
      const qOpts = {
        model: opts.model,
        cwd: opts.cwd,
        anthropicBaseUrl: opts.anthropicBaseUrl,
        maxTurns: opts.maxTurns,
        maxBudgetUsd: opts.maxBudgetUsd,
        abortController,
        ...opts.extra,
      };
      return opts.queryFn({ prompt: opts.prompt, options: hermeticQueryOptions(qOpts) });
    },
    ...(opts.onSuccess ? { onSuccessFrame: opts.onSuccess } : {}),
  });
}

export async function describeKnowledgeImage(
  input: {
    image: { mimeType: string; data: Uint8Array };
    settings: shared.KnowledgeImageProcessing;
    signal: AbortSignal;
  },
  deps: { queryFn?: ImageQueryFn; anthropicBaseUrl: string | undefined },
) {
  const { settings, signal } = input;
  if (signal.aborted) throw new Error(IMAGE_CANCELLED);
  await assertUsableImage(input.image);
  if (!settings.enabled) throw new Error('图片处理未启用');
  const model = settings.model;
  if (!model) throw new Error('图片处理缺少视觉模型');

  const queryFn = deps.queryFn ?? query;
  const data = Buffer.from(input.image.data).toString('base64');
  const mediaType = input.image.mimeType as ImageMediaType;
  const extra = settings.customInstructions.trim()
    ? `\n补充要求：${settings.customInstructions.trim()}`
    : '';
  const result: { ocr: string | null; caption: string | null; warnings: string[] } = {
    ocr: null,
    caption: null,
    warnings: [],
  };
  const outputFormat = {
    type: 'json_schema' as const,
    schema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
      additionalProperties: false,
    },
  };

  for (const action of ['ocr', 'caption'] as const) {
    if (!(action === 'ocr' ? settings.ocrEnabled : settings.captionEnabled)) continue;
    if (signal.aborted) throw new Error(IMAGE_CANCELLED);
    const text =
      action === 'ocr'
        ? `识别图片中的全部文字，按阅读顺序输出纯文本；没有文字时 text 返回空字符串。只返回 JSON。${extra}`
        : `描述这张图片的内容、结构与关键信息，使用${settings.descriptionLanguage}。只返回 JSON。${extra}`;
    const cwd = await mkdtemp(join(resolveTmpDir(), 'pace-knowledge-image-'));
    const msg: SDKUserMessage = {
      type: 'user',
      message: {
        role: 'user',
        content: [
          { type: 'text', text },
          { type: 'image', source: { type: 'base64', media_type: mediaType, data } },
        ],
      },
      parent_tool_use_id: null,
    };
    const prompt = async function* () {
      yield msg;
    };
    let val: string | null = null;
    try {
      const out = await runOneShot({
        cwd,
        signal,
        queryFn,
        prompt: prompt(),
        model,
        anthropicBaseUrl: deps.anthropicBaseUrl,
        maxTurns: 2,
        maxBudgetUsd: 0.5,
        extra: { outputFormat },
        onSuccess: (m) => {
          const s = m.structured_output;
          const t =
            s && typeof s === 'object' && 'text' in s && typeof s.text === 'string'
              ? s.text.trim()
              : '';
          if (t) val = t;
        },
      });
      if (out.status === 'aborted') throw new Error(IMAGE_CANCELLED);
      if (out.status === 'no_result')
        result.warnings.push(`${action}: ${ONE_SHOT_NO_RESULT_MESSAGE}`);
      else if (out.status === 'failure') result.warnings.push(`${action}: ${out.message}`);
      else if (val === null) result.warnings.push(`${action}: 输出为空`);
      else result[action] = val;
    } catch (err) {
      if (signal.aborted) throw new Error(IMAGE_CANCELLED);
      result.warnings.push(`${action}: ${shared.errorText(err)}`.slice(0, 300));
    }
  }
  return result;
}

async function runTextQuery(
  deps: SdkJobDeps,
  opts: {
    dir: string;
    jobId: string;
    model: string;
    prompt: string;
    maxTurns: number;
    maxBudgetUsd: number;
    extra?: Partial<Parameters<typeof hermeticQueryOptions>[0]>;
    onSuccess?: (msg: SDKResultSuccess) => void;
  },
) {
  const cwd = join(deps.config.KNOWLEDGE_DIR, opts.dir, opts.jobId);
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  const queryFn = (deps.queryFn ?? query) as ImageQueryFn;
  const out = await runOneShot({
    ...opts,
    cwd,
    signal: deps.signal,
    queryFn,
    anthropicBaseUrl: deps.config.ANTHROPIC_BASE_URL,
  });
  requireOneShotSuccess(out, () => new KnowledgeCancelled());
}

function parseJob<T extends shared.KnowledgeJobPayload['type']>(
  job: JobRow,
  signal: AbortSignal,
  type: T,
  msg: string,
) {
  if (signal.aborted) throw new KnowledgeCancelled();
  const p = shared.knowledgeJobPayloadSchema.parse(job.payload);
  if (p.type !== type) throw new Error(msg);
  return p as Extract<shared.KnowledgeJobPayload, { type: T }>;
}

async function loadDoc(
  db: Database,
  baseId: string,
  docId: string,
  disabledMsg: string,
  noVerMsg: string,
) {
  const doc = await kr.getDocument(db, docId);
  if (!doc || doc.baseId !== baseId) throw new Error(core.KNOWLEDGE_DOCUMENT_MISSING_MESSAGE);
  if (doc.status === 'disabled' || doc.disabledReason !== null) throw new Error(disabledMsg);
  if (!doc.currentVersionId) throw new Error(noVerMsg);
  return doc;
}

export async function runKnowledgeSummary(job: JobRow, deps: SdkJobDeps): Promise<void> {
  const { db, signal } = deps;
  const p = parseJob(job, signal, 'summary', '只有 summary 任务可以生成文档摘要');
  const doc = await loadDoc(
    db,
    p.baseId,
    p.documentId,
    shared.SUMMARY_DOCUMENT_DISABLED_MESSAGE,
    shared.SUMMARY_DOCUMENT_NO_VERSION_MESSAGE,
  );
  const vid = p.versionId;
  const setFail = (summaryError: string) =>
    kr.setDocumentSummary(
      db,
      doc.id,
      {
        summaryStatus: 'failed',
        summaryVersionId: vid,
        summary: null,
        summaryGeneratedAt: null,
        summaryError,
      },
      vid,
    );
  const failWith = async (msg: string): Promise<never> => {
    await setFail(msg);
    throw new Error(msg);
  };
  if (!(await kr.isDocumentReadable(db, doc.id)))
    return failWith(shared.DOCUMENT_UNREADABLE_MESSAGE);
  if (doc.currentVersionId !== vid) return failWith('文档版本已变化，请重新生成');
  const model = deps.config.KNOWLEDGE_SUMMARY_MODEL;
  if (!model) return failWith('摘要模型未配置(KNOWLEDGE_SUMMARY_MODEL)');

  let summary: string | null = null;
  try {
    const content = await kr.readVersionText(db, vid, 12_000);
    if (!content) throw new Error(shared.DOCUMENT_NO_CONTENT_MESSAGE);
    await kr.beginDocumentSummary(db, doc.id, vid, 'generating', vid);
    const prompt = `请为文档《${doc.title}》撰写摘要。\n输出不超过约 200 字的中文摘要，只输出摘要正文，不要标题、Markdown 标记或额外解释。\n\n${content}`;
    await runTextQuery(deps, {
      dir: 'summary-sdk',
      jobId: job.id,
      model,
      maxTurns: 1,
      maxBudgetUsd: 0.2,
      prompt,
      onSuccess: (m) => {
        if (m.result.trim()) summary = m.result.trim();
      },
    });
    if (summary === null) throw new Error('SDK 没有返回摘要内容');
    const ready = {
      summary,
      summaryStatus: 'ready' as const,
      summaryVersionId: vid,
      summaryGeneratedAt: new Date(),
      summaryError: null,
    };
    await kr.setDocumentSummary(db, doc.id, ready, vid);
  } catch (err) {
    const cancelled = signal.aborted || err instanceof KnowledgeCancelled;
    await setFail(
      cancelled ? shared.SUMMARY_CANCELLED_MESSAGE : shared.errorText(err).slice(0, 500),
    ).catch(() => undefined);
    throw cancelled ? new KnowledgeCancelled() : err;
  }
}

export async function runKnowledgeTagging(job: JobRow, deps: SdkJobDeps): Promise<void> {
  const { db, signal } = deps;
  const p = parseJob(job, signal, 'tag_generate', '只有 tag_generate 任务可以生成文档标签');
  const doc = await loadDoc(
    db,
    p.baseId,
    p.documentId,
    shared.TAGGING_DOCUMENT_DISABLED_MESSAGE,
    shared.TAGGING_DOCUMENT_NO_VERSION_MESSAGE,
  );
  const vid = p.versionId ?? (doc.currentVersionId as string);
  if (p.versionId !== undefined && doc.currentVersionId !== p.versionId)
    throw new Error('文档版本已变化，标签未更新');
  if (!(await kr.isDocumentReadable(db, doc.id)))
    throw new Error(shared.DOCUMENT_UNREADABLE_MESSAGE);
  const model = deps.config.KNOWLEDGE_SUMMARY_MODEL;
  if (!model) throw new Error('标签模型未配置(KNOWLEDGE_SUMMARY_MODEL)');

  const content =
    doc.summary !== null && doc.summaryVersionId === vid
      ? `${doc.title}\n\n${doc.summary}`
      : await kr.readVersionText(db, vid, 12_000);
  if (!content.trim()) throw new Error(shared.DOCUMENT_NO_CONTENT_MESSAGE);

  let tags: string[] | null = null;
  const prompt = `请为文档《${doc.title}》生成 3-8 个简洁的中文标签。\n只输出一个 JSON 字符串数组，例如 ["标签一","标签二"]；不要解释，不要 Markdown 代码块。\n\n${content}`;
  await runTextQuery(deps, {
    dir: 'tagging-sdk',
    jobId: job.id,
    model,
    maxTurns: 1,
    maxBudgetUsd: 0.1,
    prompt,
    onSuccess: (m) => {
      const raw = m.result
        .trim()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/, '');
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed) || !parsed.every((i) => typeof i === 'string'))
        throw new Error('标签结果不是 JSON 字符串数组');
      tags = [...new Set(parsed.map((i) => i.trim().slice(0, 64)).filter(Boolean))].slice(0, 8);
    },
  });
  if (tags === null) throw new Error('SDK 没有返回标签');
  const names: string[] = tags;
  if (names.length < 3) throw new Error('SDK 返回的有效标签少于 3 个');
  if ((await kr.getDocument(db, doc.id))?.currentVersionId !== vid)
    throw new Error('文档版本已变化，标签未更新');
  const rows = await kr.upsertTags(db, doc.baseId, names);
  await kr.replaceAutoTags(
    db,
    doc.id,
    rows.map((r) => r.id),
  );
}

const WIKI_TOOLS = [
  'mcp__knowledge__wiki_search',
  'mcp__knowledge__wiki_read',
  'mcp__knowledge__wiki_save_draft',
];
const okTool = (v: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(v) }] });
const errTool = (text: string) => ({ isError: true, content: [{ type: 'text' as const, text }] });

interface SearchRow extends Record<string, unknown> {
  chunk_id: string;
  document_id: string;
  version_id: string;
  heading: string | null;
  content: string;
  page_from: number | null;
  page_to: number | null;
  title: string;
  source_url: string | null;
  rank: number;
}

async function resolvePage(
  db: Database,
  p: Extract<shared.KnowledgeJobPayload, { type: 'wiki_generate' }>,
) {
  if (p.pageId) {
    const page = await kr.getWikiPage(db, p.pageId);
    if (!page || page.baseId !== p.baseId) throw new Error('Wiki 页面不存在或不属于该知识库');
    return page;
  }
  const title = p.title?.trim() || '未命名页面';
  const baseSlug =
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'page';
  const [ex] = await db
    .select({ id: tWiki.id })
    .from(tWiki)
    .where(sql`${tWiki.baseId} = ${p.baseId} and ${tWiki.slug} = ${baseSlug}`)
    .limit(1);
  return kr.createWikiPage(db, {
    baseId: p.baseId,
    slug: ex ? `${baseSlug}-${Date.now().toString(36).slice(-5)}` : baseSlug,
    title,
  });
}

export async function runWikiGenerate(job: JobRow, deps: SdkJobDeps): Promise<void> {
  const { db, signal } = deps;
  const p = parseJob(job, signal, 'wiki_generate', '只有 wiki_generate 任务可以生成 Wiki');
  const base = await kr.getBase(db, p.baseId);
  if (!base) throw new Error(core.KNOWLEDGE_BASE_NOT_FOUND_MESSAGE);
  const model = deps.config.KNOWLEDGE_WIKI_MODEL;
  if (!model) throw new Error('KNOWLEDGE_WIKI_MODEL 未配置，无法生成 Wiki');

  const page = await resolvePage(db, p);
  const allowedIds = p.sourceDocumentIds ?? [];
  const saved: string[] = [];

  const searchTool = tool(
    'wiki_search',
    'Search the bound knowledge base; returns chunks with ids you can cite.',
    { q: z.string().min(1).max(500), limit: z.number().int().min(1).max(20).optional() },
    async ({ q, limit = 10 }) => {
      const seg = core.segmentForSearch(q);
      if (!seg) return okTool({ hits: [] });
      const idList = sql.join(
        allowedIds.map((id) => sql`${id}`),
        sql`, `,
      );
      const docFilter = allowedIds.length ? sql`and c.document_id in (${idList})` : sql``;
      const rows = await db.execute<SearchRow>(sql`
        select c.id as chunk_id, c.document_id, c.version_id, c.heading, c.content, c.page_from, c.page_to, d.title, d.source_url,
          ts_rank_cd(c.search_vector, plainto_tsquery('simple', ${seg})) as rank
        from knowledge_chunks c join knowledge_documents d on d.id = c.document_id
        where c.base_id = ${p.baseId} and c.enabled and d.current_version_id = c.version_id
          and ${kr.readableDocumentSql('d')} and d.content_kind <> 'wiki'
          and c.search_vector @@ plainto_tsquery('simple', ${seg}) ${docFilter}
        order by rank desc, c.id limit ${limit}
      `);
      const hits = rows.map((r) => ({
        chunkId: r.chunk_id,
        documentId: r.document_id,
        versionId: r.version_id,
        title: r.title,
        heading: r.heading,
        quote: r.content.slice(0, 1200),
        pageFrom: r.page_from,
        pageTo: r.page_to,
        sourceUrl: r.source_url,
        score: Number(r.rank),
      }));
      return okTool({ hits });
    },
  );
  const readTool = tool(
    'wiki_read',
    'Read the current version of one document as markdown.',
    { documentId: z.string().min(1) },
    async ({ documentId }) => {
      if (allowedIds.length > 0 && !allowedIds.includes(documentId))
        return errTool('DOCUMENT_NOT_IN_SCOPE: 该文档不在本次生成范围内');
      const doc = await kr.getReadableDocument(db, p.baseId, documentId);
      if (!doc?.currentVersionId) return errTool('DOCUMENT_NOT_FOUND: 文档不存在或尚未就绪');
      const mdPath = core.knowledgeVersionMarkdownPath(
        deps.config.KNOWLEDGE_DIR,
        doc.id,
        doc.currentVersionId,
      );
      const md = await Bun.file(mdPath)
        .text()
        .catch(() => null);
      if (md === null) return errTool('DOCUMENT_NOT_FOUND: 文档不存在或尚未就绪');
      const truncated = md.length > 20_000;
      return okTool({
        documentId: doc.id,
        versionId: doc.currentVersionId,
        title: doc.title,
        sourceUrl: doc.sourceUrl,
        markdown: truncated ? md.slice(0, 20_000) : md,
        truncated,
      });
    },
  );
  const saveTool = tool(
    'wiki_save_draft',
    'Save the full markdown draft for the bound page. Does not publish it.',
    { markdown: z.string().min(1), sourceChunkIds: z.array(z.string().min(1)).min(1) },
    async ({ markdown, sourceChunkIds }) => {
      try {
        if (signal.aborted) throw new KnowledgeCancelled();
        if (!sourceChunkIds.length)
          throw new Error('MODEL_SOURCE_REQUIRED: 模型草稿必须引用至少一个来源 chunk');
        if ((await kr.getJob(db, job.id))?.status !== 'running')
          throw new Error('任务已结束，拒绝写入草稿');
        const conds = [
          inArray(tChunks.id, sourceChunkIds),
          eq(tChunks.baseId, p.baseId),
          eq(tChunks.enabled, true),
          sql`${tChunks.versionId} = ${tDocs.currentVersionId}`,
          sql`${tDocs.contentKind} <> 'wiki'`,
          kr.readableDocumentSql('knowledge_documents'),
          ...(allowedIds.length ? [inArray(tChunks.documentId, allowedIds)] : []),
        ];
        const chunks = await db
          .select({ id: tChunks.id })
          .from(tChunks)
          .innerJoin(tDocs, eq(tDocs.id, tChunks.documentId))
          .where(and(...conds));
        if (chunks.length !== new Set(sourceChunkIds).size) {
          const found = new Set(chunks.map((c) => c.id));
          throw new Error(
            `无效引用 chunkId: ${sourceChunkIds.filter((id) => !found.has(id)).join(', ')}`,
          );
        }
        const ver = await kr.saveWikiDraft(db, page.id, {
          markdown,
          sourceChunkIds: chunks.map((c) => c.id),
          model,
          generatedBy: 'sdk',
        });
        if (!ver) throw new Error('Wiki 页面不存在，可能已被删除');
        saved.push(ver.id);
        return okTool({ pageId: page.id, versionId: ver.id, saved: true });
      } catch (err) {
        return errTool(shared.errorText(err));
      }
    },
  );
  const server = createSdkMcpServer({
    name: 'knowledge',
    version: '1.0.0',
    tools: [searchTool, readTool, saveTool],
  });
  const prompt = [
    `你是知识库《${base.name}》的 Wiki 编辑。请为页面「${page.title}」撰写 Markdown 草稿。`,
    '步骤：先用 wiki_search 检索证据，必要时用 wiki_read 阅读原文，最后用 wiki_save_draft 提交完整草稿。',
    '草稿必须基于检索到的内容，不得编造；sourceChunkIds 必须列出至少一个实际引用到的 chunkId。',
    '只提交一次草稿，提交后不要再修改。',
    ...(p.instruction ? [`补充要求：${p.instruction}`] : []),
    ...(allowedIds.length ? [`只允许使用这些文档：${allowedIds.join(', ')}`] : []),
  ].join('\n');

  try {
    await runTextQuery(deps, {
      dir: 'wiki-sdk',
      jobId: job.id,
      model,
      maxTurns: 12,
      maxBudgetUsd: 0.5,
      prompt,
      extra: { mcpServers: { knowledge: server }, allowedTools: WIKI_TOOLS },
    });
    if (!saved.length) throw new Error('模型没有保存任何草稿');
  } catch (err) {
    if (signal.aborted || err instanceof KnowledgeCancelled) throw new KnowledgeCancelled();
    throw err;
  }
}

const OVERVIEW_SLUG = 'overview';
const OVERVIEW_INSTRUCTION =
  '这是知识库的索引页：概括知识库主题与主要文档，给出推荐阅读顺序；只为实际检索到的当前内容建立引用。';

async function pendingJobPayloads(db: Database, where: ReturnType<typeof and>) {
  const rows = await db.select({ payload: tJobs.payload }).from(tJobs).where(where);
  return rows.flatMap((r) => {
    const p = shared.knowledgeJobPayloadSchema.safeParse(r.payload);
    return p.success ? [p.data] : [];
  });
}

export async function triggerPostIngestSdkJobs(
  deps: {
    db: Database;
    logger: { warn: (obj: Record<string, unknown>, msg: string) => void };
    onWikiUpdate?: ((input: { baseId: string; jobIds: string[] }) => Promise<void>) | undefined;
    summaryModel?: string | undefined;
    onSummaryJobs?: ((input: { baseId: string; jobIds: string[] }) => Promise<void>) | undefined;
  },
  base: BaseRow,
  doc: DocRow,
  published: DocRow,
): Promise<void> {
  if (doc.contentKind !== 'document') return;
  const { db, logger } = deps;
  const active = inArray(tJobs.status, ['queued', 'running']);

  const linked = await db
    .select({ pageId: tWikiSrc.pageId })
    .from(tWikiSrc)
    .where(eq(tWikiSrc.documentId, doc.id));
  if (linked.length) await kr.markWikiStaleByDocument(db, doc.id);
  if (base.settings.wikiAutoUpdate) {
    if (!deps.onWikiUpdate) {
      logger.warn(
        { baseId: base.id, documentId: doc.id },
        'wikiAutoUpdate 已开启但 worker 未注入 onWikiUpdate，仅标记 stale',
      );
    } else {
      const related = new Set(linked.map((r) => r.pageId));
      const ovW = and(eq(tWiki.baseId, base.id), eq(tWiki.slug, OVERVIEW_SLUG));
      const findOv = async () => (await db.select().from(tWiki).where(ovW).limit(1))[0] ?? null;
      let ov = await findOv();
      if (!ov && (await kr.listWikiPages(db, base.id, { limit: 1 }))?.items.length === 0)
        ov = await kr
          .createWikiPage(db, { baseId: base.id, slug: OVERVIEW_SLUG, title: '知识库概览' })
          .catch(findOv);
      if (ov) {
        related.add(ov.id);
        if (ov.status !== 'draft')
          await db
            .update(tWiki)
            .set({ status: 'stale', updatedAt: new Date() })
            .where(eq(tWiki.id, ov.id));
      }
      if (related.size) {
        const pend = await pendingJobPayloads(
          db,
          and(eq(tJobs.baseId, base.id), eq(tJobs.type, 'wiki_generate'), active),
        );
        const busy = new Set(
          pend.flatMap((p) => (p.type === 'wiki_generate' && p.pageId ? [p.pageId] : [])),
        );
        const jobIds: string[] = [];
        for (const pageId of related) {
          if (busy.has(pageId)) continue;
          const payload = {
            type: 'wiki_generate' as const,
            baseId: base.id,
            pageId,
            ...(pageId === ov?.id ? { instruction: OVERVIEW_INSTRUCTION } : {}),
          };
          const j = await kr.createJob(db, {
            type: 'wiki_generate',
            baseId: base.id,
            documentId: null,
            sourceId: null,
            payload,
          });
          jobIds.push(j.id);
        }
        if (jobIds.length) {
          await deps
            .onWikiUpdate({ baseId: base.id, jobIds })
            .catch((err: unknown) =>
              logger.warn(
                { err, baseId: base.id, jobIds },
                'wiki job enqueue failed; awaiting reconcile',
              ),
            );
        }
      }
    }
  }

  const vid = published.currentVersionId;
  if (!deps.summaryModel || !deps.onSummaryJobs || !vid) return;
  for (const kind of ['summary', 'tag_generate'] as const) {
    const on = kind === 'summary' ? base.settings.autoSummary : base.settings.autoTag;
    if (on !== true) continue;
    const pend = await pendingJobPayloads(
      db,
      and(eq(tJobs.documentId, published.id), eq(tJobs.type, kind), active),
    );
    if (pend.some((p) => p.type === kind && p.versionId === vid)) continue;
    const payload = {
      type: kind,
      baseId: base.id,
      documentId: published.id,
      versionId: vid,
    } as const;
    const inp = { type: kind, baseId: base.id, documentId: published.id, sourceId: null, payload };
    const job =
      kind === 'summary'
        ? await db.transaction(async (tx) =>
            (await kr.beginDocumentSummary(tx, published.id, vid, 'pending', vid))
              ? kr.createJob(tx, inp)
              : null,
          )
        : await kr.createJob(db, inp);
    if (!job) continue;
    try {
      await deps.onSummaryJobs({ baseId: base.id, jobIds: [job.id] });
    } catch (err) {
      if (kind === 'summary') {
        const cur = await kr.getDocument(db, published.id);
        if (cur?.summaryStatus === 'pending' && cur.summaryVersionId === vid) {
          const none = {
            summaryStatus: 'none' as const,
            summaryVersionId: vid,
            summary: null,
            summaryGeneratedAt: null,
            summaryError: null,
          };
          await kr.setDocumentSummary(db, published.id, none, vid).catch(() => undefined);
        }
      }
      logger.warn(
        { err, baseId: base.id, jobIds: [job.id] },
        `${kind === 'summary' ? 'summary' : 'tag'} job enqueue failed; awaiting reconcile`,
      );
    }
  }
}
