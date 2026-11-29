import * as core from '@agentport/core';
import { assertServerEndpoint } from '@agentport/core/net-guard';
import { repo } from '@agentport/db';
import * as sp from '@agentport/shared';
import { sql } from 'drizzle-orm';
import { isPgCode } from '../../http/errors.js';
import { pageOptions } from '../../http/pagination.js';
import { mapCursorPage } from '../../http/route-helpers.js';
import { publishKnowledgeCancel } from '../../queue/producer.js';
import * as s from './shared.js';

const rk = repo.knowledge;
const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
type JobRow = NonNullable<Awaited<ReturnType<typeof rk.getJob>>>;
type ProfileRow = Awaited<ReturnType<typeof rk.listModelProfiles>>[number];

export function toJob(
  r: NonNullable<Awaited<ReturnType<typeof rk.listJobs>>>['items'][number] | JobRow,
) {
  const row = s.isoDates(r);
  return {
    id: row.id,
    type: row.type,
    status: row.status,
    step: row.step,
    progress: row.progress,
    attempts: row.attempts,
    error: row.error,
    result: row.result,
    documentId: row.documentId,
    sourceId: row.sourceId,
    documentTitle: 'documentTitle' in row ? row.documentTitle : null,
    sourceName: 'sourceName' in row ? row.sourceName : null,
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    endedAt: row.endedAt,
  };
}

export const listJobs = async (
  deps: s.KnowledgeDeps,
  query: s.KIn['jobs']['list']['query'],
  access?: sp.ResourceAccessFilter,
) => {
  const { baseId, documentId, status, ids, ...rest } = query;
  const opts = {
    ...pageOptions(rest),
    ...s.compactPatch({ baseId, documentId, status, ids, access }),
  };
  return mapCursorPage(await rk.listJobs(deps.db, opts), toJob);
};

export async function retryJob(deps: s.KnowledgeDeps, row: JobRow) {
  if (row.status !== 'failed' && row.status !== 'cancelled')
    core.fail('CONFLICT', '只有失败或已取消的任务可以重试');
  const payload = sp.knowledgeJobPayloadSchema.parse(row.payload);
  if (payload.type === 'sync')
    return { jobId: (await s.enqueueSourceSync(deps, payload.sourceId)).job.id };

  let faqDraftBinding: { versionId: string; jobKey: 'indexingJobId' | 'faqImportJobId' } | null =
    null;
  if (payload.type === 'ingest' && payload.publish === 'draft' && payload.versionId !== undefined) {
    const doc = await rk.getDocument(deps.db, payload.documentId);
    const ver = doc ? await rk.getVersion(deps.db, payload.versionId) : null;
    if (
      doc?.contentKind === 'faq' &&
      doc.id === row.documentId &&
      doc.baseId === row.baseId &&
      ver?.documentId === doc.id &&
      ver.metadata.publication === 'draft'
    ) {
      if (ver.metadata.faqImport === undefined)
        faqDraftBinding = { versionId: ver.id, jobKey: 'indexingJobId' };
      else if (sp.knowledgeFaqImportMetadataSchema.safeParse(ver.metadata.faqImport).success)
        faqDraftBinding = { versionId: ver.id, jobKey: 'faqImportJobId' };
    }
  }
  if (
    faqDraftBinding ||
    ((payload.type === 'ingest' || payload.type === 'reindex') && row.documentId !== null)
  ) {
    if (row.documentId === null) s.notFound('文档');
    const job = await rk.createDocumentRetryJob(deps.db, {
      baseId: row.baseId,
      documentId: row.documentId,
      sourceId: row.sourceId,
      payload,
      ...(faqDraftBinding ? { faqDraftBinding } : {}),
    });
    if (!job) s.notFound('文档');
    await s.enqueueKnowledgeJobs(deps.log, [job]);
    return { jobId: job.id };
  }
  const refs = { baseId: row.baseId, documentId: row.documentId, sourceId: row.sourceId };
  return { jobId: (await s.enqueue(deps, payload, refs)).id };
}

