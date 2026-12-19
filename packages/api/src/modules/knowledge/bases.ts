import * as C from '@agentport/core';
import { assertServerEndpoint } from '@agentport/core/net-guard';
import { newId, repo } from '@agentport/db';
import * as S from '@agentport/shared';
import { sql } from 'drizzle-orm';

import { requirePermission, requireUser, resourceAccessFilter } from '../../http/access.js';
import { actorOf, type RequestContext as Ctx } from '../../http/context.js';
import { isFkViolation, rethrowConflict } from '../../http/errors.js';
import { mapPage, pageOptions, requireCursorPage } from '../../http/pagination.js';
import { publishKnowledgeCancel } from '../../queue/producer.js';
import * as M from './common.js';

const [K, H] = [repo.knowledge, M.os];
const TINY_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const ZERO_BASE_STATS: S.KnowledgeBaseStats = {
  documentCount: 0,
  faqCount: 0,
  wikiPageCount: 0,
  activeJobCount: 0,
};
type ImgCap = { embeddingProtocol: S.KnowledgeEmbeddingProtocol; model: string; imageInputEnabled: boolean };
type JobRow = NonNullable<Awaited<ReturnType<typeof K.getJob>>>;
type JobListRow = NonNullable<Awaited<ReturnType<typeof K.listJobs>>>['items'][number];

const toProfile = <T extends { secretsEncrypted: string | null }>({ secretsEncrypted, ...pub }: T) => ({
  ...pub,
  hasSecret: secretsEncrypted !== null,
});
const toJob = (r: JobRow | JobListRow) => ({
  ...r,
  baseId: r.baseId ?? null,
  baseName: 'baseName' in r ? r.baseName : null,
  documentTitle: 'documentTitle' in r ? r.documentTitle : null,
  sourceName: 'sourceName' in r ? r.sourceName : null,
  spans: Array.isArray(r.spans) ? r.spans : [],
});
const supportsImg = (p: ImgCap) =>
  S.supportsKnowledgeImageVectors({
    protocol: p.embeddingProtocol,
    model: p.model,
    supportsImageInput: p.imageInputEnabled,
  });
const encryptKey = (c: Ctx, apiKey: string | null | undefined) =>
  apiKey === undefined ? undefined : apiKey ? C.encryptSecrets({ apiKey }, c.config.APP_SECRET_KEY) : null;

async function validateProfiles(
  c: Ctx,
  ids: {
    embeddingProfileId: string;
    rerankProfileId?: string | null | undefined;
    asrProfileId?: string | null | undefined;
  },
  settings: S.KnowledgeBaseSettings,
  cur?: M.BaseRow,
) {
  if (settings.chunkOverlap >= settings.chunkTokens) M.bad(M.CHUNK_OVERLAP_INVALID_MESSAGE);
  const [rerId, asrId] = [ids.rerankProfileId ?? null, ids.asrProfileId ?? null];
  const [emb, rer, asr] = await Promise.all([
    K.getModelProfileWithSecret(c.db, ids.embeddingProfileId),
    rerId ? K.getModelProfileWithSecret(c.db, rerId) : null,
    asrId ? K.getModelProfileWithSecret(c.db, asrId) : null,
  ]);
  const chgEmb = !cur || ids.embeddingProfileId !== cur.embeddingProfileId;
  if (chgEmb ? emb?.kind !== 'embedding' || !emb.enabled : !emb)
    M.bad(chgEmb ? 'embedding profile 不存在、类型不符或已禁用' : 'embedding profile 不存在，可能已被删除');
  if ((!cur || rerId !== cur.rerankProfileId) && rerId && (rer?.kind !== 'rerank' || !rer.enabled))
    M.bad('rerank profile 不存在、类型不符或已禁用');
  const chgAsr = !cur || asrId !== cur.asrProfileId;
  if (asrId && (chgAsr ? asr?.kind !== 'asr' || !asr.enabled : !asr))
    M.bad(chgAsr ? C.ASR_PROFILE_INVALID_MESSAGE : 'ASR profile 不存在，可能已被删除');
  if (
    settings.imageProcessing.enabled &&
    settings.imageProcessing.imageVectorEnabled &&
    !(emb?.enabled && supportsImg(emb))
  )
    M.conf(
      '图片向量需要当前 embedding profile 为 cohere_v2 + embed-v4.0 且开启图片输入；请先创建并切换到满足条件的 profile',
    );
}

