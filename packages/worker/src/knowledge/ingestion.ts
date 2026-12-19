import { mkdir } from 'node:fs/promises';

import * as core from '@agentport/core';
import type { Logger } from '@agentport/core/logger';
import { type Database, knowledgeDocuments as tDocs, knowledgeJobs as tJobs, repo } from '@agentport/db';
import * as S from '@agentport/shared';
import { and, eq, isNull, ne } from 'drizzle-orm';

import type { Config } from '../config.js';
import { KnowledgeCancelled } from './connector-kit.js';
import {
  type ChunkDraft,
  chunkMarkdown,
  KnowledgeParseError,
  type ParsedDocument,
  type ParsedImage,
  parseKnowledgeFile,
} from './parsing.js';
import { describeKnowledgeImage, triggerPostIngestSdkJobs } from './sdk-jobs.js';
import {
  createJobSpanRecorder,
  extractProcessOverrides,
  resolveEffectiveProcessOptions,
  resolveVisionModel,
  type SpanRecorder,
} from './spans.js';

const kr = repo.knowledge;

export type DocRow = typeof tDocs.$inferSelect;
export type JobRow = typeof tJobs.$inferSelect;
export type BaseRow = NonNullable<Awaited<ReturnType<typeof kr.getBase>>>;
export type KnowledgeJobResult = Pick<repo.knowledge.FinishJobInput, 'result' | 'probeResult'>;
export interface KnowledgeDeps {
  db: Database;
  logger: Logger;
  knowledgeDir: string;
  decrypt: (payload: string) => Record<string, string> | Promise<Record<string, string>>;
  enqueue: (jobIds: string[]) => Promise<void>;
  summaryModel?: string | undefined;
  parser?: { url?: string | undefined; key?: string | undefined } | undefined;
  trustedHosts?: readonly string[];
  nodeEnv?: Config['NODE_ENV'] | undefined;
  anthropicBaseUrl: string | undefined;
  resolveProviderEnv?: ((model: string) => Promise<Record<string, string> | undefined>) | undefined;
}

const RETRY_MODEL = new Set(['timeout', 'rate_limit', 'unavailable']);
const RETRY_PARSE = new Set(['parser_unavailable', 'upstream_http', 'upstream_failure', 'aborted']);

export const isRetryableKnowledgeError = (err: unknown): boolean =>
  (err instanceof core.KnowledgeModelError && RETRY_MODEL.has(err.kind)) ||
  (err instanceof KnowledgeParseError && RETRY_PARSE.has(err.code));

export const describeKnowledgeError = (err: unknown): string => {
  const p =
    err instanceof core.KnowledgeModelError
      ? `${err.kind}: `
      : err instanceof KnowledgeParseError
        ? `parse_${err.code}: `
        : '';
  return `${p}${S.errorText(err)}`.slice(0, 500);
};
export const checkAborted = (signal: AbortSignal): void => {
  if (signal.aborted) throw new KnowledgeCancelled();
};
export function requirePayload(job: JobRow) {
  const p = S.knowledgeJobPayloadSchema.safeParse(job.payload);
  if (!p.success) throw new Error(`job payload 不合法: ${p.error.message}`);
  return p.data;
}

export async function listAllPages<T>(
  fetchPage: (cursor: string | null) => Promise<{ items: T[]; nextCursor: string | null } | null>,
): Promise<T[]> {
  const items: T[] = [];
  for (let cursor: string | null = null; ;) {
    const page = await fetchPage(cursor);
    if (!page) throw new Error('知识库分页游标已失效');
    items.push(...page.items);
    if ((cursor = page.nextCursor) === null) return items;
  }
}

