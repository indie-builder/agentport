import { mkdir, mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import {
  KNOWLEDGE_BASE_NOT_FOUND_MESSAGE,
  KNOWLEDGE_DOCUMENT_MISSING_MESSAGE,
  knowledgeVersionMarkdownPath,
  segmentForSearch,
} from '@agentport/core';
import { type Database, repo, schema } from '@agentport/db';
import {
  DOCUMENT_NO_CONTENT_MESSAGE,
  DOCUMENT_UNREADABLE_MESSAGE,
  errorText,
  KNOWLEDGE_IMAGE_MAX_BYTES,
  type KnowledgeImageProcessing,
  knowledgeJobPayloadSchema,
  SUMMARY_CANCELLED_MESSAGE,
  SUMMARY_DOCUMENT_DISABLED_MESSAGE,
  SUMMARY_DOCUMENT_NO_VERSION_MESSAGE,
  TAGGING_DOCUMENT_DISABLED_MESSAGE,
  TAGGING_DOCUMENT_NO_VERSION_MESSAGE,
} from '@agentport/shared';
import {
  createSdkMcpServer,
  type Options,
  query,
  type SDKResultSuccess,
  type SDKUserMessage,
  tool,
} from '@anthropic-ai/claude-agent-sdk';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  hermeticQueryOptions,
  ONE_SHOT_NO_RESULT_MESSAGE,
  type OneShotQueryFn,
  type OneShotSdkOutcome,
  requireOneShotSuccess,
  resolveTmpDir,
  runOneShotSdkQuery,
} from '../one-shot-sdk.js';
import { checkAborted, KnowledgeCancelled } from './ingestion-core.js';
import { assertUsableImage } from './parsing.js';

type JobRow = typeof schema.knowledgeJobs.$inferSelect;
const CONTENT_LIMIT = 12_000;
const IMAGE_DESCRIPTION_CANCELLED = '图片描述已取消';
const imageOutputSchema = z.object({ text: z.string() });
const IMAGE_OUTPUT_FORMAT = {
  type: 'json_schema' as const,
  schema: {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
    additionalProperties: false,
  },
};

async function runKnowledgeOneShot<
  TPrompt extends string | AsyncIterable<SDKUserMessage> = string,
>(input: {
  signal: AbortSignal;
  cwd: string;
  createDir?: boolean;
  prompt: TPrompt;
  model: string;
  anthropicBaseUrl: string | undefined;
  maxTurns: number;
  maxBudgetUsd: number;
  queryFn?: OneShotQueryFn<TPrompt> | undefined;
  mcpServers?: Options['mcpServers'];
  allowedTools?: string[];
  outputFormat?: Options['outputFormat'];
  onSuccessFrame?: (message: SDKResultSuccess) => void;
}): Promise<OneShotSdkOutcome> {
  if (input.createDir) await mkdir(input.cwd, { recursive: true, mode: 0o700 });
  const runQuery = input.queryFn ?? query;
  return runOneShotSdkQuery({
    signal: input.signal,
    cwd: input.cwd,
    create: (controller) =>
      runQuery({
        prompt: input.prompt,
        options: hermeticQueryOptions({
          model: input.model,
          cwd: input.cwd,
          anthropicBaseUrl: input.anthropicBaseUrl,
          maxTurns: input.maxTurns,
          maxBudgetUsd: input.maxBudgetUsd,
          abortController: controller,
          ...(input.mcpServers ? { mcpServers: input.mcpServers } : {}),
          ...(input.allowedTools ? { allowedTools: input.allowedTools } : {}),
          ...(input.outputFormat ? { outputFormat: input.outputFormat } : {}),
        }),
      }),
    ...(input.onSuccessFrame ? { onSuccessFrame: input.onSuccessFrame } : {}),
  });
}

async function requireKnowledgeOneShot(
  input: Parameters<typeof runKnowledgeOneShot<string>>[0],
): Promise<void> {
  requireOneShotSuccess(
    await runKnowledgeOneShot({ ...input, createDir: true }),
    () => new KnowledgeCancelled(),
  );
}