async function createBase(
  c: Ctx,
  input: Omit<Parameters<typeof K.createBase>[1], 'id' | 'serverId' | 'ownerBusinessId'>,
  extraAudit?: { action: string; input: unknown },
) {
  await validateProfiles(c, input, input.settings);
  const [baseId, ownerBusinessId] = [newId('knowledgeBase'), requireUser(c).businessId];
  return c.db
    .transaction(async (tx) => {
      if (await K.baseSlugExists(tx, input.slug)) M.conf('该 slug 已被占用，请换一个');
      const srv = await repo.servers.upsertManagedServer(tx, {
        kind: 'knowledge',
        resourceId: baseId,
        slug: input.slug,
        ownerBusinessId,
      });
      const created = await K.createBase(tx, { ...input, id: baseId, serverId: srv.id, ownerBusinessId });
      await M.writeAuditTx(tx, c, 'knowledge.base.created', created.id, { slug: created.slug });
      if (extraAudit) await M.writeAuditTx(tx, c, extraAudit.action, created.id, extraAudit.input);
      return created;
    })
    .catch((e) => rethrowConflict(e, '该 slug 已被占用，请换一个'));
}

function assertImgCap(p: ImgCap & { kind: S.KnowledgeModelProfileKind }) {
  if (!p.imageInputEnabled) return;
  if (p.kind === 'asr') M.bad('ASR profile 不支持图片输入');
  if (p.kind !== 'embedding') M.bad('只有 embedding profile 可以开启图片输入');
  if (!supportsImg(p)) M.bad('图片输入需要 embeddingProtocol=cohere_v2 且 model=embed-v4.0');
}

const assertUrl = (c: Ctx, url: string) =>
  assertServerEndpoint(url, { nodeEnv: c.config.NODE_ENV, allowlist: c.config.KNOWLEDGE_PRIVATE_HOST_ALLOWLIST });