export const settleDocumentStatus = ({ db }: KnowledgeDeps, doc: DocRow, status: DocRow['status']) => {
  const verMatch =
    doc.currentVersionId === null ? isNull(tDocs.currentVersionId) : eq(tDocs.currentVersionId, doc.currentVersionId);
  const where = and(eq(tDocs.id, doc.id), verMatch, ne(tDocs.status, 'disabled'), isNull(tDocs.disabledReason));
  return db.update(tDocs).set({ status, updatedAt: new Date() }).where(where);
};
export const hasManualEdits = async ({ db }: KnowledgeDeps, doc: DocRow) =>
  doc.currentVersionId ? (await kr.countEditedChunks(db, doc.currentVersionId)) > 0 : false;
export const filenameOf = (d: DocRow) =>
  typeof d.metadata.originalFilename === 'string' ? d.metadata.originalFilename : d.title;
export const originOf = (d: DocRow): 'source' | 'manual' | 'faq' | 'wiki' =>
  d.contentKind === 'faq'
    ? 'faq'
    : d.contentKind === 'wiki'
      ? 'wiki'
      : d.sourceConnectionId === null
        ? 'manual'
        : 'source';
export const ensureRunning = async ({ db }: KnowledgeDeps, jobId: string, signal: AbortSignal) => {
  checkAborted(signal);
  if ((await kr.getJob(db, jobId))?.status !== 'running') throw new KnowledgeCancelled();
};
export const setStep = ({ db }: KnowledgeDeps, jobId: string, step: string, progress: number) =>
  db
    .update(tJobs)
    .set({ step, progress })
    .where(and(eq(tJobs.id, jobId), eq(tJobs.status, 'running')));

async function withModelRetry<T>(call: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (let i = 0; ; i += 1) {
    try {
      return await call();
    } catch (err) {
      if (i + 1 >= 3 || !isRetryableKnowledgeError(err)) throw err;
      await S.sleepAborted(1_000 * 2 ** i + Math.random() * 100, signal);
    }
  }
}

export async function runBounded<T, R>(
  items: readonly T[],
  signal: AbortSignal,
  task: (item: T, s: AbortSignal) => Promise<R>,
  concurrency = 2,
): Promise<R[]> {
  if (!items.length) return [];
  const limit = core.createConcurrencyLimit(concurrency);
  const ac = new AbortController();
  const ts = AbortSignal.any([signal, ac.signal]);
  let failed = false;
  let firstErr: unknown;
  const res = await Promise.allSettled(
    items.map((item) =>
      limit(async () => {
        if (failed) throw firstErr;
        try {
          return await task(item, ts);
        } catch (err) {
          if (!failed) [failed, firstErr] = [true, err];
          ac.abort();
          throw err;
        }
      }),
    ),
  );
  if (failed) throw firstErr;
  return res.map((r) => (r as PromiseFulfilledResult<R>).value);
}

export async function embeddingClient(deps: KnowledgeDeps, profileId: string) {
  const p = await kr.getModelProfileWithSecret(deps.db, profileId);
  if (p?.kind !== 'embedding' || !p.enabled) throw new Error('embedding profile 不可用');
  const apiKey = p.secretsEncrypted ? (await deps.decrypt(p.secretsEncrypted)).apiKey : undefined;
  const s = {
    endpointUrl: p.endpointUrl,
    model: p.model,
    dimensions: S.KNOWLEDGE_EMBEDDING_DIMENSIONS,
    ...(apiKey ? { apiKey } : {}),
    embeddingProtocol: p.embeddingProtocol,
    imageInputEnabled: p.imageInputEnabled,
  };
  return {
    profileId: p.id,
    imageVectors: S.supportsKnowledgeImageVectors({
      protocol: p.embeddingProtocol,
      model: p.model,
      supportsImageInput: p.imageInputEnabled,
    }),
    embed: (texts: string[], sig?: AbortSignal) => withModelRetry(() => core.embedTexts(s, texts, sig), sig),
    embedImage: (img: { mimeType: string; dataBase64: string }, sig?: AbortSignal) =>
      withModelRetry(async () => {
        const [v] = await core.embedImages(s, [img], sig);
        if (!v) throw new Error('图片向量返回为空');
        return v;
      }, sig),
  };
}
export type EmbedClient = Awaited<ReturnType<typeof embeddingClient>>;

