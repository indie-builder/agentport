import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import * as core from '@agentport/core';
import {
  type Database,
  type knowledgeBases,
  knowledgeChunks as tChunks,
  knowledgeDocuments as tDocs,
  knowledgeJobs as tJobs,
  knowledgeWikiPages as tWiki,
  knowledgeWikiSources as tWikiSrc,
  repo,
} from '@agentport/db';
import * as S from '@agentport/shared';
import { createSdkMcpServer, query, tool } from '@anthropic-ai/claude-agent-sdk';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';

import { type BackgroundProviderConfig, resolveBackgroundProviderEnv } from '../background-provider.js';
import { sdkEnv } from '../config.js';
import {
  hermeticQueryOptions,
  requireOneShotSuccess,
  runOneShotSdkQuery,
  runStructuredSdkQuery,
} from '../one-shot-sdk.js';
import { KnowledgeCancelled } from './connector-kit.js';
import { createJobSpanRecorder, resolveEffectiveProcessOptions, resolveSummaryModel } from './spans.js';

export { assertUsableImage, describeKnowledgeImage } from './image-describe.js';

const kr = repo.knowledge;
type JobRow = typeof tJobs.$inferSelect;
type DocRow = typeof tDocs.$inferSelect;
type BaseRow = typeof knowledgeBases.$inferSelect;
type SdkDeps = {
  db: Database;
  config: {
    KNOWLEDGE_DIR: string;
    KNOWLEDGE_WIKI_MODEL?: string | undefined;
    KNOWLEDGE_SUMMARY_MODEL?: string | undefined;
    ANTHROPIC_BASE_URL: string | undefined;
    provider?: BackgroundProviderConfig | undefined;
  };
  decrypt?: ((payload: string) => Record<string, string> | Promise<Record<string, string>>) | undefined;
  logger?: { warn: (o: Record<string, unknown>, m: string) => void } | undefined;
  signal: AbortSignal;
};

const SUMMARY_SCHEMA = z.object({ summary: z.string() });
const TAGS_SCHEMA = z.object({ tags: z.array(z.string()) });
const QUESTIONS_SCHEMA = z.object({
  items: z.array(z.object({ chunkId: z.string(), questions: z.array(z.string()) })),
});
const PROFILE_SCHEMA = z.object({
  gist: z.string(),
  topics: z.array(z.string()),
  sampleQuestions: z.array(z.string()),
});
const QUESTION_BATCH_CHUNKS = 8;
const QUESTION_BATCH_MAX_CHARS = 10_000;
const QUESTION_CHUNK_EXCERPT_CHARS = 1_500;

function parseJob<T extends S.KnowledgeJobPayload['type']>(job: JobRow, signal: AbortSignal, type: T, msg: string) {
  if (signal.aborted) throw new KnowledgeCancelled();
  const p = S.knowledgeJobPayloadSchema.parse(job.payload);
  if (p.type !== type) throw new Error(msg);
  return p as Extract<S.KnowledgeJobPayload, { type: T }>;
}

async function loadDoc(db: Database, baseId: string, docId: string, disabledMsg: string, noVerMsg: string) {
  const doc = await kr.getDocument(db, docId);
  if (!doc || doc.baseId !== baseId) throw new Error(core.KNOWLEDGE_DOCUMENT_MISSING_MESSAGE);
  if (doc.status === 'disabled' || doc.disabledReason !== null) throw new Error(disabledMsg);
  if (!doc.currentVersionId) throw new Error(noVerMsg);
  return doc;
}

async function askJson<T>(
  deps: SdkDeps,
  tmpPrefix: string,
  model: string,
  outSchema: z.ZodType<T>,
  maxBudgetUsd: number,
  prompt: string,
): Promise<T> {
  const envOverrides = await resolveBackgroundProviderEnv(deps.db, model, deps.config.provider);
  const out = await runStructuredSdkQuery({
    tmpPrefix,
    signal: deps.signal,
    model,
    anthropicBaseUrl: deps.config.ANTHROPIC_BASE_URL,
    ...(envOverrides ? { envOverrides } : {}),
    schema: outSchema,
    maxTurns: 1,
    maxBudgetUsd,
    prompt,
  });
  if (!out.ok)
    throw out.kind === 'aborted' || out.kind === 'timeout' ? new KnowledgeCancelled() : new Error(out.message);
  return out.data;
}

