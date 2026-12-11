import * as C from '@agentport/core';
import { assertServerEndpoint } from '@agentport/core/net-guard';
import { newId, repo } from '@agentport/db';
import * as S from '@agentport/shared';
import { sql } from 'drizzle-orm';

import { requirePermission, resourceAccessFilter } from '../../http/access.js';
import { isPgCode } from '../../http/errors.js';
import { pageOptions } from '../../http/pagination.js';
import { publishKnowledgeCancel } from '../../queue/producer.js';
import * as M from './common.js';

const K = repo.knowledge;
const TINY_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
function bad(m: string): never {
  C.fail('INVALID_INPUT', m);
}
function conf(m: string): never {
  C.fail('CONFLICT', m);
}

const toBase = ({ ownerBusinessId: _o, ...r }: M.BaseRow) => M.withDates(r);
const toProfile = <T extends { secretsEncrypted: string | null; createdAt: Date; updatedAt: Date }>({
  secretsEncrypted,
  ...pub
}: T) => M.withDates({ ...pub, hasSecret: secretsEncrypted !== null });

type JobRow = NonNullable<Awaited<ReturnType<typeof K.getJob>>>;
type JobListRow = NonNullable<Awaited<ReturnType<typeof K.listJobs>>>['items'][number];
const toJob = (r: JobRow | JobListRow) => ({
  id: r.id,
  type: r.type,
  status: r.status,
  step: r.step,
  progress: r.progress,
  attempts: r.attempts,
  error: r.error,
  result: r.result,
  documentId: r.documentId,
  sourceId: r.sourceId,
  documentTitle: 'documentTitle' in r ? r.documentTitle : null,
  sourceName: 'sourceName' in r ? r.sourceName : null,
  createdAt: r.createdAt.toISOString(),
  startedAt: r.startedAt?.toISOString() ?? null,
  endedAt: r.endedAt?.toISOString() ?? null,
});

const supportsImg = (p: {
  embeddingProtocol: S.KnowledgeEmbeddingProtocol;
  model: string;
  imageInputEnabled: boolean;
}) =>
  S.supportsKnowledgeImageVectors({
    protocol: p.embeddingProtocol,
    model: p.model,
    supportsImageInput: p.imageInputEnabled,
  });

async function validateProfiles(
  d: M.KnowledgeDeps,
  ids: { embeddingProfileId: string; rerankProfileId: string | null; asrProfileId: string | null },
  settings: S.KnowledgeBaseSettings,
  cur?: M.BaseRow,
) {
  if (settings.chunkOverlap >= settings.chunkTokens) bad(M.CHUNK_OVERLAP_INVALID_MESSAGE);
  const [emb, rer, asr] = await Promise.all([
    K.getModelProfileWithSecret(d.db, ids.embeddingProfileId),
    ids.rerankProfileId ? K.getModelProfileWithSecret(d.db, ids.rerankProfileId) : null,
    ids.asrProfileId ? K.getModelProfileWithSecret(d.db, ids.asrProfileId) : null,
  ]);
  if (!cur || ids.embeddingProfileId !== cur.embeddingProfileId) {
    if (emb?.kind !== 'embedding' || !emb.enabled) bad('embedding profile 不存在、类型不符或已禁用');
  } else if (!emb) bad('embedding profile 不存在，可能已被删除');
  if (
    (!cur || ids.rerankProfileId !== cur.rerankProfileId) &&
    ids.rerankProfileId &&
    (rer?.kind !== 'rerank' || !rer.enabled)
  )
    bad('rerank profile 不存在、类型不符或已禁用');
  if (!cur || ids.asrProfileId !== cur.asrProfileId) {
    if (ids.asrProfileId && (asr?.kind !== 'asr' || !asr.enabled)) bad(C.ASR_PROFILE_INVALID_MESSAGE);
  } else if (ids.asrProfileId && !asr) bad('ASR profile 不存在，可能已被删除');
  if (
    settings.imageProcessing.enabled &&
    settings.imageProcessing.imageVectorEnabled &&
    !(emb.enabled && supportsImg(emb))
  )
    conf(
      '图片向量需要当前 embedding profile 为 cohere_v2 + embed-v4.0 且开启图片输入；请先创建并切换到满足条件的 profile',
    );
}