type DocAiDeps = {
  db: Database;
  config: {
    KNOWLEDGE_DIR: string;
    KNOWLEDGE_SUMMARY_MODEL?: string | undefined;
    ANTHROPIC_BASE_URL: string | undefined;
  };
  signal: AbortSignal;
  queryFn?: OneShotQueryFn<string>;
};

const writeSummaryFailure = (
  db: Database,
  documentId: string,
  versionId: string,
  summaryError: string,
) =>
  repo.knowledge.setDocumentSummary(
    db,
    documentId,
    {
      summaryStatus: 'failed',
      summaryVersionId: versionId,
      summary: null,
      summaryGeneratedAt: null,
      summaryError,
    },
    versionId,
  );

async function prepareDocAiJob<K extends 'summary' | 'tag_generate'>(
  job: JobRow,
  deps: DocAiDeps,
  kind: K,
  messages: {
    wrongType: string;
    disabled: string;
    noVersion: string;
    mismatch: string;
    noModel: string;
    onVersionError?: (documentId: string, versionId: string, message: string) => Promise<unknown>;
  },
) {
  checkAborted(deps.signal);
  const payload = knowledgeJobPayloadSchema.parse(job.payload);
  if (payload.type !== kind) throw new Error(messages.wrongType);
  const document = await repo.knowledge.getDocument(deps.db, payload.documentId);
  if (!document || document.baseId !== payload.baseId)
    throw new Error(KNOWLEDGE_DOCUMENT_MISSING_MESSAGE);
  if (document.status === 'disabled' || document.disabledReason !== null)
    throw new Error(messages.disabled);
  if (!document.currentVersionId) throw new Error(messages.noVersion);
  const versionId = payload.versionId ?? document.currentVersionId;
  const failVersion = async (message: string): Promise<never> => {
    await messages.onVersionError?.(document.id, versionId, message);
    throw new Error(message);
  };
  if (!(await repo.knowledge.isDocumentReadable(deps.db, document.id)))
    return failVersion(DOCUMENT_UNREADABLE_MESSAGE);
  if (payload.versionId !== undefined && document.currentVersionId !== payload.versionId)
    return failVersion(messages.mismatch);
  const model = deps.config.KNOWLEDGE_SUMMARY_MODEL;
  if (!model) return failVersion(messages.noModel);
  return { document, versionId, model };
}

function runDocAiText(
  jobId: string,
  deps: DocAiDeps,
  prompt: string,
  model: string,
  subdir: string,
  maxBudgetUsd: number,
  onResult: (result: string) => void,
) {
  return requireKnowledgeOneShot({
    signal: deps.signal,
    cwd: join(deps.config.KNOWLEDGE_DIR, subdir, jobId),
    prompt,
    model,
    anthropicBaseUrl: deps.config.ANTHROPIC_BASE_URL,
    maxTurns: 1,
    maxBudgetUsd,
    queryFn: deps.queryFn,
    onSuccessFrame: (message) => onResult(message.result),
  });
}

export async function runKnowledgeSummary(job: JobRow, deps: DocAiDeps): Promise<void> {
  const { db, signal } = deps;
  const { document, versionId, model } = await prepareDocAiJob(job, deps, 'summary', {
    wrongType: '只有 summary 任务可以生成文档摘要',
    disabled: SUMMARY_DOCUMENT_DISABLED_MESSAGE,
    noVersion: SUMMARY_DOCUMENT_NO_VERSION_MESSAGE,
    mismatch: '文档版本已变化，请重新生成',
    noModel: '摘要模型未配置(KNOWLEDGE_SUMMARY_MODEL)',
    onVersionError: (docId, verId, message) => writeSummaryFailure(db, docId, verId, message),
  });
  let summary: string | null = null;
  try {
    const content = await repo.knowledge.readVersionText(db, versionId, CONTENT_LIMIT);
    if (content === '') throw new Error(DOCUMENT_NO_CONTENT_MESSAGE);
    await repo.knowledge.beginDocumentSummary(db, document.id, versionId, 'generating', versionId);
    await runDocAiText(
      job.id,
      deps,
      `请为文档《${document.title}》撰写摘要。\n输出不超过约 200 字的中文摘要，只输出摘要正文，不要标题、Markdown 标记或额外解释。\n\n${content}`,
      model,
      'summary-sdk',
      0.2,
      (raw) => {
        const text = raw.trim();
        if (text !== '') summary = text;
      },
    );
    if (summary === null) throw new Error('SDK 没有返回摘要内容');
    await repo.knowledge.setDocumentSummary(
      db,
      document.id,
      {
        summary,
        summaryStatus: 'ready',
        summaryVersionId: versionId,
        summaryGeneratedAt: new Date(),
        summaryError: null,
      },
      versionId,
    );
  } catch (err) {
    const cancelled = signal.aborted || err instanceof KnowledgeCancelled;
    await writeSummaryFailure(
      db,
      document.id,
      versionId,
      cancelled ? SUMMARY_CANCELLED_MESSAGE : errorText(err).slice(0, 500),
    ).catch(() => undefined);
    if (cancelled) throw new KnowledgeCancelled();
    throw err;
  }
}