const setSummary = (
  db: Database,
  docId: string,
  vid: string,
  summaryStatus: 'ready' | 'failed' | 'none',
  patch: { summary?: string | null; summaryGeneratedAt?: Date | null; summaryError?: string | null } = {},
) => {
  const data = {
    summaryStatus,
    summaryVersionId: vid,
    summary: null,
    summaryGeneratedAt: null,
    summaryError: null,
    ...patch,
  };
  return kr.setDocumentSummary(db, docId, data, vid);
};

export async function runKnowledgeSummary(job: JobRow, deps: SdkDeps): Promise<void> {
  const { db, config, signal } = deps;
  const spans = createJobSpanRecorder(db, job.id);
  const p = parseJob(job, signal, 'summary', '只有 summary 任务可以生成文档摘要');
  const [dm, nm] = [S.SUMMARY_DOCUMENT_DISABLED_MESSAGE, S.SUMMARY_DOCUMENT_NO_VERSION_MESSAGE];
  const doc = await loadDoc(db, p.baseId, p.documentId, dm, nm);
  const vid = p.versionId;
  try {
    const { model, content } = await spans.recordSpan(
      'load_content',
      async () => {
        if (!(await kr.isDocumentReadable(db, doc.id))) throw new Error(S.DOCUMENT_UNREADABLE_MESSAGE);
        if (doc.currentVersionId !== vid) throw new Error('文档版本已变化，请重新生成');
        const base = await kr.getBase(db, p.baseId);
        const resolved = await resolveSummaryModel(db, base?.settings.summaryModel, config.KNOWLEDGE_SUMMARY_MODEL);
        if (!resolved) throw new Error('摘要模型未配置(KNOWLEDGE_SUMMARY_MODEL)');
        const text = await kr.readVersionText(db, vid, 12_000);
        if (!text) throw new Error(S.DOCUMENT_NO_CONTENT_MESSAGE);
        return { model: resolved, content: text };
      },
      { detail: (r) => `model=${r.model}, chars=${r.content.length}` },
    );
    await kr.beginDocumentSummary(db, doc.id, vid, 'generating', vid);
    const prompt = `请为文档《${doc.title}》撰写摘要。\n输出不超过约 200 字的中文摘要，填入 JSON 的 summary 字段，不要标题、Markdown 标记或额外解释。\n\n${content}`;
    const summary = await spans.recordSpan(
      'generate_summary',
      async () => {
        const text = (
          await askJson(deps, 'pace-knowledge-summary-', model, SUMMARY_SCHEMA, 0.2, prompt)
        ).summary.trim();
        if (!text) throw new Error('SDK 没有返回摘要内容');
        return text;
      },
      { detail: (s) => `chars=${s.length}` },
    );
    await spans.recordSpan('save_summary', () =>
      setSummary(db, doc.id, vid, 'ready', { summary, summaryGeneratedAt: new Date() }),
    );
  } catch (err) {
    const cancelled = signal.aborted || err instanceof KnowledgeCancelled;
    const summaryError = cancelled ? S.SUMMARY_CANCELLED_MESSAGE : S.errorText(err).slice(0, 500);
    await setSummary(db, doc.id, vid, 'failed', { summaryError }).catch(() => undefined);
    throw cancelled ? new KnowledgeCancelled() : err;
  }
}

