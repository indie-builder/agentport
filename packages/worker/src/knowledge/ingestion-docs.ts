import { mkdir, readFile } from 'node:fs/promises';
import {
  ensureKnowledgeBlob,
  KNOWLEDGE_DOCUMENT_NOT_FOUND_MESSAGE,
  knowledgeBlobPath,
  knowledgeVersionDir,
  knowledgeVersionImagePath,
  knowledgeVersionImagesDir,
  knowledgeVersionMarkdownPath,
  segmentForSearch,
  sha256Hex,
} from '@agentport/core';
import { repo, schema } from '@agentport/db';
import {
  type KnowledgeImageProcessing,
  type KnowledgeJobPayload,
  knowledgeBaseSettingsSchema,
  knowledgeImageChunkMetadataSchema,
  knowledgeJobPayloadSchema,
} from '@agentport/shared';
import { and, eq, inArray, type SQL } from 'drizzle-orm';
import {
  type ChunkDraft,
  checkAborted,
  describeKnowledgeError,
  type EmbeddingClient,
  embedAll,
  embeddingClient,
  ensureJobRunning,
  filenameOf,
  type IngestionDocument,
  type KnowledgeBaseRow,
  KnowledgeCancelled,
  type KnowledgeDeps,
  type KnowledgeDocumentRow,
  type KnowledgeJobRow,
  originOf,
  requirePayload,
  resolveAsrProfile,
  runBounded,
  setStep,
  settleDocumentStatus,
  toNewChunks,
} from './ingestion-core.js';
import { describeKnowledgeImage } from './knowledge-sdk.js';
import type { ParsedImage } from './parsing.js';

const OVERVIEW_SLUG = 'overview';
const OVERVIEW_INSTRUCTION =
  '这是知识库的索引页：概括知识库主题与主要文档，给出推荐阅读顺序；只为实际检索到的当前内容建立引用。';

async function findBusyKeys(
  deps: KnowledgeDeps,
  filters: SQL[],
  extract: (payload: KnowledgeJobPayload) => string | undefined,
): Promise<Set<string>> {
  const pending = await deps.db
    .select({ payload: schema.knowledgeJobs.payload })
    .from(schema.knowledgeJobs)
    .where(and(...filters, inArray(schema.knowledgeJobs.status, ['queued', 'running'])));
  const busy = new Set<string>();
  for (const row of pending) {
    const parsed = knowledgeJobPayloadSchema.safeParse(row.payload);
    const key = parsed.success ? extract(parsed.data) : undefined;
    if (key) busy.add(key);
  }
  return busy;
}

async function dispatchFollowup(
  deps: KnowledgeDeps,
  dispatch: (input: { baseId: string; jobIds: string[] }) => Promise<void>,
  baseId: string,
  jobIds: string[],
  label: string,
): Promise<boolean> {
  try {
    await dispatch({ baseId, jobIds });
    return true;
  } catch (err) {
    deps.logger.warn({ err, baseId, jobIds }, `${label} job enqueue failed; awaiting reconcile`);
    return false;
  }
}