export async function runKnowledgeTagging(job: JobRow, deps: DocAiDeps): Promise<void> {
  const { db } = deps;
  const { document, versionId, model } = await prepareDocAiJob(job, deps, 'tag_generate', {
    wrongType: '只有 tag_generate 任务可以生成文档标签',
    disabled: TAGGING_DOCUMENT_DISABLED_MESSAGE,
    noVersion: TAGGING_DOCUMENT_NO_VERSION_MESSAGE,
    mismatch: '文档版本已变化，标签未更新',
    noModel: '标签模型未配置(KNOWLEDGE_SUMMARY_MODEL)',
  });
  const content =
    document.summary !== null && document.summaryVersionId === versionId
      ? `${document.title}\n\n${document.summary}`
      : await repo.knowledge.readVersionText(db, versionId, CONTENT_LIMIT);
  if (content.trim() === '') throw new Error(DOCUMENT_NO_CONTENT_MESSAGE);

  let names: string[] | null = null;
  await runDocAiText(
    job.id,
    deps,
    `请为文档《${document.title}》生成 3-8 个简洁的中文标签。\n只输出一个 JSON 字符串数组，例如 ["标签一","标签二"]；不要解释，不要 Markdown 代码块。\n\n${content}`,
    model,
    'tagging-sdk',
    0.1,
    (raw) => {
      const parsed: unknown = JSON.parse(
        raw
          .trim()
          .replace(/^```(?:json)?\s*/i, '')
          .replace(/\s*```$/, ''),
      );
      if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string'))
        throw new Error('标签结果不是 JSON 字符串数组');
      names = [...new Set(parsed.map((item) => item.trim().slice(0, 64)).filter(Boolean))].slice(
        0,
        8,
      );
    },
  );
  if (names === null) throw new Error('SDK 没有返回标签');
  if ((names as string[]).length < 3) throw new Error('SDK 返回的有效标签少于 3 个');
  const latest = await repo.knowledge.getDocument(db, document.id);
  if (latest?.currentVersionId !== versionId) throw new Error('文档版本已变化，标签未更新');
  const rows = await repo.knowledge.upsertTags(db, document.baseId, names);
  await repo.knowledge.replaceAutoTags(
    db,
    document.id,
    rows.map((row) => row.id),
  );
}