export const baseHandlers = {
  pins: H.bases.pins.handler(async ({ context: c }) => {
    const a = actorOf(c);
    return { baseIds: a === '' || a === 'anonymous' ? [] : await K.listPinnedBaseIds(c.db, a) };
  }),
  setPin: H.bases.setPin.handler(async ({ input: { params, body }, context: c }) => {
    await K.setBasePin(c.db, actorOf(c), (await M.authBase(c, params.id)).id, body.pinned);
    return { pinned: body.pinned };
  }),
  list: H.bases.list.handler(async ({ input: { query }, context: c }) => {
    const access = await resourceAccessFilter(c, 'knowledge.read', 'knowledge_base', 'read');
    const page = requireCursorPage(await K.listBases(c.db, pageOptions(query), access));
    const stats = await K.getBaseListStats(
      c.db,
      page.items.map((b) => b.id),
    );
    return {
      items: page.items.map((b) => ({ ...b, ...(stats.get(b.id) ?? ZERO_BASE_STATS) })),
      nextCursor: page.nextCursor,
    };
  }),
  create: H.bases.create.handler(({ input: { body }, context: c }) => createBase(c, body)),
  get: H.bases.get.handler(async ({ input: { params }, context: c }) => {
    const row = await M.authBase(c, params.id);
    const stats = await K.getBaseListStats(c.db, [row.id]);
    return { ...row, ...(stats.get(row.id) ?? ZERO_BASE_STATS) };
  }),
  summary: H.bases.summary.handler(async ({ input: { params }, context: c }) => {
    await M.authBase(c, params.id);
    return (await K.getBaseSummary(c.db, params.id)) ?? M.notFound('知识库');
  }),
  activity: H.bases.activity.handler(async ({ input: { params, query }, context: c }) =>
    requireCursorPage(await K.listBaseActivity(c.db, (await M.authBase(c, params.id)).id, pageOptions(query))),
  ),
  chunkPreview: H.bases.chunkPreview.handler(async ({ input: { params, body }, context: c }) => {
    const row = await M.authBase(c, params.id);
    const [chunkSize, chunkOverlap] = [
      body.chunkTokens ?? row.settings.chunkTokens,
      body.chunkOverlap ?? row.settings.chunkOverlap,
    ];
    if (chunkOverlap >= chunkSize) M.bad(M.CHUNK_OVERLAP_INVALID_MESSAGE);
    const res = C.chunkMarkdownWithStrategy(body.sample, {
      chunkSize,
      chunkOverlap,
      strategy: body.chunkStrategy ?? row.settings.chunkStrategy ?? 'auto',
      separators: body.chunkSeparators ?? row.settings.chunkSeparators,
      parentChildEnabled: body.parentChildEnabled ?? row.settings.parentChildEnabled ?? true,
      parentChunkTokens: body.parentChunkTokens ?? row.settings.parentChunkTokens,
    });
    return {
      strategyUsed: res.strategyUsed,
      totalChunks: res.stats.totalChunks,
      parentCount: res.stats.parentCount,
      avgTokens: res.stats.avgTokens,
      minTokens: res.stats.minTokens,
      maxTokens: res.stats.maxTokens,
      chunks: res.chunks.slice(0, 50).map((x) => ({
        index: x.ordinal,
        heading: x.heading,
        content: x.content,
        length: x.content.length,
        estimatedTokens: x.estimatedTokens,
        parentOrdinal: x.parentOrdinal,
        indexRole: x.indexRole,
      })),
      stats: {
        count: res.stats.totalChunks,
        avgChars: res.stats.avgChars,
        minChars: res.stats.minChars,
        maxChars: res.stats.maxChars,
      },
      truncated: res.chunks.length > 50,
    };
  }),
  update: H.bases.update.handler(async ({ input: { params, body }, context: c }) => {
    const cur = await M.authBase(c, params.id, 'knowledge.update');
    const { settings: sp, ...rest } = body;
    const merged = S.knowledgeBaseSettingsSchema.safeParse({
      ...cur.settings,
      ...M.defined(sp ?? {}),
      imageProcessing: { ...cur.settings.imageProcessing, ...sp?.imageProcessing },
    });
    if (!merged.success) M.bad(merged.error.issues[0]?.message ?? '知识库设置不合法');
    const settings = merged.data;
    const ids = {
      embeddingProfileId: rest.embeddingProfileId ?? cur.embeddingProfileId,
      rerankProfileId: rest.rerankProfileId === undefined ? cur.rerankProfileId : rest.rerankProfileId,
      asrProfileId: rest.asrProfileId === undefined ? cur.asrProfileId : rest.asrProfileId,
    };
    await validateProfiles(c, ids, settings, cur);
    const fields: string[] = (
      ['name', 'description', 'status', 'embeddingProfileId', 'rerankProfileId', 'asrProfileId'] as const
    ).filter((k) => rest[k] !== undefined && rest[k] !== cur[k]);
    if (sp !== undefined && JSON.stringify(cur.settings) !== JSON.stringify(settings)) fields.push('settings');
    const audit = fields.length ? M.auditEntry(c, 'knowledge.base.updated', cur.id, { fields }) : undefined;
    return (
      (await K.updateBase(c.db, cur.id, { ...rest, ...(sp !== undefined && { settings }) }, audit)) ??
      M.notFound('知识库')
    );
  }),
  remove: H.bases.remove.handler(async ({ input: { params }, context: c }) => {
    const row = await M.authBase(c, params.id, 'knowledge.delete');
    await c.db.transaction(async (tx) => {
      const agents = await tx.execute<{ agent_id: string }>(
        sql`select agent_id from agent_servers where server_id = ${row.serverId}`,
      );
      await repo.servers.deleteManagedServer(tx, { kind: 'knowledge', resourceId: row.id, serverId: row.serverId });
      await M.writeAuditTx(tx, c, 'knowledge.base.deleted', row.id, { unboundAgents: agents.map((e) => e.agent_id) });
    });
  }),
  duplicate: H.bases.duplicate.handler(async ({ input: { params, body }, context: c }) => {
    const src = await M.authBase(c, params.id);
    const suf = (s: string) => `${src.slug.slice(0, 64 - s.length)}${s}`;
    let slug = body.slug;
    if (!slug) {
      slug = suf('-copy');
      for (let i = 2; await K.baseSlugExists(c.db, slug); i += 1) slug = suf(`-${i}`);
    }
    const patch = {
      ...src,
      slug,
      name: body.name ?? `${src.name.slice(0, 117)} 副本`,
      description: body.description ?? src.description,
    };
    return createBase(c, patch, { action: 'knowledge.base.duplicated', input: { sourceId: src.id, slug } });
  }),
  folders: H.bases.folders.handler(async ({ input: { params }, context: c }) =>
    K.listAllFolders(c.db, (await M.authBase(c, params.id)).id),
  ),
  createFolder: H.bases.createFolder.handler(async ({ input: { params, body }, context: c }) => {
    const base = await M.authBase(c, params.id, 'knowledge.content.manage');
    const { parentId, name } = body;
    const parent = parentId ? await K.getFolder(c.db, parentId) : null;
    if (parentId && (!parent || parent.baseId !== base.id)) M.bad('父文件夹不存在或属于其他知识库');
    if (name.includes('/')) M.bad('文件夹名称不能包含 "/"');
    const row = {
      baseId: base.id,
      parentId: parent?.id ?? null,
      name,
      path: parent ? `${parent.path}/${name}` : `/${name}`,
    };
    const audit = M.auditEntry(c, 'knowledge.folder.created', undefined, { baseId: base.id, name });
    return K.createFolder(c.db, row, audit).catch((e) => rethrowConflict(e, '同级下已有同名文件夹'));
  }),
  tags: H.bases.tags.handler(async ({ input: { params }, context: c }) =>
    K.listTags(c.db, (await M.authBase(c, params.id)).id),
  ),
  createTag: H.bases.createTag.handler(async ({ input: { params, body }, context: c }) => {
    const base = await M.authBase(c, params.id, 'knowledge.content.manage');
    const audit = M.auditEntry(c, 'knowledge.tag.created', undefined, { baseId: base.id });
    return (await K.findTagByName(c.db, base.id, body.name)) ?? K.upsertTag(c.db, base.id, body.name, audit);
  }),
  generateProfile: H.bases.generateProfile.handler(async ({ input: { params }, context: c }) => {
    const base = await M.authBase(c, params.baseId, 'knowledge.execute');
    if (base.status !== 'active') M.conf(C.KNOWLEDGE_BASE_DISABLED_MESSAGE);
    const job = await c.db.transaction(async (tx) => {
      const created = await M.createJob(tx, { type: 'profile_generate', baseId: base.id }, base.id, null);
      await M.writeAuditTx(tx, c, 'knowledge.base.profile_generate_requested', base.id, { jobId: created.id });
      return created;
    });
    await M.enqueueAfterCommit(c.log, job);
    return { jobId: job.id };
  }),
  updateProfile: H.bases.updateProfile.handler(async ({ input: { params, body }, context: c }) => {
    const cur = await M.authBase(c, params.baseId, 'knowledge.update');
    const profile = S.knowledgeBaseProfileSchema.parse({
      gist: body.gist.trim(),
      topics: [...new Set(body.topics.map((t) => t.trim()).filter(Boolean))].slice(0, 20),
      sampleQuestions: [...new Set(body.sampleQuestions.map((q) => q.trim()).filter(Boolean))].slice(0, 20),
      updatedAt: new Date().toISOString(),
      origin: 'manual',
    });
    const settings = { ...cur.settings, profile };
    const audit = M.auditEntry(c, 'knowledge.base.profile_updated', cur.id, { origin: 'manual' });
    return (await K.updateBase(c.db, cur.id, { settings }, audit)) ?? M.notFound('知识库');
  }),
};