async function linkWikiAfterIngest(
  deps: KnowledgeDeps,
  base: KnowledgeBaseRow,
  document: KnowledgeDocumentRow,
): Promise<void> {
  const linked = await deps.db
    .select({ pageId: schema.knowledgeWikiSources.pageId })
    .from(schema.knowledgeWikiSources)
    .where(eq(schema.knowledgeWikiSources.documentId, document.id));
  if (linked.length > 0) await repo.knowledge.markWikiStaleByDocument(deps.db, document.id);
  if (!base.settings.wikiAutoUpdate) return;
  if (!deps.onWikiUpdate) {
    deps.logger.warn(
      { baseId: base.id, documentId: document.id },
      'wikiAutoUpdate 已开启但 worker 未注入 onWikiUpdate，仅标记 stale',
    );
    return;
  }
  const related = new Set(linked.map((row) => row.pageId));
  const findOverview = () =>
    deps.db
      .select()
      .from(schema.knowledgeWikiPages)
      .where(
        and(
          eq(schema.knowledgeWikiPages.baseId, base.id),
          eq(schema.knowledgeWikiPages.slug, OVERVIEW_SLUG),
        ),
      )
      .limit(1)
      .then((rows) => rows[0] ?? null);
  let overview = await findOverview();
  if (
    !overview &&
    (await repo.knowledge.listWikiPages(deps.db, base.id, { limit: 1 }))?.items.length === 0
  ) {
    overview = await repo.knowledge
      .createWikiPage(deps.db, { baseId: base.id, slug: OVERVIEW_SLUG, title: '知识库概览' })
      .catch(findOverview);
  }
  if (overview) {
    related.add(overview.id);
    if (overview.status !== 'draft')
      await deps.db
        .update(schema.knowledgeWikiPages)
        .set({ status: 'stale', updatedAt: new Date() })
        .where(eq(schema.knowledgeWikiPages.id, overview.id));
  }
  if (related.size === 0) return;
  const busy = await findBusyKeys(
    deps,
    [eq(schema.knowledgeJobs.baseId, base.id), eq(schema.knowledgeJobs.type, 'wiki_generate')],
    (p) => (p.type === 'wiki_generate' ? p.pageId : undefined),
  );
  const jobIds: string[] = [];
  for (const pageId of related) {
    if (busy.has(pageId)) continue;
    const job = await repo.knowledge.createJob(deps.db, {
      type: 'wiki_generate',
      baseId: base.id,
      documentId: null,
      sourceId: null,
      payload: {
        type: 'wiki_generate',
        baseId: base.id,
        pageId,
        ...(pageId === overview?.id ? { instruction: OVERVIEW_INSTRUCTION } : {}),
      },
    });
    jobIds.push(job.id);
  }
  if (jobIds.length > 0) await dispatchFollowup(deps, deps.onWikiUpdate, base.id, jobIds, 'wiki');
}

async function requestDocFollowup(
  deps: KnowledgeDeps,
  base: KnowledgeBaseRow,
  document: KnowledgeDocumentRow,
  kind: 'summary' | 'tag_generate',
): Promise<void> {
  const enabled = kind === 'summary' ? base.settings.autoSummary : base.settings.autoTag;
  const versionId = document.currentVersionId;
  if (enabled !== true || !deps.summaryModel || !deps.onSummaryJobs || !versionId) return;
  const busy = await findBusyKeys(
    deps,
    [eq(schema.knowledgeJobs.documentId, document.id), eq(schema.knowledgeJobs.type, kind)],
    (p) => (p.type === kind ? p.versionId : undefined),
  );
  if (busy.has(versionId)) return;
  const jobInput = {
    type: kind,
    baseId: base.id,
    documentId: document.id,
    sourceId: null,
    payload: { type: kind, baseId: base.id, documentId: document.id, versionId },
  };
  const job =
    kind === 'summary'
      ? await deps.db.transaction(async (tx) =>
          (await repo.knowledge.beginDocumentSummary(
            tx,
            document.id,
            versionId,
            'pending',
            versionId,
          ))
            ? repo.knowledge.createJob(tx, jobInput)
            : null,
        )
      : await repo.knowledge.createJob(deps.db, jobInput);
  if (!job) return;
  const dispatched = await dispatchFollowup(
    deps,
    deps.onSummaryJobs,
    base.id,
    [job.id],
    kind === 'summary' ? 'summary' : 'tag',
  );
  if (!dispatched && kind === 'summary') {
    const current = await repo.knowledge.getDocument(deps.db, document.id);
    if (current?.summaryStatus === 'pending' && current.summaryVersionId === versionId) {
      await repo.knowledge
        .setDocumentSummary(
          deps.db,
          document.id,
          {
            summaryStatus: 'none',
            summaryVersionId: versionId,
            summary: null,
            summaryGeneratedAt: null,
            summaryError: null,
          },
          versionId,
        )
        .catch(() => undefined);
    }
  }
}