async function runImageAction(input: {
  action: 'ocr' | 'caption';
  instruction: string;
  mimeType: string;
  dataBase64: string;
  model: string;
  signal: AbortSignal;
  queryFn?: OneShotQueryFn<string | AsyncIterable<SDKUserMessage>>;
  anthropicBaseUrl: string | undefined;
}): Promise<{ text: string | null; warning: string | null }> {
  if (input.signal.aborted) throw new Error(IMAGE_DESCRIPTION_CANCELLED);
  const cwd = await mkdtemp(join(resolveTmpDir(), 'pace-knowledge-image-'));
  const prompt = (async function* (): AsyncGenerator<SDKUserMessage, void> {
    yield {
      type: 'user',
      message: {
        role: 'user',
        content: [
          { type: 'text', text: input.instruction },
          {
            type: 'image',
            source: {
              type: 'base64',
              media_type: input.mimeType as 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp',
              data: input.dataBase64,
            },
          },
        ],
      },
      parent_tool_use_id: null,
    };
  })();
  let value: string | null = null;
  try {
    const outcome = await runKnowledgeOneShot({
      signal: input.signal,
      cwd,
      prompt,
      model: input.model,
      anthropicBaseUrl: input.anthropicBaseUrl,
      maxTurns: 2,
      maxBudgetUsd: 0.5,
      queryFn: input.queryFn,
      outputFormat: IMAGE_OUTPUT_FORMAT,
      onSuccessFrame: (message) => {
        const parsed = imageOutputSchema.safeParse(message.structured_output);
        const text = parsed.success ? parsed.data.text.trim() : '';
        if (text !== '') value = text;
      },
    });
    if (outcome.status === 'aborted') throw new Error(IMAGE_DESCRIPTION_CANCELLED);
    if (outcome.status === 'no_result')
      return { text: null, warning: `${input.action}: ${ONE_SHOT_NO_RESULT_MESSAGE}` };
    if (outcome.status === 'failure')
      return { text: null, warning: `${input.action}: ${outcome.message}` };
    return value === null
      ? { text: null, warning: `${input.action}: 输出为空` }
      : { text: value, warning: null };
  } catch (err) {
    if (input.signal.aborted) throw new Error(IMAGE_DESCRIPTION_CANCELLED);
    return { text: null, warning: `${input.action}: ${errorText(err)}`.slice(0, 300) };
  }
}

export async function describeKnowledgeImage(
  input: {
    image: { mimeType: string; data: Uint8Array };
    settings: KnowledgeImageProcessing;
    signal: AbortSignal;
  },
  deps: {
    queryFn?: OneShotQueryFn<string | AsyncIterable<SDKUserMessage>>;
    anthropicBaseUrl: string | undefined;
  },
): Promise<{ ocr: string | null; caption: string | null; warnings: string[] }> {
  const { settings, signal } = input;
  if (signal.aborted) throw new Error(IMAGE_DESCRIPTION_CANCELLED);
  await assertUsableImage(input.image);
  if (!settings.enabled) throw new Error('图片处理未启用');
  if (!settings.model) throw new Error('图片处理缺少视觉模型');
  if (input.image.data.length > KNOWLEDGE_IMAGE_MAX_BYTES) throw new Error('图片超过 5MiB');
  const suffix = settings.customInstructions.trim()
    ? `\n补充要求：${settings.customInstructions.trim()}`
    : '';
  const dataBase64 = Buffer.from(input.image.data).toString('base64');
  const result: { ocr: string | null; caption: string | null; warnings: string[] } = {
    ocr: null,
    caption: null,
    warnings: [],
  };
  for (const action of ['ocr', 'caption'] as const) {
    if (!(action === 'ocr' ? settings.ocrEnabled : settings.captionEnabled)) continue;
    if (signal.aborted) throw new Error(IMAGE_DESCRIPTION_CANCELLED);
    const instruction =
      action === 'ocr'
        ? `识别图片中的全部文字，按阅读顺序输出纯文本；没有文字时 text 返回空字符串。只返回 JSON。${suffix}`
        : `描述这张图片的内容、结构与关键信息，使用${settings.descriptionLanguage}。只返回 JSON。${suffix}`;
    const output = await runImageAction({
      action,
      instruction,
      mimeType: input.image.mimeType,
      dataBase64,
      model: settings.model,
      signal,
      ...(deps.queryFn === undefined ? {} : { queryFn: deps.queryFn }),
      anthropicBaseUrl: deps.anthropicBaseUrl,
    });
    result[action] = output.text;
    if (output.warning) result.warnings.push(output.warning);
  }
  return result;
}

const WIKI_ALLOWED_TOOLS = ['wiki_search', 'wiki_read', 'wiki_save_draft'].map(
  (name) => `mcp__knowledge__${name}`,
);
const toolText = (value: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(value) }],
});
const toolError = (message: string) => ({
  isError: true,
  content: [{ type: 'text' as const, text: message }],
});

export type WikiQueryFn = OneShotQueryFn<string>;