export async function runKnowledgeTagging(job: JobRow, deps: SdkDeps): Promise<void> {
  const { db, config, signal } = deps;
  const spans = createJobSpanRecorder(db, job.id);
  const p = parseJob(job, signal, 'tag_generate', '只有 tag_generate 任务可以生成文档标签');
  const [dm, nm] = [S.TAGGING_DOCUMENT_DISABLED_MESSAGE, S.TAGGING_DOCUMENT_NO_VERSION_MESSAGE];
  const doc = await loadDoc(db, p.baseId, p.documentId, dm, nm);
  const vid = p.versionId ?? (doc.currentVersionId as string);
  const { model, content } = await spans.recordSpan(
    'load_content',
    async () => {
      if (p.versionId !== undefined && doc.currentVersionId !== p.versionId)
        throw new Error('文档版本已变化，标签未更新');
      if (!(await kr.isDocumentReadable(db, doc.id))) throw new Error(S.DOCUMENT_UNREADABLE_MESSAGE);
      const base = await kr.getBase(db, p.baseId);
      const resolved = await resolveSummaryModel(db, base?.settings.summaryModel, config.KNOWLEDGE_SUMMARY_MODEL);
      if (!resolved) throw new Error('标签模型未配置(KNOWLEDGE_SUMMARY_MODEL)');
      const text =
        doc.summary !== null && doc.summaryVersionId === vid
          ? `${doc.title}\n\n${doc.summary}`
          : await kr.readVersionText(db, vid, 12_000);
      if (!text.trim()) throw new Error(S.DOCUMENT_NO_CONTENT_MESSAGE);
      return { model: resolved, content: text };
    },
    { detail: (r) => `model=${r.model}, chars=${r.content.length}` },
  );
  const prompt = `请为文档《${doc.title}》生成 3-8 个简洁的中文标签，填入 JSON 的 tags 字符串数组。\n\n${content}`;
  const names = await spans.recordSpan(
    'generate_tags',
    async () => {
      const raw = (await askJson(deps, 'pace-knowledge-tagging-', model, TAGS_SCHEMA, 0.1, prompt)).tags;
      const list = [...new Set(raw.map((i) => i.trim().slice(0, 64)).filter(Boolean))].slice(0, 8);
      if (list.length < 3) throw new Error('SDK 返回的有效标签少于 3 个');
      return list;
    },
    { detail: (list) => `tags=${list.length}` },
  );
  await spans.recordSpan('save_tags', async () => {
    if ((await kr.getDocument(db, doc.id))?.currentVersionId !== vid) throw new Error('文档版本已变化，标签未更新');
    const ids = (await kr.upsertTags(db, doc.baseId, names)).map((r) => r.id);
    await kr.replaceAutoTags(db, doc.id, ids);
  });
}