const imageChunk = (
  image: ParsedImage,
  role: 'ocr' | 'caption' | 'vector',
  content: string,
  extra?: Partial<ChunkDraft>,
): ChunkDraft => ({
  kind: 'image',
  heading: null,
  content,
  pageFrom: image.page,
  pageTo: image.page,
  locator: { pageFrom: image.page, pageTo: image.page },
  metadata: knowledgeImageChunkMetadataSchema.parse({
    image: { name: image.name, mimeType: image.mimeType, page: image.page },
    imageRole: role,
  }),
  ...extra,
});

async function imageDrafts(
  deps: KnowledgeDeps,
  client: EmbeddingClient,
  parsed: IngestionDocument,
  settings: KnowledgeImageProcessing,
  signal: AbortSignal,
) {
  const drafts: ChunkDraft[] = [];
  const warnings = new Map<string, string[]>();
  const vectorEnabled = settings.imageVectorEnabled && client.imageVectors;
  const vectorWarning =
    settings.imageVectorEnabled && !client.imageVectors
      ? '图片向量已跳过：当前 embedding profile 不是 cohere_v2/embed-v4.0 或未开启图片输入'
      : null;
  const results = await runBounded(parsed.images, signal, async (image, taskSignal) => {
    checkAborted(taskSignal);
    const described = await describeKnowledgeImage(
      { image: { mimeType: image.mimeType, data: image.data }, settings, signal: taskSignal },
      {
        ...(deps.imageQueryFn === undefined ? {} : { queryFn: deps.imageQueryFn }),
        anthropicBaseUrl: deps.anthropicBaseUrl,
      },
    );
    checkAborted(taskSignal);
    const own = [...described.warnings, ...(vectorWarning ? [vectorWarning] : [])];
    if (described.ocr === null && described.caption === null)
      throw new Error(`图片 ${image.name} 没有可用的 OCR 或描述：${own.join('; ')}`);
    const ownDrafts: ChunkDraft[] = [];
    if (described.ocr !== null) ownDrafts.push(imageChunk(image, 'ocr', described.ocr));
    if (described.caption !== null) ownDrafts.push(imageChunk(image, 'caption', described.caption));
    const description = described.caption ?? described.ocr ?? '';
    if (vectorEnabled) {
      try {
        const embedding = await client.embedImage(
          { mimeType: image.mimeType, dataBase64: Buffer.from(image.data).toString('base64') },
          taskSignal,
        );
        ownDrafts.push(imageChunk(image, 'vector', description, { searchText: '', embedding }));
      } catch (err) {
        if (taskSignal.aborted) throw err;
        ownDrafts.push(
          imageChunk(image, 'vector', description, { searchText: '', embedding: null }),
        );
        own.push(`图片向量失败，已降级为描述检索：${describeKnowledgeError(err)}`);
      }
    }
    return { name: image.name, drafts: ownDrafts, warnings: own };
  });
  for (const result of results) {
    drafts.push(...result.drafts);
    if (result.warnings.length > 0) warnings.set(result.name, result.warnings);
  }
  return { drafts, warnings };
}

function withParentChunks(drafts: ChunkDraft[]): ChunkDraft[] {
  const groups: Array<{ heading: string | null; image: boolean; members: ChunkDraft[] }> = [];
  for (const draft of drafts) {
    const last = groups.at(-1);
    if (
      last &&
      !last.image &&
      draft.kind !== 'image' &&
      last.heading !== null &&
      last.heading === draft.heading
    )
      last.members.push(draft);
    else groups.push({ heading: draft.heading, image: draft.kind === 'image', members: [draft] });
  }
  const output: ChunkDraft[] = [];
  for (const { heading, members } of groups) {
    if (heading === null || members.length === 1) {
      output.push(...members);
      continue;
    }
    const pages = members
      .flatMap((m) => [m.pageFrom, m.pageTo])
      .filter((page): page is number => typeof page === 'number');
    const parentOrdinal = output.length;
    output.push({
      kind: 'text',
      heading,
      content: members.map((m) => m.content).join('\n\n'),
      pageFrom: pages.length > 0 ? Math.min(...pages) : null,
      pageTo: pages.length > 0 ? Math.max(...pages) : null,
      indexRole: 'parent',
      searchText: '',
      embedding: null,
    });
    for (const member of members) output.push({ ...member, indexRole: 'leaf', parentOrdinal });
  }
  return output;
}