async function createBase(
  d: M.KnowledgeDeps,
  input: {
    slug: string;
    name: string;
    description: string;
    embeddingProfileId: string;
    rerankProfileId: string | null;
    asrProfileId: string | null;
    status?: S.KnowledgeBaseStatus | undefined;
    settings: S.KnowledgeBaseSettings;
  },
  extraAudit?: { action: string; input: unknown },
) {
  await validateProfiles(d, input, input.settings);
  try {
    const baseId = newId('knowledgeBase');
    const row = await d.db.transaction(async (tx) => {
      if (await K.baseSlugExists(tx, input.slug)) conf('该 slug 已被占用，请换一个');
      const srv = await repo.servers.upsertManagedServer(tx, {
        kind: 'knowledge',
        resourceId: baseId,
        slug: input.slug,
        ownerBusinessId: d.businessId,
      });
      const created = await K.createBase(tx, {
        ...input,
        id: baseId,
        serverId: srv.id,
        ownerBusinessId: d.businessId,
      });
      await M.writeAuditTx(tx, d, 'knowledge.base.created', created.id, { slug: created.slug });
      if (extraAudit) await M.writeAuditTx(tx, d, extraAudit.action, created.id, extraAudit.input);
      return created;
    });
    return toBase(row);
  } catch (err) {
    if (isPgCode(err, '23505')) conf('该 slug 已被占用，请换一个');
    throw err;
  }
}

function assertImgCap(p: {
  kind: S.KnowledgeModelProfileKind;
  model: string;
  embeddingProtocol: S.KnowledgeEmbeddingProtocol;
  imageInputEnabled: boolean;
}) {
  if (!p.imageInputEnabled) return;
  if (p.kind === 'asr') bad('ASR profile 不支持图片输入');
  if (p.kind !== 'embedding') bad('只有 embedding profile 可以开启图片输入');
  if (!supportsImg(p)) bad('图片输入需要 embeddingProtocol=cohere_v2 且 model=embed-v4.0');
}

const assertUrl = (d: M.KnowledgeDeps, url: string) =>
  assertServerEndpoint(url, {
    nodeEnv: d.config.NODE_ENV,
    allowlist: d.config.KNOWLEDGE_PRIVATE_HOST_ALLOWLIST,
  });