export async function runWikiGenerate(
  job: JobRow,
  deps: {
    db: Database;
    config: {
      KNOWLEDGE_DIR: string;
      KNOWLEDGE_WIKI_MODEL?: string | undefined;
      ANTHROPIC_BASE_URL: string | undefined;
    };
    signal: AbortSignal;
    queryFn?: WikiQueryFn;
  },
): Promise<void> {
  const { db, signal } = deps;
  checkAborted(signal);
  const payload = knowledgeJobPayloadSchema.parse(job.payload);
  if (payload.type !== 'wiki_generate') throw new Error('只有 wiki_generate 任务可以生成 Wiki');
  const base = await repo.knowledge.getBase(db, payload.baseId);
  if (!base) throw new Error(KNOWLEDGE_BASE_NOT_FOUND_MESSAGE);
  const model = deps.config.KNOWLEDGE_WIKI_MODEL;
  if (!model) throw new Error('KNOWLEDGE_WIKI_MODEL 未配置，无法生成 Wiki');

  let page = payload.pageId ? await repo.knowledge.getWikiPage(db, payload.pageId) : null;
  if (payload.pageId && (!page || page.baseId !== payload.baseId))
    throw new Error('Wiki 页面不存在或不属于该知识库');
  if (!page) {
    const title = payload.title?.trim() || '未命名页面';
    const baseSlug =
      title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 60) || 'page';
    const [existing] = await db
      .select({ id: schema.knowledgeWikiPages.id })
      .from(schema.knowledgeWikiPages)
      .where(
        and(
          eq(schema.knowledgeWikiPages.baseId, payload.baseId),
          eq(schema.knowledgeWikiPages.slug, baseSlug),
        ),
      )
      .limit(1);
    page = await repo.knowledge.createWikiPage(db, {
      baseId: payload.baseId,
      slug: existing ? `${baseSlug}-${Date.now().toString(36).slice(-5)}` : baseSlug,
      title,
    });
  }
  const knowledgeDir = deps.config.KNOWLEDGE_DIR;
  const allowedDocumentIds = payload.sourceDocumentIds ?? [];
  const savedVersions: string[] = [];

  const server = createSdkMcpServer({
    name: 'knowledge',
    version: '1.0.0',
    tools: [
      tool(
        'wiki_search',
        'Search the bound knowledge base; returns chunks with ids you can cite.',
        { q: z.string().min(1).max(500), limit: z.number().int().min(1).max(20).optional() },
        async (args) => {
          const segmented = segmentForSearch(args.q);
          if (segmented.length === 0) return toolText({ hits: [] });
          const docFilter =
            allowedDocumentIds.length > 0
              ? sql`and c.document_id in (${sql.join(
                  allowedDocumentIds.map((id) => sql`${id}`),
                  sql`, `,
                )})`
              : sql``;
          const rows = await db.execute<{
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
          }>(sql`
            select c.id as chunk_id, c.document_id, c.version_id, c.heading, c.content, c.page_from, c.page_to, d.title, d.source_url,
              ts_rank_cd(c.search_vector, plainto_tsquery('simple', ${segmented})) as rank
            from knowledge_chunks c join knowledge_documents d on d.id = c.document_id
            where c.base_id = ${payload.baseId} and c.enabled and d.current_version_id = c.version_id
              and ${repo.knowledge.readableDocumentSql('d')} and d.content_kind <> 'wiki'
              and c.search_vector @@ plainto_tsquery('simple', ${segmented}) ${docFilter}
            order by rank desc, c.id limit ${args.limit ?? 10}
          `);
          return toolText({
            hits: rows.map((r) => ({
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
            })),
          });
        },
      ),
      tool(
        'wiki_read',
        'Read the current version of one document as markdown.',
        { documentId: z.string().min(1) },
        async (args) => {
          if (allowedDocumentIds.length > 0 && !allowedDocumentIds.includes(args.documentId))
            return toolError('DOCUMENT_NOT_IN_SCOPE: 该文档不在本次生成范围内');
          const doc = await repo.knowledge.getReadableDocument(db, payload.baseId, args.documentId);
          const markdown = doc?.currentVersionId
            ? await Bun.file(
                knowledgeVersionMarkdownPath(knowledgeDir, doc.id, doc.currentVersionId),
              )
                .text()
                .catch(() => null)
            : null;
          if (!doc?.currentVersionId || markdown === null)
            return toolError('DOCUMENT_NOT_FOUND: 文档不存在或尚未就绪');
          const truncated = markdown.length > 20_000;
          return toolText({
            documentId: doc.id,
            versionId: doc.currentVersionId,
            title: doc.title,
            sourceUrl: doc.sourceUrl,
            markdown: truncated ? markdown.slice(0, 20_000) : markdown,
            truncated,
          });
        },
      ),
      tool(
        'wiki_save_draft',
        'Save the full markdown draft for the bound page. Does not publish it.',
        { markdown: z.string().min(1), sourceChunkIds: z.array(z.string().min(1)).min(1) },
        async (args) => {
          try {
            checkAborted(signal);
            const sourceChunkIds = args.sourceChunkIds ?? [];
            if (sourceChunkIds.length === 0)
              throw new Error('MODEL_SOURCE_REQUIRED: 模型草稿必须引用至少一个来源 chunk');
            if ((await repo.knowledge.getJob(db, job.id))?.status !== 'running')
              throw new Error('任务已结束，拒绝写入草稿');
            const rows = await db
              .select({ id: schema.knowledgeChunks.id })
              .from(schema.knowledgeChunks)
              .innerJoin(
                schema.knowledgeDocuments,
                eq(schema.knowledgeDocuments.id, schema.knowledgeChunks.documentId),
              )
              .where(
                and(
                  inArray(schema.knowledgeChunks.id, sourceChunkIds),
                  eq(schema.knowledgeChunks.baseId, payload.baseId),
                  eq(schema.knowledgeChunks.enabled, true),
                  sql`${schema.knowledgeChunks.versionId} = ${schema.knowledgeDocuments.currentVersionId}`,
                  sql`${schema.knowledgeDocuments.contentKind} <> 'wiki'`,
                  repo.knowledge.readableDocumentSql('knowledge_documents'),
                  ...(allowedDocumentIds.length > 0
                    ? [inArray(schema.knowledgeChunks.documentId, allowedDocumentIds)]
                    : []),
                ),
              );
            if (rows.length !== new Set(sourceChunkIds).size) {
              const found = new Set(rows.map((r) => r.id));
              throw new Error(
                `无效引用 chunkId: ${sourceChunkIds.filter((id) => !found.has(id)).join(', ')}`,
              );
            }
            const version = await repo.knowledge.saveWikiDraft(db, page.id, {
              markdown: args.markdown,
              sourceChunkIds: rows.map((r) => r.id),
              model,
              generatedBy: 'sdk',
            });
            if (!version) throw new Error('Wiki 页面不存在，可能已被删除');
            savedVersions.push(version.id);
            return toolText({ pageId: page.id, versionId: version.id, saved: true });
          } catch (err) {
            return toolError(errorText(err));
          }
        },
      ),
    ],
  });

  const promptLines = [
    `你是知识库《${base.name}》的 Wiki 编辑。请为页面「${page.title}」撰写 Markdown 草稿。`,
    '步骤：先用 wiki_search 检索证据，必要时用 wiki_read 阅读原文，最后用 wiki_save_draft 提交完整草稿。',
    '草稿必须基于检索到的内容，不得编造；sourceChunkIds 必须列出至少一个实际引用到的 chunkId。',
    '只提交一次草稿，提交后不要再修改。',
    ...(payload.instruction ? [`补充要求：${payload.instruction}`] : []),
    ...(allowedDocumentIds.length > 0
      ? [`只允许使用这些文档：${allowedDocumentIds.join(', ')}`]
      : []),
  ];

  try {
    await requireKnowledgeOneShot({
      signal,
      cwd: join(knowledgeDir, 'wiki-sdk', job.id),
      prompt: promptLines.join('\n'),
      model,
      anthropicBaseUrl: deps.config.ANTHROPIC_BASE_URL,
      mcpServers: { knowledge: server },
      allowedTools: WIKI_ALLOWED_TOOLS,
      maxTurns: 12,
      maxBudgetUsd: 0.5,
      queryFn: deps.queryFn,
    });
    if (savedVersions.length === 0) throw new Error('模型没有保存任何草稿');
  } catch (err) {
    if (signal.aborted || err instanceof KnowledgeCancelled) throw new KnowledgeCancelled();
    throw err;
  }
}