export async function cancelJob(deps: s.KnowledgeDeps, row: JobRow) {
  if (row.status === 'queued') {
    const cancelled = await rk.finishJob(deps.db, row.id, {
      fromStatus: 'queued',
      status: 'cancelled',
      error: 'cancelled',
    });
    if (cancelled) {
      if (cancelled.type === 'summary' && cancelled.documentId !== null) {
        const p = sp.knowledgeJobPayloadSchema.safeParse(cancelled.payload);
        const verId = p.success && p.data.type === 'summary' ? p.data.versionId : undefined;
        await rk.failDocumentSummary(
          deps.db,
          cancelled.documentId,
          sp.SUMMARY_CANCELLED_MESSAGE,
          verId,
        );
      }
      return toJob(cancelled);
    }
    const claimed = await rk.getJob(deps.db, row.id);
    if (claimed?.status !== 'running') core.fail('CONFLICT', '任务已结束，无法取消');
    await publishKnowledgeCancel(claimed.id);
    return toJob(claimed);
  }
  if (row.status !== 'running') core.fail('CONFLICT', '任务已结束，无法取消');
  await publishKnowledgeCancel(row.id);
  return toJob(row);
}

const toProfile = ({
  secretsEncrypted,
  hasSecret,
  ...rest
}: Omit<ProfileRow, 'hasSecret'> & { hasSecret?: boolean; secretsEncrypted?: string | null }) =>
  s.isoDates({ ...rest, hasSecret: hasSecret ?? secretsEncrypted !== null });

const checkEndpoint = (deps: s.KnowledgeDeps, url: string) =>
  assertServerEndpoint(url, {
    nodeEnv: deps.config.NODE_ENV,
    allowlist: deps.config.KNOWLEDGE_PRIVATE_HOST_ALLOWLIST,
  });

const supportsImg = (r: {
  model: string;
  embeddingProtocol: sp.KnowledgeEmbeddingProtocol;
  imageInputEnabled: boolean;
}) =>
  sp.supportsKnowledgeImageVectors({
    protocol: r.embeddingProtocol,
    model: r.model,
    supportsImageInput: r.imageInputEnabled,
  });

function assertImageCapability(input: {
  kind: sp.KnowledgeModelProfileKind;
  model: string;
  embeddingProtocol: sp.KnowledgeEmbeddingProtocol;
  imageInputEnabled: boolean;
}) {
  if (!input.imageInputEnabled) return;
  if (input.kind === 'asr') core.fail('INVALID_INPUT', 'ASR profile 不支持图片输入');
  if (input.kind !== 'embedding')
    core.fail('INVALID_INPUT', '只有 embedding profile 可以开启图片输入');
  if (!supportsImg(input))
    core.fail('INVALID_INPUT', '图片输入需要 embeddingProtocol=cohere_v2 且 model=embed-v4.0');
}

export async function listModelProfiles(deps: s.KnowledgeDeps, view: 'selection' | undefined) {
  const rows = await rk.listModelProfiles(deps.db);
  if (view !== 'selection') return rows.map(toProfile);
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    kind: r.kind,
    enabled: r.enabled,
    supportsImageVectors: r.kind === 'embedding' && r.enabled && supportsImg(r),
  }));
}

export async function createModelProfile(
  deps: s.KnowledgeDeps,
  input: s.KIn['modelProfiles']['create']['body'],
) {
  assertImageCapability(input);
  try {
    await checkEndpoint(deps, input.endpointUrl);
    const enc = input.apiKey
      ? await core.encryptSecrets({ apiKey: input.apiKey }, deps.config.APP_SECRET_KEY)
      : null;
    const dims = input.kind === 'embedding' ? sp.KNOWLEDGE_EMBEDDING_DIMENSIONS : null;
    return toProfile(
      await rk.createModelProfile(deps.db, { ...input, dimensions: dims, secretsEncrypted: enc }),
    );
  } catch (err) {
    if (isPgCode(err, '23505')) core.fail('CONFLICT', '同类型下已有同名 profile');
    throw err;
  }
}