async function buildFaqChunks(
  deps: KnowledgeDeps,
  document: KnowledgeDocumentRow,
  jobId: string,
  versionId: string,
  signal: AbortSignal,
): Promise<repo.knowledge.NewChunk[]> {
  const [base, version] = await Promise.all([
    repo.knowledge.getBase(deps.db, document.baseId),
    repo.knowledge.getVersion(deps.db, versionId),
  ]);
  if (!base) throw new Error('知识库不存在，文档可能已删除');
  if (!version || version.documentId !== document.id)
    throw new Error('FAQ job 指定的版本不存在或不属于该文档');
  if (!version.faq) throw new Error('FAQ 版本不存在或缺少 FAQ 数据');
  if (version.embeddingProfileId !== base.embeddingProfileId)
    throw new Error('FAQ 版本的 embedding profile 与知识库不一致，请重新保存');
  const client = await embeddingClient(deps, base.embeddingProfileId);
  const { faq } = version;
  const questions = [
    { text: faq.question, questionKind: 'standard' as const },
    ...faq.similarQuestions.map((text) => ({ text, questionKind: 'similar' as const })),
  ];
  await setStep(deps, jobId, 'embedding', 40);
  const vectors = await embedAll(
    client,
    questions.map((q) => q.text),
    signal,
  );
  checkAborted(signal);
  const baseDraft = { kind: 'text' as const, heading: faq.question, pageFrom: null, pageTo: null };
  await setStep(deps, jobId, 'indexing', 80);
  checkAborted(signal);
  return toNewChunks([
    {
      ...baseDraft,
      content: faq.answers.join('\n\n'),
      indexRole: 'parent',
      searchText: '',
      embedding: null,
      metadata: { answerOrdinal: 0, answerCount: faq.answers.length },
    },
    ...questions.map((q, index) => ({
      ...baseDraft,
      content: q.text,
      indexRole: 'leaf' as const,
      parentOrdinal: 0,
      searchText: segmentForSearch(q.text),
      embedding: vectors[index] ?? null,
      metadata: { questionKind: q.questionKind, matchedQuestion: q.text, answerOrdinal: 0 },
    })),
  ]);
}

async function publishVersion(
  deps: KnowledgeDeps,
  document: KnowledgeDocumentRow,
  versionId: string,
  chunks: repo.knowledge.NewChunk[],
  signal: AbortSignal,
  publishContext: NonNullable<Parameters<typeof repo.knowledge.setCurrentVersion>[3]>,
  options?: Parameters<typeof repo.knowledge.setCurrentVersion>[4],
  onUnpublished?: () => Promise<void>,
): Promise<KnowledgeDocumentRow> {
  await repo.knowledge.insertChunks(deps.db, {
    baseId: document.baseId,
    documentId: document.id,
    versionId,
    folderId: document.folderId,
    chunks,
  });
  await ensureJobRunning(deps, publishContext.jobId, signal);
  const published = await repo.knowledge.setCurrentVersion(
    deps.db,
    document.id,
    versionId,
    publishContext,
    options,
  );
  if (!published) {
    await onUnpublished?.();
    throw new Error('知识库配置已变化或已停用，未发布本次结果');
  }
  return published;
}