export async function embedAll(client: EmbedClient, texts: string[], signal: AbortSignal) {
  const batches = Array.from({ length: Math.ceil(texts.length / 32) }, (_, i) => texts.slice(i * 32, (i + 1) * 32));
  return (await runBounded(batches, signal, (b, ts) => (checkAborted(ts), client.embed(b, ts)), 6)).flat();
}

const toNewChunks = (drafts: ChunkDraft[], vecs?: Array<number[] | null>): repo.knowledge.NewChunk[] =>
  drafts.map((d, ordinal) => {
    const indexText = core.composeChunkIndexText(d.content, d.generatedQuestions);
    return {
      ordinal,
      parentOrdinal: d.parentOrdinal ?? null,
      indexRole: d.indexRole ?? 'leaf',
      kind: d.kind,
      heading: d.heading,
      content: d.content,
      searchText: d.searchText ?? core.segmentForSearch(indexText),
      embedding: vecs ? (vecs[ordinal] ?? null) : (d.embedding ?? null),
      pageFrom: d.pageFrom,
      pageTo: d.pageTo,
      locator: d.locator ?? null,
      tokenCount: Math.ceil(d.content.length / 2),
      ...(d.metadata ? { metadata: d.metadata } : {}),
      ...(d.generatedQuestions?.length ? { generatedQuestions: d.generatedQuestions } : {}),
    };
  });

async function imageDrafts(
  deps: KnowledgeDeps,
  client: EmbedClient,
  images: ParsedImage[],
  settings: S.KnowledgeImageProcessing,
  signal: AbortSignal,
) {
  const vecOn = settings.imageVectorEnabled && client.imageVectors;
  const vecWarn =
    settings.imageVectorEnabled && !client.imageVectors
      ? '图片向量已跳过：当前 embedding profile 不是 cohere_v2/embed-v4.0 或未开启图片输入'
      : null;
  const envOverrides = settings.model ? await deps.resolveProviderEnv?.(settings.model) : undefined;
  const results = await runBounded(
    images,
    signal,
    async (img, ts) => {
      checkAborted(ts);
      const desc = await describeKnowledgeImage(
        { image: img, settings, signal: ts },
        deps.anthropicBaseUrl,
        envOverrides,
      );
      checkAborted(ts);
      const own = [...desc.warnings, ...(vecWarn ? [vecWarn] : [])];
      if (desc.ocr === null && desc.caption === null)
        throw new Error(`图片 ${img.name} 没有可用的 OCR 或描述：${own.join('; ')}`);
      const meta = { name: img.name, mimeType: img.mimeType, page: img.page };
      const mk = (role: 'ocr' | 'caption' | 'vector', content: string, extra?: Partial<ChunkDraft>): ChunkDraft => ({
        kind: 'image',
        heading: null,
        content,
        pageFrom: img.page,
        pageTo: img.page,
        locator: { pageFrom: img.page, pageTo: img.page },
        metadata: S.knowledgeImageChunkMetadataSchema.parse({ image: meta, imageRole: role }),
        ...extra,
      });
      const list: ChunkDraft[] = [
        ...(desc.ocr !== null ? [mk('ocr', desc.ocr)] : []),
        ...(desc.caption !== null ? [mk('caption', desc.caption)] : []),
      ];
      if (vecOn) {
        let embedding: number[] | null = null;
        try {
          const dataBase64 = Buffer.from(img.data).toString('base64');
          embedding = await client.embedImage({ mimeType: img.mimeType, dataBase64 }, ts);
        } catch (err) {
          if (ts.aborted) throw err;
          own.push(`图片向量失败，已降级为描述检索：${describeKnowledgeError(err)}`);
        }
        list.push(mk('vector', desc.caption ?? desc.ocr ?? '', { searchText: '', embedding }));
      }
      return { name: img.name, drafts: list, warnings: own };
    },
    6,
  );
  const warnings = new Map(results.filter((r) => r.warnings.length).map((r) => [r.name, r.warnings]));
  return { drafts: results.flatMap((r) => r.drafts), warnings };
}