export const folderHandlers = {
  remove: H.folders.remove.handler(async ({ input: { params }, context: c }) => {
    const cur = await M.authFolder(c, params.folderId, 'knowledge.content.manage');
    const audit = M.auditEntry(c, 'knowledge.folder.deleted', cur.id, { baseId: cur.baseId, path: cur.path });
    if (!(await K.deleteFolder(c.db, cur.id, audit))) M.notFound('文件夹');
  }),
  update: H.folders.update.handler(async ({ input: { params, body }, context: c }) => {
    const cur = await M.authFolder(c, params.folderId, 'knowledge.content.manage');
    if (body.name?.includes('/')) M.bad('文件夹名称不能包含 "/"');
    const audit = M.auditEntry(c, 'knowledge.folder.updated', cur.id, { baseId: cur.baseId, ...M.defined(body) });
    return (
      (await K.updateFolder(c.db, cur.id, body, audit).catch((e) => rethrowConflict(e, '同级下已有同名文件夹'))) ?? cur
    );
  }),
};

export const tagHandlers = {
  update: H.tags.update.handler(async ({ input: { params, body }, context: c }) => {
    const tag = await M.authTag(c, params.tagId, 'knowledge.content.manage');
    const audit = M.auditEntry(c, 'knowledge.tag.renamed', tag.id, { name: body.name, baseId: tag.baseId });
    return (
      (await K.updateTag(c.db, tag.id, body.name, audit).catch((e) => rethrowConflict(e, '同名标签已存在'))) ??
      M.notFound('标签')
    );
  }),
  remove: H.tags.remove.handler(async ({ input: { params }, context: c }) => {
    const tag = await M.authTag(c, params.tagId, 'knowledge.content.manage');
    if (!(await K.deleteTag(c.db, tag.id, M.auditEntry(c, 'knowledge.tag.deleted', tag.id, { baseId: tag.baseId }))))
      M.notFound('标签');
  }),
};