export async function rebuildFaqDocument(
  deps: KnowledgeDeps,
  document: KnowledgeDocumentRow,
  jobId: string,
  signal: AbortSignal,
): Promise<string> {
  const current = document.currentVersionId
    ? await repo.knowledge.getVersion(deps.db, document.currentVersionId)
    : null;
  if (!current?.faq) throw new Error('FAQ 文档没有可重建的已发布问答数据');
  const base = await repo.knowledge.getBase(deps.db, document.baseId);
  if (!base) throw new Error('知识库不存在，文档可能已删除');
  const settings = knowledgeBaseSettingsSchema.parse(base.settings);
  const version = await repo.knowledge.createVersion(deps.db, {
    documentId: document.id,
    blobSha256: current.blobSha256,
    markdownSha256: current.markdownSha256,
    originalFilename: current.originalFilename,
    mimeType: current.mimeType,
    sizeBytes: current.sizeBytes,
    sourceRevision: null,
    origin: 'faq',
    parentVersionId: current.id,
    faq: current.faq,
    parseStatus: 'parsed',
    pageMap: current.pageMap,
    images: current.images,
    embeddingProfileId: base.embeddingProfileId,
  });
  await publishVersion(
    deps,
    document,
    version.id,
    await buildFaqChunks(deps, document, jobId, version.id, signal),
    signal,
    {
      jobId,
      baseId: document.baseId,
      embeddingProfileId: base.embeddingProfileId,
      imageProcessingJson: JSON.stringify(settings.imageProcessing),
      expectedCurrentVersionId: current.id,
      isAborted: () => signal.aborted,
    },
    { expectedCurrentVersionId: current.id, forbidUnpublishedDraft: true },
    () => ensureJobRunning(deps, jobId, signal),
  );
  return version.id;
}

const isTextualDraft = (draft: ChunkDraft) =>
  draft.indexRole !== 'parent' &&
  knowledgeImageChunkMetadataSchema.safeParse(draft.metadata).data?.imageRole !== 'vector';