export async function runKnowledgeQuestionGeneration(job: JobRow, deps: SdkDeps): Promise<void> {
  const { db, config, signal } = deps;
  const spans = createJobSpanRecorder(db, job.id);
  const p = parseJob(job, signal, 'question_generate', '只有 question_generate 任务可以生成分块问题');
  const doc = await loadDoc(db, p.baseId, p.documentId, '文档已停用，不能生成问题', '文档还没有可用版本，不能生成问题');
  const vid = p.versionId ?? (doc.currentVersionId as string);
  const { base, model, chunks } = await spans.recordSpan(
    'load_chunks',
    async () => {
      const b = await kr.getBase(db, p.baseId);
      if (!b) throw new Error(core.KNOWLEDGE_BASE_NOT_FOUND_MESSAGE);
      if (p.versionId !== undefined && doc.currentVersionId !== p.versionId)
        throw new Error('文档版本已变化，问题未更新');
      if (!(await kr.isDocumentReadable(db, doc.id))) throw new Error(S.DOCUMENT_UNREADABLE_MESSAGE);
      const resolved = await resolveSummaryModel(db, b.settings.summaryModel, config.KNOWLEDGE_SUMMARY_MODEL);
      if (!resolved) throw new Error('问题生成模型未配置(KNOWLEDGE_SUMMARY_MODEL)');
      const rows = await db
        .select({ id: tChunks.id, content: tChunks.content })
        .from(tChunks)
        .where(
          and(
            eq(tChunks.versionId, vid),
            eq(tChunks.enabled, true),
            eq(tChunks.indexRole, 'leaf'),
            eq(tChunks.kind, 'text'),
          ),
        )
        .orderBy(asc(tChunks.ordinal), asc(tChunks.id));
      return { base: b, model: resolved, chunks: rows.filter((c) => c.content.trim().length > 0) };
    },
    { detail: (r) => `model=${r.model}, chunks=${r.chunks.length}` },
  );
  if (!chunks.length) {
    await spans.recordSkipped('generate_questions', 'no_chunks');
    return;
  }

  const questionCount = base.settings.questionCount ?? 3;
  const batches: Array<typeof chunks> = [];
  let cur: typeof chunks = [];
  let curChars = 0;
  for (const ch of chunks) {
    const len = Math.min(ch.content.length, QUESTION_CHUNK_EXCERPT_CHARS);
    if (cur.length && (cur.length >= QUESTION_BATCH_CHUNKS || curChars + len > QUESTION_BATCH_MAX_CHARS)) {
      batches.push(cur);
      [cur, curChars] = [[], 0];
    }
    cur.push(ch);
    curChars += len;
  }
  if (cur.length) batches.push(cur);

  const generated = await spans.recordSpan(
    'generate_questions',
    async () => {
      const map = new Map<string, string[]>();
      for (const batch of batches) {
        if (signal.aborted) throw new KnowledgeCancelled();
        const validIds = new Set(batch.map((c) => c.id));
        const blocks = batch
          .map((c) => `[chunkId: ${c.id}]\n${c.content.slice(0, QUESTION_CHUNK_EXCERPT_CHARS)}`)
          .join('\n\n---\n\n');
        const prompt = [
          `你是知识库检索增强助手。请为文档《${doc.title}》的每个分块生成最多 ${questionCount} 个用户可能会提问的简洁中文问题。`,
          '问题必须严格基于对应分块内容，不编造事实；输出 JSON 的 items 数组，每项包含 chunkId 与 questions 字符串数组。',
          '',
          blocks,
        ].join('\n');
        const res = await askJson(deps, 'pace-knowledge-questions-', model, QUESTIONS_SCHEMA, 0.25, prompt);
        for (const item of res.items) {
          if (!validIds.has(item.chunkId)) continue;
          const qs = [...new Set(item.questions.map((q) => q.trim().slice(0, 500)).filter(Boolean))].slice(
            0,
            questionCount,
          );
          if (qs.length) map.set(item.chunkId, qs);
        }
      }
      return map;
    },
    { detail: (m) => `batches=${batches.length}, matchedChunks=${m.size}` },
  );
  if (!generated.size) {
    await spans.recordSkipped('save_and_reembed', 'no_questions');
    return;
  }
  await spans.recordSpan(
    'save_and_reembed',
    async () => {
      if ((await kr.getDocument(db, doc.id))?.currentVersionId !== vid) throw new Error('文档版本已变化，问题未更新');
      const updated: Array<{ id: string; text: string }> = [];
      const now = new Date();
      for (const ch of chunks) {
        const qs = generated.get(ch.id);
        if (!qs) continue;
        const indexText = core.composeChunkIndexText(ch.content, qs);
        await db
          .update(tChunks)
          .set({ generatedQuestions: qs, searchText: core.segmentForSearch(indexText), updatedAt: now })
          .where(eq(tChunks.id, ch.id));
        updated.push({ id: ch.id, text: indexText });
      }

      const prof = await kr.getModelProfileWithSecret(db, base.embeddingProfileId);
      if (!prof || prof.kind !== 'embedding' || !prof.enabled) return updated.length;
      const decrypt = deps.decrypt;
      if (prof.secretsEncrypted && !decrypt) return updated.length;
      const apiKey = prof.secretsEncrypted && decrypt ? (await decrypt(prof.secretsEncrypted)).apiKey : undefined;
      const embProfile = { ...prof, dimensions: S.KNOWLEDGE_EMBEDDING_DIMENSIONS, ...(apiKey && { apiKey }) };
      try {
        for (let off = 0; off < updated.length; off += 32) {
          if (signal.aborted) throw new KnowledgeCancelled();
          const slice = updated.slice(off, off + 32);
          const vecs = await core.embedTexts(
            embProfile,
            slice.map((u) => u.text),
            signal,
            'search_document',
          );
          await kr.patchChunkEmbeddings(
            db,
            slice.map((u, i) => ({ id: u.id, embedding: vecs[i] ?? null })),
          );
        }
      } catch (err) {
        if (signal.aborted || err instanceof KnowledgeCancelled) throw new KnowledgeCancelled();
        deps.logger?.warn({ err, baseId: base.id, documentId: doc.id }, 'question generation re-embed failed');
      }
      return updated.length;
    },
    { detail: (n) => `updatedChunks=${n}` },
  );
}