function withParentChunks(drafts: ChunkDraft[]): ChunkDraft[] {
  const groups: Array<{ heading: string | null; image: boolean; items: ChunkDraft[] }> = [];
  for (const d of drafts) {
    const last = groups.at(-1);
    if (last && !last.image && d.kind !== 'image' && last.heading !== null && last.heading === d.heading)
      last.items.push(d);
    else groups.push({ heading: d.heading, image: d.kind === 'image', items: [d] });
  }
  const out: ChunkDraft[] = [];
  for (const g of groups) {
    if (g.heading === null || g.items.length === 1) {
      out.push(...g.items);
      continue;
    }
    const pages = g.items.flatMap((m) => [m.pageFrom, m.pageTo]).filter((p): p is number => typeof p === 'number');
    const parentOrdinal = out.length;
    const [pageFrom, pageTo] = pages.length ? [Math.min(...pages), Math.max(...pages)] : [null, null];
    const content = g.items.map((m) => m.content).join('\n\n');
    out.push({
      kind: 'text',
      heading: g.heading,
      content,
      pageFrom,
      pageTo,
      indexRole: 'parent',
      searchText: '',
      embedding: null,
    });
    for (const m of g.items) out.push({ ...m, indexRole: 'leaf', parentOrdinal });
  }
  return out;
}

export async function buildFaqChunks(
  deps: KnowledgeDeps,
  doc: DocRow,
  jobId: string,
  versionId: string,
  signal: AbortSignal,
) {
  const [base, ver] = await Promise.all([kr.getBase(deps.db, doc.baseId), kr.getVersion(deps.db, versionId)]);
  if (!base) throw new Error('知识库不存在，文档可能已删除');
  if (!ver || ver.documentId !== doc.id) throw new Error('FAQ job 指定的版本不存在或不属于该文档');
  if (!ver.faq) throw new Error('FAQ 版本不存在或缺少 FAQ 数据');
  if (ver.embeddingProfileId !== base.embeddingProfileId)
    throw new Error('FAQ 版本的 embedding profile 与知识库不一致，请重新保存');
  const client = await embeddingClient(deps, base.embeddingProfileId);
  const { faq } = ver;
  const qs = [
    { text: faq.question, kind: 'standard' as const },
    ...faq.similarQuestions.map((text) => ({ text, kind: 'similar' as const })),
  ];
  await setStep(deps, jobId, 'embedding', 40);
  const vecs = await embedAll(
    client,
    qs.map((q) => q.text),
    signal,
  );
  checkAborted(signal);
  await setStep(deps, jobId, 'indexing', 80);
  checkAborted(signal);
  const head = { kind: 'text' as const, heading: faq.question, pageFrom: null, pageTo: null };
  return toNewChunks([
    {
      ...head,
      content: faq.answers.join('\n\n'),
      indexRole: 'parent',
      searchText: '',
      embedding: null,
      metadata: { answerOrdinal: 0, answerCount: faq.answers.length },
    },
    ...qs.map((q, i) => ({
      ...head,
      content: q.text,
      indexRole: 'leaf' as const,
      parentOrdinal: 0,
      searchText: core.segmentForSearch(q.text),
      embedding: vecs[i] ?? null,
      metadata: { questionKind: q.kind, matchedQuestion: q.text, answerOrdinal: 0 },
    })),
  ]);
}