export async function ingestContent(
  deps: KnowledgeDeps,
  document: KnowledgeDocumentRow,
  input: {
    filename: string;
    mimeType: string;
    data: Buffer;
    markdown?: string | undefined;
    sourceRevision: string | null;
    origin: 'source' | 'manual' | 'faq' | 'wiki';
    versionMetadata?: Record<string, unknown>;
    publish?: 'draft' | 'automatic';
    expectedCurrentVersionId: string | null;
    forbidUnpublishedDraft?: boolean;
    sourceSnapshot?: repo.knowledge.SourceReadSnapshot | undefined;
    signal: AbortSignal;
    jobId: string;
  },
): Promise<string> {
  const draft = (input.publish ?? 'automatic') === 'draft';
  const base = await repo.knowledge.getBase(deps.db, document.baseId);
  if (!base) throw new Error('知识库不存在，文档可能已删除');
  const client = await embeddingClient(deps, base.embeddingProfileId);
  const settings = knowledgeBaseSettingsSchema.parse(base.settings);
  const blobSha = sha256Hex(input.data);
  await ensureKnowledgeBlob(deps.knowledgeDir, blobSha, input.data);
  await setStep(deps, input.jobId, 'parsing', 10);
  const audio = input.markdown === undefined ? await resolveAsrProfile(deps, base) : undefined;
  const parsed: IngestionDocument =
    input.markdown === undefined
      ? await deps
          .parse({
            filename: input.filename,
            mimeType: input.mimeType,
            data: input.data,
            signal: input.signal,
            ...(audio ? { asr: audio.profile, asrProfileName: audio.name } : {}),
          })
          .catch((err: unknown) => {
            if (input.signal.aborted) throw new KnowledgeCancelled();
            throw err;
          })
      : { markdown: input.markdown, images: [], pageMap: [] };
  checkAborted(input.signal);
  if (parsed.markdown.trim() === '') throw new Error('解析结果为空');

  const drafts = withParentChunks(
    deps.chunkMarkdown(
      parsed.markdown,
      parsed.pageMap,
      { chunkTokens: base.settings.chunkTokens, overlap: base.settings.chunkOverlap },
      parsed.blocks,
    ),
  );
  if (drafts.length === 0) throw new Error('分块结果为空');

  let imageWarnings = new Map<string, string[]>();
  const imageDraftList: ChunkDraft[] = [];
  if (parsed.images.length > 0) {
    if (!settings.imageProcessing.enabled) {
      if (document.mimeType.startsWith('image/'))
        throw new Error('图片处理未启用：请先在知识库设置中开启图片处理并选择视觉模型');
    } else {
      await setStep(deps, input.jobId, 'image_processing', 20);
      const processed = await imageDrafts(
        deps,
        client,
        parsed,
        settings.imageProcessing,
        input.signal,
      );
      imageDraftList.push(...processed.drafts);
      imageWarnings = processed.warnings;
    }
  }
  const allDrafts = [...drafts, ...imageDraftList];
  await setStep(deps, input.jobId, 'embedding', 30);
  const vectors = await embedAll(
    client,
    allDrafts.filter(isTextualDraft).map((e) => e.content),
    input.signal,
  );
  let vectorIdx = 0;
  const embeddings = allDrafts.map((e) =>
    isTextualDraft(e) ? (vectors[vectorIdx++] ?? null) : (e.embedding ?? null),
  );
  checkAborted(input.signal);

  const latest = await repo.knowledge.getBase(deps.db, document.baseId);
  if (latest?.status !== 'active') throw new Error('知识库已停用，未发布本次结果');
  const imageProcessingJson = JSON.stringify(settings.imageProcessing);
  if (
    latest.embeddingProfileId !== client.profileId ||
    JSON.stringify(knowledgeBaseSettingsSchema.parse(latest.settings).imageProcessing) !==
      imageProcessingJson
  )
    throw new Error('知识库配置已变化，请重试本次摄取');
  if (parsed.audio && (latest.asrProfileId ?? null) !== (base.asrProfileId ?? null))
    throw new Error('知识库音频转录配置已变化，请重试本次摄取');

  const version = await repo.knowledge.createVersion(deps.db, {
    documentId: document.id,
    blobSha256: blobSha,
    markdownSha256: sha256Hex(parsed.markdown),
    originalFilename: input.filename,
    mimeType: input.mimeType,
    sizeBytes: input.data.length,
    sourceRevision: input.sourceRevision,
    origin: input.origin,
    parentVersionId: input.expectedCurrentVersionId,
    metadata: {
      ...(input.versionMetadata ?? {}),
      ...(parsed.audio ? { audio: parsed.audio } : {}),
      ...(draft ? { publication: 'draft' as const, indexingJobId: input.jobId } : {}),
    },
    parseStatus: 'parsed',
    pageMap: parsed.pageMap,
    images: parsed.images.map((image) => ({
      name: image.name,
      sha256: sha256Hex(Buffer.from(image.data)),
      mimeType: image.mimeType,
      page: image.page,
      warnings: imageWarnings.get(image.name) ?? [],
    })),
    embeddingProfileId: client.profileId,
  });
  await mkdir(knowledgeVersionDir(deps.knowledgeDir, document.id, version.id), { recursive: true });
  await Bun.write(
    knowledgeVersionMarkdownPath(deps.knowledgeDir, document.id, version.id),
    parsed.markdown,
  );
  if (parsed.images.length > 0) {
    await mkdir(knowledgeVersionImagesDir(deps.knowledgeDir, document.id, version.id), {
      recursive: true,
    });
    for (const image of parsed.images) {
      await Bun.write(
        knowledgeVersionImagePath(deps.knowledgeDir, document.id, version.id, image.name),
        image.data,
      );
    }
  }
  await setStep(deps, input.jobId, 'indexing', 80);
  checkAborted(input.signal);
  const chunks = toNewChunks(allDrafts, embeddings);
  if (draft) {
    await repo.knowledge.insertChunks(deps.db, {
      baseId: document.baseId,
      documentId: document.id,
      versionId: version.id,
      folderId: document.folderId,
      chunks,
    });
    await ensureJobRunning(deps, input.jobId, input.signal);
    await settleDocumentStatus(deps, document, document.currentVersionId ? 'ready' : 'pending');
    checkAborted(input.signal);
    return version.id;
  }
  const published = await publishVersion(
    deps,
    document,
    version.id,
    chunks,
    input.signal,
    {
      jobId: input.jobId,
      baseId: document.baseId,
      embeddingProfileId: client.profileId,
      imageProcessingJson,
      expectedCurrentVersionId: input.expectedCurrentVersionId,
      ...(parsed.audio ? { asrProfileId: base.asrProfileId } : {}),
      ...(input.sourceSnapshot ? { sourceSnapshot: input.sourceSnapshot } : {}),
      isAborted: () => input.signal.aborted,
    },
    input.forbidUnpublishedDraft
      ? { expectedCurrentVersionId: input.expectedCurrentVersionId, forbidUnpublishedDraft: true }
      : undefined,
  );
  await repo.knowledge.updateDocument(deps.db, document.id, { lastSyncedAt: new Date() });
  if (document.contentKind === 'document') {
    await linkWikiAfterIngest(deps, base, document);
    await requestDocFollowup(deps, base, published, 'summary');
    await requestDocFollowup(deps, base, published, 'tag_generate');
  }
  return version.id;
}