export async function runKnowledgeBaseProfile(job: JobRow, deps: SdkDeps): Promise<void> {
  const { db, config, signal } = deps;
  const spans = createJobSpanRecorder(db, job.id);
  const p = parseJob(job, signal, 'profile_generate', '只有 profile_generate 任务可以生成知识库画像');
  const { base, model, samples } = await spans.recordSpan(
    'sample_documents',
    async () => {
      const b = await kr.getBase(db, p.baseId);
      if (!b) throw new Error(core.KNOWLEDGE_BASE_NOT_FOUND_MESSAGE);
      const resolved = await resolveSummaryModel(db, b.settings.summaryModel, config.KNOWLEDGE_SUMMARY_MODEL);
      if (!resolved) throw new Error('画像生成模型未配置(KNOWLEDGE_SUMMARY_MODEL)');
      const docs = await db
        .select()
        .from(tDocs)
        .where(
          and(
            eq(tDocs.baseId, b.id),
            sql`${tDocs.contentKind} <> 'wiki'`,
            kr.readableDocumentSql('knowledge_documents'),
          ),
        )
        .orderBy(desc(tDocs.updatedAt), desc(tDocs.id))
        .limit(25);
      const tagsByDoc = await kr.getDocumentTagNames(
        db,
        docs.map((d) => d.id),
      );
      const list: string[] = [];
      let snippetCount = 0;
      for (const d of docs) {
        const tags = tagsByDoc.get(d.id) ?? [];
        let body = d.summary && d.summaryVersionId === d.currentVersionId ? d.summary : '';
        if (!body && d.currentVersionId && snippetCount < 10) {
          snippetCount += 1;
          body = await kr.readVersionText(db, d.currentVersionId, 400);
        }
        const tagStr = tags.length ? ` [标签: ${tags.join('、')}]` : '';
        list.push(`- 《${d.title}》${tagStr}${body ? `\n  ${body.replace(/\s+/g, ' ').slice(0, 400)}` : ''}`);
      }
      return { base: b, model: resolved, samples: list };
    },
    { detail: (r) => `model=${r.model}, sampled=${r.samples.length}` },
  );

  const prompt = [
    `请为知识库《${base.name}》生成结构化画像 JSON（字段：gist、topics、sampleQuestions）。`,
    '要求：gist 用 2-4 句中文概括知识库定位与覆盖内容；topics 列出 3-10 个核心主题词；sampleQuestions 列出 3-6 个适合用户向该知识库提问的典型问题。',
    ...(base.description.trim() ? [`知识库简介：${base.description.trim()}`] : []),
    samples.length
      ? `代表文档采样：\n${samples.join('\n')}`
      : '当前知识库尚无已就绪文档，请结合名称与简介给出简明画像。',
  ].join('\n\n');
  const profile = await spans.recordSpan(
    'generate_profile',
    async () => {
      const raw = await askJson(deps, 'pace-knowledge-profile-', model, PROFILE_SCHEMA, 0.2, prompt);
      return S.knowledgeBaseProfileSchema.parse({
        gist: raw.gist.trim().slice(0, 2000),
        topics: [...new Set(raw.topics.map((t) => t.trim().slice(0, 100)).filter(Boolean))].slice(0, 20),
        sampleQuestions: [...new Set(raw.sampleQuestions.map((q) => q.trim().slice(0, 300)).filter(Boolean))].slice(
          0,
          20,
        ),
        updatedAt: new Date().toISOString(),
        origin: 'auto',
      });
    },
    { detail: (pr) => `topics=${pr.topics.length}, questions=${pr.sampleQuestions.length}` },
  );
  await spans.recordSpan('save_profile', async () => {
    const latest = (await kr.getBase(db, base.id)) ?? base;
    await kr.updateBase(db, base.id, { settings: { ...latest.settings, profile } });
  });
}