export async function ingestContent(
  deps: KnowledgeDeps,
  doc: DocRow,
  input: {
    filename: string;
    mimeType: string;
    data: Buffer;
    contentHash?: string | undefined;
    markdown?: string | undefined;
    sourceRevision: string | null;
    origin: 'source' | 'manual' | 'faq' | 'wiki';
    versionMetadata?: Record<string, unknown>;
    publish?: 'draft' | 'automatic';
    expectedCurrentVersionId: string | null;
    forbidUnpublishedDraft?: boolean;
    sourceSnapshot?: repo.knowledge.SourceReadSnapshot | undefined;
    base?: BaseRow | undefined;
    client?: EmbedClient | undefined;
    overrides?: S.KnowledgeProcessOverrides | undefined;
    spans?: SpanRecorder | undefined;
    signal: AbortSignal;
    jobId: string;
  },
): Promise<string> {
  const { db, knowledgeDir, parser } = deps;
  const { filename, mimeType, data, signal, jobId, expectedCurrentVersionId: expVid } = input;
  const spans = input.spans ?? createJobSpanRecorder(db, jobId);
  const draft = (input.publish ?? 'automatic') === 'draft';
  const base = input.base ?? (await kr.getBase(db, doc.baseId));
  if (!base) throw new Error('知识库不存在，文档可能已删除');
  if (base.status !== 'active') throw new Error('知识库已停用，未发布本次结果');
  const client = input.client ?? (await embeddingClient(deps, base.embeddingProfileId));
  const settings = S.knowledgeBaseSettingsSchema.parse(base.settings);
  const effective = resolveEffectiveProcessOptions(settings, input.overrides);
  const blobSha = input.contentHash ?? core.sha256Hex(data);
  await core.ensureKnowledgeBlob(knowledgeDir, blobSha, data);
  await setStep(deps, jobId, 'parsing', 10);

  let audio: { asr: core.AsrProfile; asrProfileName: string } | undefined;
  if (input.markdown === undefined && base.asrProfileId) {
    const p = await kr.getModelProfileWithSecret(db, base.asrProfileId);
    if (p?.kind === 'asr' && p.enabled) {
      const apiKey = p.secretsEncrypted ? (await deps.decrypt(p.secretsEncrypted)).apiKey : undefined;
      audio = {
        asr: { endpointUrl: p.endpointUrl, model: p.model, ...(apiKey ? { apiKey } : {}) },
        asrProfileName: p.name,
      };
    }
  }
  const parsed: ParsedDocument = await spans.recordSpan(
    'parse',
    async () => {
      const res =
        input.markdown === undefined
          ? await parseKnowledgeFile({
              filename,
              mimeType,
              data,
              parser,
              signal,
              forceDocling: effective.forceDocling,
              ...audio,
            }).catch((err: unknown) => {
              if (signal.aborted) throw new KnowledgeCancelled();
              throw err;
            })
          : { markdown: input.markdown, images: [], pageMap: [], blocks: [] };
      checkAborted(signal);
      if (!res.markdown.trim()) throw new Error('解析结果为空');
      return res;
    },
    { detail: (r) => `chars=${r.markdown.length}, images=${r.images.length}` },
  );

  const cOpts = { chunkTokens: effective.chunkTokens, overlap: effective.chunkOverlap };
  const drafts = await spans.recordSpan(
    'chunk',
    async () => {
      const out = withParentChunks(chunkMarkdown(parsed.markdown, parsed.pageMap, cOpts, parsed.blocks));
      if (!out.length) throw new Error('分块结果为空');
      return out;
    },
    { detail: (d) => `chunks=${d.length}, tokens=${cOpts.chunkTokens}, overlap=${cOpts.overlap}` },
  );

  let imageWarnings = new Map<string, string[]>();
  const imgDrafts: ChunkDraft[] = [];
  if (parsed.images.length) {
    if (!settings.imageProcessing.enabled) {
      if (doc.mimeType.startsWith('image/'))
        throw new Error('图片处理未启用：请先在知识库设置中开启图片处理并选择视觉模型');
      await spans.recordSkipped('image_process', 'disabled');
    } else {
      await setStep(deps, jobId, 'image_processing', 20);
      const visionModel = await resolveVisionModel(db, settings.imageProcessing.model, settings.visionModel);
      const imgSettings = { ...settings.imageProcessing, model: visionModel };
      const proc = await spans.recordSpan(
        'image_process',
        () => imageDrafts(deps, client, parsed.images, imgSettings, signal),
        { detail: (r) => `images=${parsed.images.length}, drafts=${r.drafts.length}` },
      );
      imgDrafts.push(...proc.drafts);
      imageWarnings = proc.warnings;
    }
  } else {
    await spans.recordSkipped('image_process', 'no_images');
  }

  const allDrafts = [...drafts, ...imgDrafts];
  await setStep(deps, jobId, 'embedding', 30);
  const isVec = (d: ChunkDraft) =>
    S.knowledgeImageChunkMetadataSchema.safeParse(d.metadata).data?.imageRole === 'vector';
  const textual = allDrafts.map((d, index) => ({ d, index })).filter(({ d }) => d.indexRole !== 'parent' && !isVec(d));
  const embeddings = await spans.recordSpan(
    'embed',
    async () => {
      const vecs = await embedAll(
        client,
        textual.map(({ d }) => core.composeChunkIndexText(d.content, d.generatedQuestions)),
        signal,
      );
      const out = allDrafts.map((d) => d.embedding ?? null);
      for (const [pos, { index }] of textual.entries()) out[index] = vecs[pos] ?? null;
      return out;
    },
    { detail: () => `embedded=${textual.length}, total=${allDrafts.length}` },
  );

  checkAborted(signal);
  return spans.recordSpan(
    'post_process',
    async () => {
      const imgCfgJson = JSON.stringify(settings.imageProcessing);
      if (draft) {
        const latest = await kr.getBase(db, doc.baseId);
        if (latest?.status !== 'active') throw new Error('知识库已停用，未发布本次结果');
        const latestImgJson = JSON.stringify(S.knowledgeBaseSettingsSchema.parse(latest.settings).imageProcessing);
        if (latest.embeddingProfileId !== client.profileId || latestImgJson !== imgCfgJson)
          throw new Error('知识库配置已变化，请重试本次摄取');
        if (parsed.audio && (latest.asrProfileId ?? null) !== (base.asrProfileId ?? null))
          throw new Error('知识库音频转录配置已变化，请重试本次摄取');
      }

      const ver = await kr.createVersion(db, {
        documentId: doc.id,
        blobSha256: blobSha,
        markdownSha256: core.sha256Hex(parsed.markdown),
        originalFilename: filename,
        mimeType,
        sizeBytes: data.length,
        sourceRevision: input.sourceRevision,
        origin: input.origin,
        parentVersionId: expVid,
        metadata: {
          ...input.versionMetadata,
          ...(parsed.audio ? { audio: parsed.audio } : {}),
          ...(draft ? { publication: 'draft' as const, indexingJobId: jobId } : {}),
        },
        parseStatus: 'parsed',
        pageMap: parsed.pageMap,
        embeddingProfileId: client.profileId,
        images: parsed.images.map((img) => ({
          name: img.name,
          sha256: core.sha256Hex(Buffer.from(img.data)),
          mimeType: img.mimeType,
          page: img.page,
          warnings: imageWarnings.get(img.name) ?? [],
        })),
      });

      await mkdir(core.knowledgeVersionDir(knowledgeDir, doc.id, ver.id), { recursive: true });
      await Bun.write(core.knowledgeVersionMarkdownPath(knowledgeDir, doc.id, ver.id), parsed.markdown);
      if (parsed.images.length) {
        await mkdir(core.knowledgeVersionImagesDir(knowledgeDir, doc.id, ver.id), { recursive: true });
        await runBounded(
          parsed.images,
          signal,
          async (img, ts) => {
            checkAborted(ts);
            await Bun.write(core.knowledgeVersionImagePath(knowledgeDir, doc.id, ver.id, img.name), img.data);
          },
          8,
        );
      }
      await setStep(deps, jobId, 'indexing', 80);
      checkAborted(signal);
      await kr.insertChunks(db, {
        baseId: doc.baseId,
        documentId: doc.id,
        versionId: ver.id,
        folderId: doc.folderId,
        chunks: toNewChunks(allDrafts, embeddings),
      });
      await ensureRunning(deps, jobId, signal);

      if (draft) {
        await settleDocumentStatus(deps, doc, doc.currentVersionId ? 'ready' : 'pending');
        checkAborted(signal);
        return ver.id;
      }
      const pub = await kr.setCurrentVersion(
        db,
        doc.id,
        ver.id,
        {
          jobId,
          baseId: doc.baseId,
          embeddingProfileId: client.profileId,
          imageProcessingJson: imgCfgJson,
          expectedCurrentVersionId: expVid,
          isAborted: () => signal.aborted,
          ...(parsed.audio ? { asrProfileId: base.asrProfileId } : {}),
          ...(input.sourceSnapshot ? { sourceSnapshot: input.sourceSnapshot } : {}),
        },
        input.forbidUnpublishedDraft ? { expectedCurrentVersionId: expVid, forbidUnpublishedDraft: true } : undefined,
      );
      if (!pub) throw new Error('知识库配置已变化或已停用，未发布本次结果');
      await kr.updateDocument(db, doc.id, { lastSyncedAt: new Date() });
      await triggerPostIngestSdkJobs(deps, base, doc, pub, input.overrides);
      return ver.id;
    },
    { detail: (vid) => `versionId=${vid}` },
  );
}