export async function runIngest(
  deps: KnowledgeDeps,
  job: KnowledgeJobRow,
  signal: AbortSignal,
): Promise<void> {
  const payload = requirePayload(job);
  if (payload.type !== 'ingest') throw new Error('job 类型不是 ingest');
  const document = await repo.knowledge.getDocument(deps.db, payload.documentId);
  if (!document) throw new Error(KNOWLEDGE_DOCUMENT_NOT_FOUND_MESSAGE);
  if (document.contentKind === 'faq') {
    try {
      if (!payload.versionId) throw new Error('FAQ ingest job 缺少 versionId');
      const chunks = await buildFaqChunks(deps, document, job.id, payload.versionId, signal);
      await repo.knowledge
        .replaceChunks(deps.db, {
          baseId: document.baseId,
          documentId: document.id,
          versionId: payload.versionId,
          folderId: document.folderId,
          jobId: job.id,
          isAborted: () => signal.aborted,
          chunks,
        })
        .catch(async (err: unknown) => {
          await ensureJobRunning(deps, job.id, signal);
          throw err;
        });
      await ensureJobRunning(deps, job.id, signal);
    } catch (err) {
      await settleDocumentStatus(deps, document, document.currentVersionId ? 'ready' : 'pending');
      throw err;
    }
    return;
  }
  if (document.status === 'disabled' || document.disabledReason !== null) return;
  const snapshot = payload.input;
  const blobSha = snapshot?.blobSha256 ?? document.contentHash;
  if (!blobSha) throw new Error('文档没有已上传的原件');
  const expectedCurrentVersionId =
    document.contentKind === 'wiki'
      ? document.currentVersionId
      : (snapshot?.expectedCurrentVersionId ?? document.currentVersionId);
  if (!document.currentVersionId)
    await repo.knowledge.updateDocument(deps.db, document.id, { status: 'processing' });
  try {
    await ingestContent(deps, document, {
      filename: snapshot?.filename ?? filenameOf(document),
      mimeType: snapshot?.mimeType ?? document.mimeType,
      data: await readFile(knowledgeBlobPath(deps.knowledgeDir, blobSha)),
      sourceRevision: null,
      origin: originOf(document),
      versionMetadata: payload.versionMetadata ?? {},
      publish: payload.publish,
      expectedCurrentVersionId,
      signal,
      jobId: job.id,
    });
  } catch (err) {
    await settleDocumentStatus(deps, document, document.currentVersionId ? 'ready' : 'failed');
    throw err;
  }
}