const okTool = (v: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(v) }] });
const errTool = (text: string) => ({ isError: true, content: [{ type: 'text' as const, text }] });

export async function runWikiGenerate(job: JobRow, { db, config, signal }: SdkDeps): Promise<void> {
  const spans = createJobSpanRecorder(db, job.id);
  const p = parseJob(job, signal, 'wiki_generate', '只有 wiki_generate 任务可以生成 Wiki');
  const { base, model, page } = await spans.recordSpan(
    'prepare_page',
    async () => {
      const b = await kr.getBase(db, p.baseId);
      if (!b) throw new Error(core.KNOWLEDGE_BASE_NOT_FOUND_MESSAGE);
      const m = config.KNOWLEDGE_WIKI_MODEL;
      if (!m) throw new Error('KNOWLEDGE_WIKI_MODEL 未配置，无法生成 Wiki');
      let pg = p.pageId ? await kr.getWikiPage(db, p.pageId) : null;
      if (p.pageId && (!pg || pg.baseId !== p.baseId)) throw new Error('Wiki 页面不存在或不属于该知识库');
      if (!pg) {
        const title = p.title?.trim() || '未命名页面';
        const rawSlug = title
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '');
        const baseSlug = rawSlug.slice(0, 60) || 'page';
        const [ex] = await db
          .select({ id: tWiki.id })
          .from(tWiki)
          .where(sql`${tWiki.baseId} = ${p.baseId} and ${tWiki.slug} = ${baseSlug}`)
          .limit(1);
        const slug = ex ? `${baseSlug}-${Date.now().toString(36).slice(-5)}` : baseSlug;
        pg = await kr.createWikiPage(db, { baseId: p.baseId, slug, title });
      }
      return { base: b, model: m, page: pg };
    },
    { detail: (r) => `page=${r.page.slug}, model=${r.model}` },
  );
  const allowedIds = p.sourceDocumentIds ?? [];
  const saved: string[] = [];

  const searchTool = tool(
    'wiki_search',
    'Search the bound knowledge base; returns chunks with ids you can cite.',
    { q: z.string().min(1).max(500), limit: z.number().int().min(1).max(20).optional() },
    async ({ q, limit = 10 }) => {
      const seg = core.segmentForSearch(q);
      if (!seg) return okTool({ hits: [] });
      const docFilter = allowedIds.length
        ? sql`and c.document_id in (${sql.join(
            allowedIds.map((id) => sql`${id}`),
            sql`, `,
          )})`
        : sql``;
      const hits = await db.execute(sql`
        select c.id as "chunkId", c.document_id as "documentId", c.version_id as "versionId", d.title, c.heading,
          left(c.content, 1200) as quote, c.page_from as "pageFrom", c.page_to as "pageTo", d.source_url as "sourceUrl",
          ts_rank_cd(c.search_vector, plainto_tsquery('simple', ${seg}))::float8 as score
        from knowledge_chunks c join knowledge_documents d on d.id = c.document_id
        where c.base_id = ${p.baseId} and c.enabled and c.index_role = 'leaf' and d.current_version_id = c.version_id
          and ${kr.readableDocumentSql('d')} and d.content_kind <> 'wiki'
          and c.search_vector @@ plainto_tsquery('simple', ${seg}) ${docFilter}
        order by score desc, c.id limit ${limit}
      `);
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
      if (!doc?.currentVersionId) return errTool('NOT_FOUND: 文档不存在或尚未就绪');
      const md = await Bun.file(core.knowledgeVersionMarkdownPath(config.KNOWLEDGE_DIR, doc.id, doc.currentVersionId))
        .text()
        .catch(() => null);
      if (md === null) return errTool('NOT_FOUND: 文档不存在或尚未就绪');
      return okTool({
        documentId: doc.id,
        versionId: doc.currentVersionId,
        title: doc.title,
        sourceUrl: doc.sourceUrl,
        markdown: md.slice(0, 20_000),
        truncated: md.length > 20_000,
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
        if ((await kr.getJob(db, job.id))?.status !== 'running') throw new Error('任务已结束，拒绝写入草稿');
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
          throw new Error(`无效引用 chunkId: ${sourceChunkIds.filter((id) => !found.has(id)).join(', ')}`);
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
        return errTool(S.errorText(err));
      }
    },
  );
  const server = createSdkMcpServer({ name: 'knowledge', version: '1.0.0', tools: [searchTool, readTool, saveTool] });
  const allowedTools = ['mcp__knowledge__wiki_search', 'mcp__knowledge__wiki_read', 'mcp__knowledge__wiki_save_draft'];
  const prompt = [
    `你是知识库《${base.name}》的 Wiki 编辑。请为页面「${page.title}」撰写 Markdown 草稿。`,
    '步骤：先用 wiki_search 检索证据，必要时用 wiki_read 阅读原文，最后用 wiki_save_draft 提交完整草稿。',
    '草稿必须基于检索到的内容，不得编造；sourceChunkIds 必须列出至少一个实际引用到的 chunkId。',
    '只提交一次草稿，提交后不要再修改。',
    ...(p.instruction ? [`补充要求：${p.instruction}`] : []),
    ...(allowedIds.length ? [`只允许使用这些文档：${allowedIds.join(', ')}`] : []),
  ].join('\n');

  const cwd = join(config.KNOWLEDGE_DIR, 'wiki-sdk', job.id);
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  await spans.recordSpan(
    'generate_wiki',
    async () => {
      try {
        const envOverrides = await resolveBackgroundProviderEnv(db, model, config.provider);
        const shot = await runOneShotSdkQuery({
          signal,
          cwd,
          create: (abortController) =>
            query({
              prompt,
              options: hermeticQueryOptions({
                model,
                cwd,
                anthropicBaseUrl: config.ANTHROPIC_BASE_URL,
                ...(envOverrides ? { env: { ...sdkEnv(cwd, config.ANTHROPIC_BASE_URL), ...envOverrides } } : {}),
                maxTurns: 12,
                maxBudgetUsd: 0.5,
                abortController,
                mcpServers: { knowledge: server },
                allowedTools,
              }),
            }),
        });
        requireOneShotSuccess(shot, () => new KnowledgeCancelled());
        if (!saved.length) throw new Error('模型没有保存任何草稿');
        return saved.length;
      } catch (err) {
        if (signal.aborted || err instanceof KnowledgeCancelled) throw new KnowledgeCancelled();
        throw err;
      }
    },
    { detail: (n) => `draftsSaved=${n}` },
  );
}