export async function updateModelProfile(
  deps: s.KnowledgeDeps,
  profileId: string,
  body: s.KIn['modelProfiles']['update']['body'],
) {
  const { apiKey, ...rest } = body;
  if (rest.endpointUrl !== undefined) await checkEndpoint(deps, rest.endpointUrl);
  const current =
    (await rk.getModelProfileWithSecret(deps.db, profileId)) ?? s.notFound('模型 profile');
  if (
    current.kind === 'asr' &&
    rest.embeddingProtocol !== undefined &&
    rest.embeddingProtocol !== 'openai'
  )
    core.fail('INVALID_INPUT', 'ASR profile 固定使用 openai 转录协议');
  assertImageCapability({
    kind: current.kind,
    model: rest.model ?? current.model,
    embeddingProtocol: rest.embeddingProtocol ?? current.embeddingProtocol,
    imageInputEnabled: rest.imageInputEnabled ?? current.imageInputEnabled,
  });
  const changedSpace =
    (rest.model !== undefined && rest.model !== current.model) ||
    (rest.embeddingProtocol !== undefined &&
      rest.embeddingProtocol !== current.embeddingProtocol) ||
    (rest.imageInputEnabled !== undefined && rest.imageInputEnabled !== current.imageInputEnabled);
  if (changedSpace) {
    const res = await deps.db.execute<{ referenced: boolean }>(sql`
      select exists(
        select 1 from knowledge_bases where embedding_profile_id = ${current.id}
        union all select 1 from knowledge_bases where asr_profile_id = ${current.id}
        union all select 1 from knowledge_document_versions where embedding_profile_id = ${current.id}
      ) as referenced
    `);
    if (res[0]?.referenced)
      core.fail(
        'CONFLICT',
        '该 profile 已被知识库引用，不能原地更换模型、协议或图片能力；请新建 profile 后切换并重建',
      );
  }
  const secPatch =
    apiKey === undefined
      ? {}
      : {
          secretsEncrypted:
            apiKey === null
              ? null
              : await core.encryptSecrets({ apiKey }, deps.config.APP_SECRET_KEY),
        };
  const row =
    (await rk.updateModelProfile(deps.db, profileId, s.compactPatch({ ...rest, ...secPatch }))) ??
    s.notFound('模型 profile');
  return toProfile(row);
}

export async function deleteModelProfile(deps: s.KnowledgeDeps, profileId: string) {
  try {
    if (!(await rk.deleteModelProfile(deps.db, profileId))) s.notFound('模型 profile');
  } catch (err) {
    if (isPgCode(err, '23001') || isPgCode(err, '23503'))
      core.fail('CONFLICT', '该 profile 仍被知识库使用，请先切换或删除知识库');
    throw err;
  }
}

export async function testModelProfile(
  deps: s.KnowledgeDeps,
  profileId: string,
): Promise<{ ok: true } | { ok: false; kind: core.KnowledgeModelError['kind'] }> {
  const row =
    (await rk.getModelProfileWithSecret(deps.db, profileId)) ?? s.notFound('模型 profile');
  if (row.kind === 'asr') core.fail('CONFLICT', 'ASR 请通过显式音频上传验证');
  await checkEndpoint(deps, row.endpointUrl);
  const apiKey = row.secretsEncrypted
    ? (await core.decryptSecrets(row.secretsEncrypted, deps.config.APP_SECRET_KEY)).apiKey
    : undefined;
  try {
    if (row.kind === 'embedding') {
      const p = {
        endpointUrl: row.endpointUrl,
        model: row.model,
        dimensions: sp.KNOWLEDGE_EMBEDDING_DIMENSIONS,
        embeddingProtocol: row.embeddingProtocol,
        imageInputEnabled: row.imageInputEnabled,
        ...(apiKey ? { apiKey } : {}),
      };
      await core.embedTexts(p, ['ping'], undefined, 'search_query');
      if (row.imageInputEnabled)
        await core.embedImages(p, [{ mimeType: 'image/png', dataBase64: TINY_PNG_B64 }]);
    } else {
      await core.rerankDocuments(
        { endpointUrl: row.endpointUrl, model: row.model, ...(apiKey ? { apiKey } : {}) },
        'ping',
        ['pong'],
      );
    }
    return { ok: true as const };
  } catch (err) {
    if (err instanceof core.KnowledgeModelError) return { ok: false as const, kind: err.kind };
    throw err;
  }
}