export const jobHandlers = {
  list: H.jobs.list.handler(async ({ input: { query }, context: c }) => {
    const { baseId, documentId, status, kind, ids, ...rest } = query;
    if (baseId !== undefined) await M.authBase(c, baseId);
    const access =
      baseId === undefined ? await resourceAccessFilter(c, 'knowledge.read', 'knowledge_base', 'read') : undefined;
    return mapPage(
      await K.listJobs(c.db, { ...pageOptions(rest), ...M.defined({ baseId, documentId, status, kind, ids, access }) }),
      toJob,
    );
  }),
  get: H.jobs.get.handler(async ({ input: { params }, context: c }) => toJob(await M.authJob(c, params.jobId))),
  retry: H.jobs.retry.handler(async ({ input: { params }, context: c }) => {
    const row = await M.authJob(c, params.jobId, 'knowledge.execute');
    if (row.type === 'summary' || row.type === 'tag_generate' || row.type === 'question_generate') {
      await requirePermission(c, 'knowledge.content.manage');
      if (row.documentId === null) M.conf('任务缺少目标文档，无法重试');
      await M.authDoc(c, row.documentId, 'knowledge.content.manage');
    }
    if (row.status !== 'failed' && row.status !== 'cancelled') M.conf('只有失败或已取消的任务可以重试');
    const payload = S.knowledgeJobPayloadSchema.parse(row.payload);
    const retryAudit = (extra?: Record<string, unknown>) =>
      M.auditEntry(c, 'knowledge.job.retried', row.id, { baseId: row.baseId, type: row.type, ...extra });
    if (payload.type === 'sync')
      return {
        jobId: (await M.enqueueSourceSync(c, payload.sourceId, retryAudit({ sourceId: payload.sourceId }))).job.id,
      };

    let faqDraftBinding: { versionId: string; jobKey: 'indexingJobId' | 'faqImportJobId' } | null = null;
    if (payload.type === 'ingest' && payload.publish === 'draft' && payload.versionId !== undefined) {
      const doc = await K.getDocument(c.db, payload.documentId);
      const ver = doc ? await K.getVersion(c.db, payload.versionId) : null;
      if (
        doc?.contentKind === 'faq' &&
        doc.id === row.documentId &&
        doc.baseId === row.baseId &&
        ver?.documentId === doc.id &&
        ver.metadata.publication === 'draft'
      ) {
        if (ver.metadata.faqImport === undefined) faqDraftBinding = { versionId: ver.id, jobKey: 'indexingJobId' };
        else if (S.knowledgeFaqImportMetadataSchema.safeParse(ver.metadata.faqImport).success)
          faqDraftBinding = { versionId: ver.id, jobKey: 'faqImportJobId' };
      }
    }
    const { baseId, documentId, sourceId } = row;
    if (faqDraftBinding || ((payload.type === 'ingest' || payload.type === 'reindex') && documentId !== null)) {
      if (documentId === null) M.notFound('文档');
      const job =
        (await K.createDocumentRetryJob(
          c.db,
          {
            baseId,
            documentId,
            sourceId,
            payload,
            ...(faqDraftBinding && { faqDraftBinding }),
          },
          retryAudit({ documentId }),
        )) ?? M.notFound('文档');
      await M.enqueueAfterCommit(c.log, job);
      return { jobId: job.id };
    }
    const job = await c.db.transaction(async (tx) => {
      const created = await M.createJob(tx, payload, baseId, documentId, sourceId);
      await M.writeAuditTx(tx, c, 'knowledge.job.retried', row.id, { baseId, type: row.type, documentId, sourceId });
      return created;
    });
    await M.enqueueAfterCommit(c.log, job);
    return { jobId: job.id };
  }),
  cancel: H.jobs.cancel.handler(async ({ input: { params }, context: c }) => {
    const row = await M.authJob(c, params.jobId, 'knowledge.execute');
    let target: JobRow | null = row;
    if (row.status === 'queued') {
      const fin = await c.db.transaction(async (tx) => {
        const cancelled = await K.finishJob(tx, row.id, {
          fromStatus: 'queued',
          status: 'cancelled',
          error: 'cancelled',
        });
        if (!cancelled) return null;
        if (cancelled.type === 'summary' && cancelled.documentId !== null) {
          const p = S.knowledgeJobPayloadSchema.safeParse(cancelled.payload);
          await K.failDocumentSummary(
            tx,
            cancelled.documentId,
            S.SUMMARY_CANCELLED_MESSAGE,
            p.success && p.data.type === 'summary' ? p.data.versionId : undefined,
          );
        }
        await M.writeAuditTx(tx, c, 'knowledge.job.cancelled', cancelled.id, {
          baseId: cancelled.baseId,
          type: cancelled.type,
          mode: 'immediate',
        });
        return cancelled;
      });
      if (fin) return toJob(fin);
      target = await K.getJob(c.db, row.id);
    }
    if (target?.status !== 'running') M.conf('任务已结束，无法取消');
    await publishKnowledgeCancel(target.id);
    await c.db.transaction((tx) =>
      M.writeAuditTx(tx, c, 'knowledge.job.cancelled', target.id, {
        baseId: target.baseId,
        type: target.type,
        mode: 'signal',
      }),
    );
    return toJob(target);
  }),
};