const OVERVIEW_INST =
  '这是知识库的索引页：概括知识库主题与主要文档，给出推荐阅读顺序；只为实际检索到的当前内容建立引用。';

export async function triggerPostIngestSdkJobs(
  deps: {
    db: Database;
    logger: { warn: (o: Record<string, unknown>, m: string) => void };
    enqueue: (ids: string[]) => Promise<void>;
    summaryModel?: string | undefined;
  },
  base: BaseRow,
  doc: DocRow,
  published: DocRow,
  overrides?: S.KnowledgeProcessOverrides,
): Promise<void> {
  if (doc.contentKind !== 'document') return;
  const { db, logger } = deps;
  const active = inArray(tJobs.status, ['queued', 'running']);
  const pending = async (where: ReturnType<typeof and>) =>
    (await db.select({ payload: tJobs.payload }).from(tJobs).where(where)).flatMap((r) => {
      const p = S.knowledgeJobPayloadSchema.safeParse(r.payload);
      return p.success ? [p.data] : [];
    });
  const warnEnq = (err: unknown, jobIds: string[], label: string) =>
    logger.warn({ err, baseId: base.id, jobIds }, `${label} job enqueue failed; awaiting reconcile`);

  const linked = await db.select({ pageId: tWikiSrc.pageId }).from(tWikiSrc).where(eq(tWikiSrc.documentId, doc.id));
  if (linked.length) await kr.markWikiStaleByDocument(db, doc.id);
  if (base.settings.wikiAutoUpdate) {
    const related = new Set(linked.map((r) => r.pageId));
    const ovWhere = and(eq(tWiki.baseId, base.id), eq(tWiki.slug, 'overview'));
    const findOv = async () => (await db.select().from(tWiki).where(ovWhere).limit(1))[0] ?? null;
    let ov = await findOv();
    if (!ov && (await kr.listWikiPages(db, base.id, { limit: 1 }))?.items.length === 0)
      ov = await kr.createWikiPage(db, { baseId: base.id, slug: 'overview', title: '知识库概览' }).catch(findOv);
    if (ov) {
      related.add(ov.id);
      if (ov.status !== 'draft')
        await db.update(tWiki).set({ status: 'stale', updatedAt: new Date() }).where(eq(tWiki.id, ov.id));
    }
    if (related.size) {
      const pend = await pending(and(eq(tJobs.baseId, base.id), eq(tJobs.type, 'wiki_generate'), active));
      const busy = new Set(pend.flatMap((p) => (p.type === 'wiki_generate' && p.pageId ? [p.pageId] : [])));
      const jobIds: string[] = [];
      for (const pageId of related) {
        if (busy.has(pageId)) continue;
        const payload = {
          type: 'wiki_generate' as const,
          baseId: base.id,
          pageId,
          ...(pageId === ov?.id ? { instruction: OVERVIEW_INST } : {}),
        };
        jobIds.push(
          (
            await kr.createJob(db, {
              type: 'wiki_generate',
              baseId: base.id,
              documentId: null,
              sourceId: null,
              payload,
            })
          ).id,
        );
      }
      if (jobIds.length) await deps.enqueue(jobIds).catch((err: unknown) => warnEnq(err, jobIds, 'wiki'));
    }
  }

  const vid = published.currentVersionId;
  const effectiveModel = await resolveSummaryModel(db, base.settings.summaryModel, deps.summaryModel);
  if (!effectiveModel || !vid) return;
  const eff = resolveEffectiveProcessOptions(base.settings, overrides);
  for (const kind of ['summary', 'tag_generate', 'question_generate'] as const) {
    const enabled = kind === 'summary' ? eff.autoSummary : kind === 'tag_generate' ? eff.autoTag : eff.autoQuestions;
    if (!enabled) continue;
    const pend = await pending(and(eq(tJobs.documentId, published.id), eq(tJobs.type, kind), active));
    if (pend.some((p) => p.type === kind && p.versionId === vid)) continue;
    const payload = { type: kind, baseId: base.id, documentId: published.id, versionId: vid } as const;
    const inp = { type: kind, baseId: base.id, documentId: published.id, sourceId: null, payload };
    const job =
      kind === 'summary'
        ? await db.transaction(async (tx) =>
            (await kr.beginDocumentSummary(tx, published.id, vid, 'pending', vid)) ? kr.createJob(tx, inp) : null,
          )
        : await kr.createJob(db, inp);
    if (!job) continue;
    try {
      await deps.enqueue([job.id]);
    } catch (err) {
      if (kind === 'summary') {
        const cur = await kr.getDocument(db, published.id);
        if (cur?.summaryStatus === 'pending' && cur.summaryVersionId === vid)
          await setSummary(db, published.id, vid, 'none').catch(() => undefined);
      }
      warnEnq(err, [job.id], kind === 'summary' ? 'summary' : kind === 'tag_generate' ? 'tag' : 'question');
    }
  }
}