export const baseHandlers = {
  pins: M.os.bases.pins.handler(async ({ context }) => {
    const d = M.depsOf(context);
    return {
      baseIds: d.actor === '' || d.actor === 'anonymous' ? [] : await K.listPinnedBaseIds(d.db, d.actor),
    };
  }),
  setPin: M.os.bases.setPin.handler(async ({ input, context }) => {
    const base = await M.authBase(context, input.params.id);
    await K.setBasePin(context.db, M.depsOf(context).actor, base.id, input.body.pinned);
    return { pinned: input.body.pinned };
  }),
  list: M.os.bases.list.handler(async ({ input, context }) =>
    M.pageOf(
      await K.listBases(
        context.db,
        pageOptions(input.query),
        await resourceAccessFilter(context, 'knowledge.read', 'knowledge_base', 'read'),
      ),
      toBase,
    ),
  ),
  create: M.os.bases.create.handler(({ input, context }) => createBase(M.depsOf(context), input.body)),
  get: M.os.bases.get.handler(async ({ input, context }) => toBase(await M.authBase(context, input.params.id))),
  summary: M.os.bases.summary.handler(async ({ input, context }) => {
    await M.authBase(context, input.params.id);
    const s = await K.getBaseSummary(context.db, input.params.id);
    if (!s) M.notFound('知识库');
    return { ...s, lastJob: s.lastJob && M.withDates(s.lastJob) };
  }),
  activity: M.os.bases.activity.handler(async ({ input, context }) => {
    const base = await M.authBase(context, input.params.id);
    return M.pageOf(await K.listBaseActivity(context.db, base.id, pageOptions(input.query)), M.withCreated);
  }),
  chunkPreview: M.os.bases.chunkPreview.handler(async ({ input, context }) => {
    const row = await M.authBase(context, input.params.id);
    const [size, overlap] = [
      input.body.chunkTokens ?? row.settings.chunkTokens,
      input.body.chunkOverlap ?? row.settings.chunkOverlap,
    ];
    if (overlap >= size) bad(M.CHUNK_OVERLAP_INVALID_MESSAGE);
    const blocks = C.markdownBlocks(input.body.sample, (line, startOffset = 0, endOffset = startOffset) => ({
      page: 'unknown',
      line,
      startOffset,
      endOffset,
    }));
    const chunks = C.chunkBlocks(blocks, input.body.sample, {
      chunkSize: size,
      chunkOverlap: overlap,
    });
    const lens = chunks.map((c) => c.content.length);
    return {
      chunks: chunks.slice(0, 50).map((c, index) => ({
        index,
        heading: c.heading,
        content: c.content,
        length: c.content.length,
      })),
      stats: {
        count: chunks.length,
        avgChars: lens.length ? Math.round(lens.reduce((a, b) => a + b, 0) / lens.length) : 0,
        minChars: lens.length ? Math.min(...lens) : 0,
        maxChars: lens.length ? Math.max(...lens) : 0,
      },
      truncated: chunks.length > 50,
    };
  }),
  update: M.os.bases.update.handler(async ({ input, context }) => {
    const cur = await M.authBase(context, input.params.id, 'knowledge.update');
    const d = M.depsOf(context);
    const { settings: sp, ...rest } = input.body;
    const merged = S.knowledgeBaseSettingsSchema.safeParse({
      ...cur.settings,
      ...M.defined({
        chunkTokens: sp?.chunkTokens,
        chunkOverlap: sp?.chunkOverlap,
        wikiAutoUpdate: sp?.wikiAutoUpdate,
        autoSummary: sp?.autoSummary,
        autoTag: sp?.autoTag,
      }),
      imageProcessing: { ...cur.settings.imageProcessing, ...sp?.imageProcessing },
    });
    if (!merged.success) bad(merged.error.issues[0]?.message ?? '知识库设置不合法');
    const settings = merged.data;
    await validateProfiles(
      d,
      {
        embeddingProfileId: rest.embeddingProfileId ?? cur.embeddingProfileId,
        rerankProfileId: rest.rerankProfileId === undefined ? cur.rerankProfileId : rest.rerankProfileId,
        asrProfileId: rest.asrProfileId === undefined ? cur.asrProfileId : rest.asrProfileId,
      },
      settings,
      cur,
    );
    const fields: string[] = (
      ['name', 'description', 'status', 'embeddingProfileId', 'rerankProfileId', 'asrProfileId'] as const
    ).filter((k) => rest[k] !== undefined && rest[k] !== cur[k]);
    if (sp !== undefined && JSON.stringify(cur.settings) !== JSON.stringify(settings)) fields.push('settings');
    const row = await K.updateBase(
      d.db,
      cur.id,
      {
        ...rest,
        ...(sp !== undefined && { settings }),
      },
      fields.length ? M.auditEntry(d, 'knowledge.base.updated', cur.id, { fields }) : undefined,
    );
    if (!row) M.notFound('知识库');
    return toBase(row);
  }),
  remove: M.os.bases.remove.handler(async ({ input, context }) => {
    const row = await M.authBase(context, input.params.id, 'knowledge.delete');
    const d = M.depsOf(context);
    await d.db.transaction(async (tx) => {
      const agents = await tx.execute<{ agent_id: string }>(
        sql`select agent_id from agent_servers where server_id = ${row.serverId}`,
      );
      await repo.servers.deleteManagedServer(tx, {
        kind: 'knowledge',
        resourceId: row.id,
        serverId: row.serverId,
      });
      await M.writeAuditTx(tx, d, 'knowledge.base.deleted', row.id, {
        unboundAgents: agents.map((e) => e.agent_id),
      });
    });
  }),
  duplicate: M.os.bases.duplicate.handler(async ({ input, context }) => {
    const src = await M.authBase(context, input.params.id);
    const d = M.depsOf(context);
    const suf = (s: string) => `${src.slug.slice(0, 64 - s.length)}${s}`;
    let slug = input.body.slug;
    if (!slug) {
      slug = suf('-copy');
      for (let i = 2; await K.baseSlugExists(d.db, slug); i += 1) slug = suf(`-${i}`);
    }
    return createBase(
      d,
      {
        ...src,
        slug,
        name: input.body.name ?? `${src.name.slice(0, 117)} 副本`,
        description: input.body.description ?? src.description,
      },
      { action: 'knowledge.base.duplicated', input: { sourceId: src.id, slug } },
    );
  }),
  folders: M.os.bases.folders.handler(async ({ input, context }) => {
    const base = await M.authBase(context, input.params.id);
    return (await K.listAllFolders(context.db, base.id)).map(M.withCreated);
  }),
  createFolder: M.os.bases.createFolder.handler(async ({ input, context }) => {
    const base = await M.authBase(context, input.params.id, 'knowledge.content.manage');
    const { parentId, name } = input.body;
    const parent = parentId ? await K.getFolder(context.db, parentId) : null;
    if (parentId && (!parent || parent.baseId !== base.id)) bad('父文件夹不存在或属于其他知识库');
    if (name.includes('/')) bad('文件夹名称不能包含 "/"');
    try {
      return M.withCreated(
        await K.createFolder(
          context.db,
          {
            baseId: base.id,
            parentId: parent?.id ?? null,
            name,
            path: parent ? `${parent.path}/${name}` : `/${name}`,
          },
          M.auditEntry(M.depsOf(context), 'knowledge.folder.created', undefined, { baseId: base.id, name }),
        ),
      );
    } catch (err) {
      if (isPgCode(err, '23505')) conf('同级下已有同名文件夹');
      throw err;
    }
  }),
  tags: M.os.bases.tags.handler(async ({ input, context }) => {
    await M.authBase(context, input.params.id);
    return (await K.listTags(context.db, input.params.id)).map(M.withCreated);
  }),
  createTag: M.os.bases.createTag.handler(async ({ input, context }) => {
    const base = await M.authBase(context, input.params.id, 'knowledge.content.manage');
    const ex = await K.findTagByName(context.db, base.id, input.body.name);
    if (ex) return M.withCreated(ex);
    const row = await K.upsertTag(
      context.db,
      base.id,
      input.body.name,
      M.auditEntry(M.depsOf(context), 'knowledge.tag.created', undefined, { baseId: base.id }),
    );
    return M.withCreated(row);
  }),
};