export const modelProfileHandlers = {
  remove: H.modelProfiles.remove.handler(async ({ input: { params }, context: c }) => {
    const audit = M.auditEntry(c, 'knowledge.model_profile.deleted', params.profileId);
    try {
      if (!(await K.deleteModelProfile(c.db, params.profileId, audit))) M.notFound('模型 profile');
    } catch (err) {
      if (isFkViolation(err)) M.conf('该 profile 仍被知识库使用，请先切换或删除知识库');
      throw err;
    }
  }),
  list: H.modelProfiles.list.handler(async ({ input: { query }, context: c }) => {
    await requirePermission(c, query.view === 'selection' ? 'knowledge.read' : 'knowledge.models.manage');
    const rows = await K.listModelProfiles(c.db);
    return query.view !== 'selection'
      ? rows
      : rows.map(({ id, name, kind, enabled, ...r }) => ({
          id,
          name,
          kind,
          enabled,
          supportsImageVectors: kind === 'embedding' && enabled && supportsImg(r),
        }));
  }),
  create: H.modelProfiles.create.handler(async ({ input: { body: b }, context: c }) => {
    assertImgCap(b);
    await assertUrl(c, b.endpointUrl);
    const secretsEncrypted = (await encryptKey(c, b.apiKey)) ?? null;
    const dimensions = b.kind === 'embedding' ? S.KNOWLEDGE_EMBEDDING_DIMENSIONS : null;
    const audit = M.auditEntry(c, 'knowledge.model_profile.created', undefined, { kind: b.kind, name: b.name });
    return toProfile(
      await K.createModelProfile(c.db, { ...b, dimensions, secretsEncrypted }, audit).catch((e) =>
        rethrowConflict(e, '同类型下已有同名 profile'),
      ),
    );
  }),
  update: H.modelProfiles.update.handler(
    async ({
      input: {
        params,
        body: { apiKey, ...rest },
      },
      context: c,
    }) => {
      if (rest.endpointUrl !== undefined) await assertUrl(c, rest.endpointUrl);
      const cur = (await K.getModelProfileWithSecret(c.db, params.profileId)) ?? M.notFound('模型 profile');
      if (cur.kind === 'asr' && rest.embeddingProtocol !== undefined && rest.embeddingProtocol !== 'openai')
        M.bad('ASR profile 固定使用 openai 转录协议');
      assertImgCap({
        kind: cur.kind,
        model: rest.model ?? cur.model,
        embeddingProtocol: rest.embeddingProtocol ?? cur.embeddingProtocol,
        imageInputEnabled: rest.imageInputEnabled ?? cur.imageInputEnabled,
      });
      if (
        (['model', 'embeddingProtocol', 'imageInputEnabled'] as const).some(
          (k) => rest[k] !== undefined && rest[k] !== cur[k],
        )
      ) {
        const [ref] = await c.db.execute<{ referenced: boolean }>(sql`
        select exists(
          select 1 from knowledge_bases where embedding_profile_id = ${cur.id}
          union all select 1 from knowledge_bases where asr_profile_id = ${cur.id}
          union all select 1 from knowledge_document_versions where embedding_profile_id = ${cur.id}
        ) as referenced`);
        if (ref?.referenced)
          M.conf('该 profile 已被知识库引用，不能原地更换模型、协议或图片能力；请新建 profile 后切换并重建');
      }
      const secretsEncrypted = await encryptKey(c, apiKey);
      const fields = [
        ...(['name', 'endpointUrl', 'model', 'embeddingProtocol', 'imageInputEnabled', 'enabled'] as const).filter(
          (k) => rest[k] !== undefined && rest[k] !== cur[k],
        ),
        ...(secretsEncrypted !== undefined ? ['apiKey'] : []),
      ];
      const audit = M.auditEntry(c, 'knowledge.model_profile.updated', cur.id, { fields });
      return toProfile(
        (await K.updateModelProfile(
          c.db,
          params.profileId,
          {
            ...rest,
            ...(secretsEncrypted !== undefined && { secretsEncrypted }),
          },
          audit,
        )) ?? M.notFound('模型 profile'),
      );
    },
  ),
  test: H.modelProfiles.test.handler(async ({ input: { params }, context: c }) => {
    const row = (await K.getModelProfileWithSecret(c.db, params.profileId)) ?? M.notFound('模型 profile');
    await assertUrl(c, row.endpointUrl);
    const apiKey = row.secretsEncrypted
      ? (await C.decryptSecrets(row.secretsEncrypted, c.config.APP_SECRET_KEY)).apiKey
      : undefined;
    try {
      if (row.kind === 'embedding') {
        const emb = { ...row, dimensions: S.KNOWLEDGE_EMBEDDING_DIMENSIONS, ...(apiKey && { apiKey }) };
        await C.embedTexts(emb, ['ping'], undefined, 'search_query');
        if (row.imageInputEnabled) await C.embedImages(emb, [{ mimeType: 'image/png', dataBase64: TINY_PNG }]);
      } else if (row.kind === 'asr') {
        await C.transcribeAudio(
          { endpointUrl: row.endpointUrl, model: row.model, ...(apiKey && { apiKey }) },
          { data: C.buildSilentWav(), filename: 'ping.wav', mimeType: 'audio/wav' },
        );
      } else
        await C.rerankDocuments({ endpointUrl: row.endpointUrl, model: row.model, ...(apiKey && { apiKey }) }, 'ping', [
          'pong',
        ]);
      return { ok: true as const };
    } catch (err) {
      if (err instanceof C.KnowledgeModelError) return { ok: false as const, kind: err.kind };
      throw err;
    }
  }),
};