export async function runIngest(deps: KnowledgeDeps, job: JobRow, signal: AbortSignal): Promise<void> {
  const p = requirePayload(job);
  if (p.type !== 'ingest') throw new Error('job 类型不是 ingest');
  const doc = await kr.getDocument(deps.db, p.documentId);
  if (!doc) throw new Error(core.KNOWLEDGE_DOCUMENT_NOT_FOUND_MESSAGE);
  if (doc.contentKind === 'faq') {
    const spans = createJobSpanRecorder(deps.db, job.id);
    try {
      if (!p.versionId) throw new Error('FAQ ingest job 缺少 versionId');
      const vid = p.versionId;
      const chunks = await spans.recordSpan('embed', () => buildFaqChunks(deps, doc, job.id, vid, signal), {
        detail: (c) => `chunks=${c.length}`,
      });
      await spans.recordSpan('post_process', async () => {
        await kr
          .replaceChunks(deps.db, {
            baseId: doc.baseId,
            documentId: doc.id,
            versionId: vid,
            folderId: doc.folderId,
            jobId: job.id,
            isAborted: () => signal.aborted,
            chunks,
          })
          .catch(async (err: unknown) => {
            await ensureRunning(deps, job.id, signal);
            throw err;
          });
        await ensureRunning(deps, job.id, signal);
      });
    } catch (err) {
      await settleDocumentStatus(deps, doc, doc.currentVersionId ? 'ready' : 'pending');
      throw err;
    }
    return;
  }
  if (doc.status === 'disabled' || doc.disabledReason !== null) return;
  const snap = p.input;
  const blobSha = snap?.blobSha256 ?? doc.contentHash;
  if (!blobSha) throw new Error('文档没有已上传的原件');
  const expVid =
    doc.contentKind === 'wiki' ? doc.currentVersionId : snap ? snap.expectedCurrentVersionId : doc.currentVersionId;
  if (!doc.currentVersionId) await kr.updateDocument(deps.db, doc.id, { status: 'processing' });
  const overrides = extractProcessOverrides(p.overrides, doc.metadata);
  try {
    const data = Buffer.from(await Bun.file(core.knowledgeBlobPath(deps.knowledgeDir, blobSha)).arrayBuffer());
    await ingestContent(deps, doc, {
      filename: snap?.filename ?? filenameOf(doc),
      mimeType: snap?.mimeType ?? doc.mimeType,
      data,
      contentHash: blobSha,
      sourceRevision: null,
      origin: originOf(doc),
      versionMetadata: p.versionMetadata ?? {},
      publish: p.publish,
      expectedCurrentVersionId: expVid,
      ...(overrides ? { overrides } : {}),
      signal,
      jobId: job.id,
    });
  } catch (err) {
    await settleDocumentStatus(deps, doc, doc.currentVersionId ? 'ready' : 'failed');
    throw err;
  }
}