export const folderHandlers = {
  remove: M.os.folders.remove.handler(async ({ input, context }) => {
    const cur = await M.authFolder(context, input.params.folderId, 'knowledge.content.manage');
    const del = await K.deleteFolder(
      context.db,
      cur.id,
      M.auditEntry(M.depsOf(context), 'knowledge.folder.deleted', cur.id, {
        baseId: cur.baseId,
        path: cur.path,
      }),
    );
    if (!del) M.notFound('文件夹');
  }),
  update: M.os.folders.update.handler(async ({ input, context }) => {
    const cur = await M.authFolder(context, input.params.folderId, 'knowledge.content.manage');
    if (input.body.name?.includes('/')) bad('文件夹名称不能包含 "/"');
    try {
      const upd = await K.updateFolder(
        context.db,
        cur.id,
        input.body,
        M.auditEntry(M.depsOf(context), 'knowledge.folder.updated', cur.id, {
          baseId: cur.baseId,
          ...M.defined({ name: input.body.name, parentId: input.body.parentId }),
        }),
      );
      return M.withCreated(upd ?? cur);
    } catch (err) {
      if (isPgCode(err, '23505')) conf('同级下已有同名文件夹');
      throw err;
    }
  }),
};

export const tagHandlers = {
  update: M.os.tags.update.handler(async ({ input, context }) => {
    const tag = await M.authTag(context, input.params.tagId, 'knowledge.content.manage');
    try {
      const row = await K.updateTag(
        context.db,
        tag.id,
        input.body.name,
        M.auditEntry(M.depsOf(context), 'knowledge.tag.renamed', tag.id, {
          name: input.body.name,
          baseId: tag.baseId,
        }),
      );
      if (!row) M.notFound('标签');
      return M.withCreated(row);
    } catch (err) {
      if (isPgCode(err, '23505')) conf('同名标签已存在');
      throw err;
    }
  }),
  remove: M.os.tags.remove.handler(async ({ input, context }) => {
    const tag = await M.authTag(context, input.params.tagId, 'knowledge.content.manage');
    const del = await K.deleteTag(
      context.db,
      tag.id,
      M.auditEntry(M.depsOf(context), 'knowledge.tag.deleted', tag.id, { baseId: tag.baseId }),
    );
    if (!del) M.notFound('标签');
  }),
};

export const jobHandlers = {
  list: M.os.jobs.list.handler(async ({ input, context }) => {
    const { baseId, documentId, status, ids, ...rest } = input.query;
    if (baseId !== undefined) await M.authBase(context, baseId);
    const access =
      baseId === undefined
        ? await resourceAccessFilter(context, 'knowledge.read', 'knowledge_base', 'read')
        : undefined;
    return M.pageOf(
      await K.listJobs(context.db, {
        ...pageOptions(rest),
        ...M.defined({ baseId, documentId, status, ids, access }),
      }),
      toJob,
    );
  }),
  get: M.os.jobs.get.handler(async ({ input, context }) => toJob(await M.authJob(context, input.params.jobId))),
  retry: M.os.jobs.retry.handler(async ({ input, context }) => {
    const row = await M.authJob(context, input.params.jobId, 'knowledge.execute');
    if (row.type === 'summary' || row.type === 'tag_generate') {
      await requirePermission(context, 'knowledge.content.manage');
      if (row.documentId === null) conf('任务缺少目标文档，无法重试');
      await M.authDoc(context, row.documentId, 'knowledge.content.manage');
    }
    if (row.status !== 'failed' && row.status !== 'cancelled') conf('只有失败或已取消的任务可以重试');
    const d = M.depsOf(context);
    const payload = S.knowledgeJobPayloadSchema.parse(row.payload);
    if (payload.type === 'sync') return { jobId: (await M.enqueueSourceSync(d, payload.sourceId)).job.id };

    let faqDraftBinding: { versionId: string; jobKey: 'indexingJobId' | 'faqImportJobId' } | null = null;
    if (payload.type === 'ingest' && payload.publish === 'draft' && payload.versionId !== undefined) {
      const doc = await K.getDocument(d.db, payload.documentId);
      const ver = doc ? await K.getVersion(d.db, payload.versionId) : null;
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
    if (faqDraftBinding || ((payload.type === 'ingest' || payload.type === 'reindex') && row.documentId !== null)) {
      if (row.documentId === null) M.notFound('文档');
      const job = await K.createDocumentRetryJob(d.db, {
        baseId: row.baseId,
        documentId: row.documentId,
        sourceId: row.sourceId,
        payload,
        ...(faqDraftBinding && { faqDraftBinding }),
      });
      if (!job) M.notFound('文档');
      await M.enqueueAfterCommit(d.log, job);
      return { jobId: job.id };
    }
    return {
      jobId: (
        await M.enqueue(d, payload, {
          baseId: row.baseId,
          documentId: row.documentId,
          sourceId: row.sourceId,
        })
      ).id,
    };
  }),
  cancel: M.os.jobs.cancel.handler(async ({ input, context }) => {
    const row = await M.authJob(context, input.params.jobId, 'knowledge.execute');
    let target: JobRow | null = row;
    if (row.status === 'queued') {
      const c = await K.finishJob(context.db, row.id, {
        fromStatus: 'queued',
        status: 'cancelled',
        error: 'cancelled',
      });
      if (c) {
        if (c.type === 'summary' && c.documentId !== null) {
          const p = S.knowledgeJobPayloadSchema.safeParse(c.payload);
          await K.failDocumentSummary(
            context.db,
            c.documentId,
            S.SUMMARY_CANCELLED_MESSAGE,
            p.success && p.data.type === 'summary' ? p.data.versionId : undefined,
          );
        }
        return toJob(c);
      }
      target = await K.getJob(context.db, row.id);
    }
    if (target?.status !== 'running') conf('任务已结束，无法取消');
    await publishKnowledgeCancel(target.id);
    return toJob(target);
  }),
};

export const modelProfileHandlers = {
  remove: M.os.modelProfiles.remove.handler(async ({ input, context }) => {
    try {
      if (!(await K.deleteModelProfile(context.db, input.params.profileId))) M.notFound('模型 profile');
    } catch (err) {
      if (isPgCode(err, '23001') || isPgCode(err, '23503')) conf('该 profile 仍被知识库使用，请先切换或删除知识库');
      throw err;
    }
  }),
  list: M.os.modelProfiles.list.handler(async ({ input, context }) => {
    await requirePermission(context, input.query.view === 'selection' ? 'knowledge.read' : 'knowledge.models.manage');
    const rows = await K.listModelProfiles(context.db);
    if (input.query.view !== 'selection') return rows.map(M.withDates);
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      kind: r.kind,
      enabled: r.enabled,
      supportsImageVectors: r.kind === 'embedding' && r.enabled && supportsImg(r),
    }));
  }),
  create: M.os.modelProfiles.create.handler(async ({ input, context }) => {
    const d = M.depsOf(context);
    assertImgCap(input.body);
    try {
      await assertUrl(d, input.body.endpointUrl);
      return toProfile(
        await K.createModelProfile(d.db, {
          ...input.body,
          dimensions: input.body.kind === 'embedding' ? S.KNOWLEDGE_EMBEDDING_DIMENSIONS : null,
          secretsEncrypted: input.body.apiKey
            ? await C.encryptSecrets({ apiKey: input.body.apiKey }, d.config.APP_SECRET_KEY)
            : null,
        }),
      );
    } catch (err) {
      if (isPgCode(err, '23505')) conf('同类型下已有同名 profile');
      throw err;
    }
  }),
  update: M.os.modelProfiles.update.handler(async ({ input, context }) => {
    const d = M.depsOf(context);
    const { apiKey, ...rest } = input.body;
    if (rest.endpointUrl !== undefined) await assertUrl(d, rest.endpointUrl);
    const cur = await K.getModelProfileWithSecret(d.db, input.params.profileId);
    if (!cur) M.notFound('模型 profile');
    if (cur.kind === 'asr' && rest.embeddingProtocol !== undefined && rest.embeddingProtocol !== 'openai')
      bad('ASR profile 固定使用 openai 转录协议');
    assertImgCap({
      kind: cur.kind,
      model: rest.model ?? cur.model,
      embeddingProtocol: rest.embeddingProtocol ?? cur.embeddingProtocol,
      imageInputEnabled: rest.imageInputEnabled ?? cur.imageInputEnabled,
    });
    if (
      (rest.model !== undefined && rest.model !== cur.model) ||
      (rest.embeddingProtocol !== undefined && rest.embeddingProtocol !== cur.embeddingProtocol) ||
      (rest.imageInputEnabled !== undefined && rest.imageInputEnabled !== cur.imageInputEnabled)
    ) {
      const [ref] = await d.db.execute<{ referenced: boolean }>(sql`
        select exists(
          select 1 from knowledge_bases where embedding_profile_id = ${cur.id}
          union all select 1 from knowledge_bases where asr_profile_id = ${cur.id}
          union all select 1 from knowledge_document_versions where embedding_profile_id = ${cur.id}
        ) as referenced
      `);
      if (ref?.referenced)
        conf('该 profile 已被知识库引用，不能原地更换模型、协议或图片能力；请新建 profile 后切换并重建');
    }
    const row = await K.updateModelProfile(d.db, input.params.profileId, {
      ...rest,
      ...(apiKey !== undefined && {
        secretsEncrypted: apiKey === null ? null : await C.encryptSecrets({ apiKey }, d.config.APP_SECRET_KEY),
      }),
    });
    if (!row) M.notFound('模型 profile');
    return toProfile(row);
  }),
  test: M.os.modelProfiles.test.handler(async ({ input, context }) => {
    const d = M.depsOf(context);
    const row = await K.getModelProfileWithSecret(d.db, input.params.profileId);
    if (!row) M.notFound('模型 profile');
    if (row.kind === 'asr') conf('ASR 请通过显式音频上传验证');
    await assertUrl(d, row.endpointUrl);
    const apiKey = row.secretsEncrypted
      ? (await C.decryptSecrets(row.secretsEncrypted, d.config.APP_SECRET_KEY)).apiKey
      : undefined;
    try {
      if (row.kind === 'embedding') {
        const emb = {
          endpointUrl: row.endpointUrl,
          model: row.model,
          dimensions: S.KNOWLEDGE_EMBEDDING_DIMENSIONS,
          embeddingProtocol: row.embeddingProtocol,
          imageInputEnabled: row.imageInputEnabled,
          ...(apiKey && { apiKey }),
        };
        await C.embedTexts(emb, ['ping'], undefined, 'search_query');
        if (row.imageInputEnabled) await C.embedImages(emb, [{ mimeType: 'image/png', dataBase64: TINY_PNG }]);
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
