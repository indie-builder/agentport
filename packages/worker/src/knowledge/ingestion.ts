import { readdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  KNOWLEDGE_SOURCE_NOT_FOUND_MESSAGE,
  KnowledgeModelError,
  knowledgeBlobPath,
  knowledgeBlobsRoot,
  knowledgeDocsRoot,
  knowledgeVersionImagePath,
  sha256Hex,
} from '@agentport/core';
import { repo, schema } from '@agentport/db';
import {
  type KnowledgeSourceProbeResult,
  knowledgeBaseSettingsSchema,
  knowledgeImageChunkMetadataSchema,
} from '@agentport/shared';
import { eq, inArray } from 'drizzle-orm';
import {
  type ConnectorNetwork,
  checkAborted,
  describeKnowledgeError,
  embedAll,
  embeddingClient,
  filenameOf,
  hasManualEdits,
  isRetryableKnowledgeError,
  KnowledgeCancelled,
  type KnowledgeDeps,
  type KnowledgeDocumentRow,
  type KnowledgeJobResult,
  type KnowledgeJobRow,
  KnowledgeProfileMismatch,
  type KnowledgeSourceRow,
  LIST_PAGE_SIZE,
  listAllPages,
  originOf,
  requirePayload,
  type SourceItem,
  SourceSnapshotStale,
  setStep,
  settleDocumentStatus,
} from './ingestion-core.js';
import { ingestContent, rebuildFaqDocument, runIngest } from './ingestion-docs.js';
import { runKnowledgeSummary, runKnowledgeTagging, runWikiGenerate } from './knowledge-sdk.js';
import { sourceNetworkOptions } from './source-connector-kit.js';
import { SourceAuthError } from './sources.js';

export {
  type ChunkDraft,
  type ConnectorNetwork,
  describeKnowledgeError,
  isRetryableKnowledgeError,
  KnowledgeCancelled,
  type KnowledgeConnector,
  type KnowledgeDeps,
  type KnowledgeJobResult,
  type SourceItem,
} from './ingestion-core.js';
export { runIngest } from './ingestion-docs.js';

const BLOB_RETENTION_MS = 24 * 60 * 60 * 1000;
const SYNC_CHECKPOINT_ITEMS = 50;
const SYNC_CHECKPOINT_MS = 30_000;

async function disableSourceDocument(deps: KnowledgeDeps, documentId: string): Promise<void> {
  await repo.knowledge.updateDocument(deps.db, documentId, {
    status: 'disabled',
    disabledReason: 'source',
  });
  await repo.knowledge.markWikiStaleByDocument(deps.db, documentId);
}

async function prepareSourceRun(
  deps: KnowledgeDeps,
  sourceId: string,
  options: { requireActive?: boolean; requireProbe?: boolean; emptyRangesMessage: string },
) {
  const read = await repo.knowledge.getSourceReadSnapshot(deps.db, sourceId);
  if (!read) throw new Error(KNOWLEDGE_SOURCE_NOT_FOUND_MESSAGE);
  const { source, snapshot } = read;
  if (options.requireActive && source.status !== 'active') throw new KnowledgeCancelled();
  const connector = deps.connectors[source.type];
  if (!connector || (options.requireProbe && !connector.probe))
    throw new Error(`不支持的来源类型 ${source.type}`);
  const ranges = snapshot.ranges.filter((range) => range.enabled);
  if (ranges.length === 0) throw new Error(options.emptyRangesMessage);
  const secrets = snapshot.secretsEncrypted ? await deps.decrypt(snapshot.secretsEncrypted) : {};
  const networkOptions = sourceNetworkOptions(deps);
  const network: ConnectorNetwork | undefined =
    Object.keys(networkOptions).length > 0 ? networkOptions : undefined;
  return { source, snapshot, connector, ranges, secrets, network };
}

async function upsertSourceItem(
  deps: KnowledgeDeps,
  source: KnowledgeSourceRow,
  snapshot: repo.knowledge.SourceReadSnapshot,
  jobId: string,
  syncRunId: string,
  item: SourceItem,
  rangeIds: ReadonlySet<string>,
  signal: AbortSignal,
): Promise<boolean> {
  const data = Buffer.isBuffer(item.content)
    ? item.content
    : Buffer.from(item.content.markdown, 'utf8');
  const contentHash = sha256Hex(data);
  const existing = await repo.knowledge.findSourceDocument(
    deps.db,
    source.baseId,
    source.type,
    item.sourceId,
  );
  const keepFull =
    item.completeness === 'summary' && existing?.metadata.contentCompleteness === 'full';
  const patch: repo.knowledge.SourceDocumentPatch = {
    title: item.title,
    sourceUrl: item.sourceUrl,
    sourcePath: item.sourcePath,
    mimeType: item.mimeType,
    sizeBytes: data.length,
    metadata: {
      ...(existing?.metadata ?? {}),
      originalFilename: item.title,
      ...(item.completeness && !keepFull ? { contentCompleteness: item.completeness } : {}),
    },
  };
  if (existing === null) await repo.governance.assertKnowledgeDocumentQuota(deps.db, source.baseId);
  const document =
    existing ??
    (await repo.knowledge.createDocument(deps.db, {
      baseId: source.baseId,
      folderId: null,
      sourceType: source.type,
      sourceId: item.sourceId,
      sourceConnectionId: source.id,
      ...patch,
    }));
  if (existing === null) await repo.governance.notifyKnowledgeDocumentQuota(deps.db, source.baseId);
  const authorized = await repo.knowledge.setDocumentSourceRanges(
    deps.db,
    document.id,
    [...rangeIds],
    snapshot,
    patch,
  );
  if (!authorized) throw new SourceSnapshotStale('来源配置已变化，本轮同步中止');
  if (existing?.contentHash === contentHash) return false;
  if (existing && keepFull) {
    deps.logger.warn(
      { sourceId: source.id, itemId: item.sourceId, documentId: existing.id },
      'feed summary skipped: existing full text kept',
    );
    await settleDocumentStatus(deps, authorized, authorized.currentVersionId ? 'ready' : 'failed');
    return false;
  }
  const skipReason =
    existing && authorized.disabledReason === 'manual'
      ? {
          code: 'manual_disabled' as const,
          log: 'manual_disabled: external update skipped, disabled state kept',
          msg: '文档已人工停用，已忽略外部内容更新',
        }
      : existing && (await hasManualEdits(deps, authorized))
        ? {
            code: 'manual_edit_conflict' as const,
            log: 'manual_edit_conflict: external update skipped, old version kept',
            msg: '外部内容更新与人工编辑冲突，已保留人工版本',
          }
        : null;
  if (skipReason) {
    deps.logger.warn(
      { sourceId: source.id, itemId: item.sourceId, documentId: existing?.id },
      skipReason.log,
    );
    await repo.knowledge.recordSyncItem(deps.db, {
      syncRunId,
      sourceId: source.id,
      rangeId: item.rangeId ?? null,
      externalId: item.sourceId,
      documentId: existing?.id ?? null,
      status: 'skipped',
      code: skipReason.code,
      message: skipReason.msg,
      retryable: false,
    });
    return false;
  }
  try {
    await ingestContent(deps, authorized, {
      filename: item.title,
      mimeType: item.mimeType,
      data,
      markdown: Buffer.isBuffer(item.content) ? undefined : item.content.markdown,
      sourceRevision: item.revision,
      origin: 'source',
      versionMetadata: item.completeness ? { contentCompleteness: item.completeness } : {},
      expectedCurrentVersionId: authorized.currentVersionId,
      sourceSnapshot: snapshot,
      signal,
      jobId,
    });
  } catch (err) {
    await settleDocumentStatus(deps, authorized, authorized.currentVersionId ? 'ready' : 'failed');
    throw err;
  }
  return existing === null || existing.status === 'disabled';
}

async function runSync(deps: KnowledgeDeps, job: KnowledgeJobRow, signal: AbortSignal) {
  const payload = requirePayload(job);
  if (payload.type !== 'sync') throw new Error('job 类型不是 sync');
  const { source, snapshot, connector, ranges, secrets, network } = await prepareSourceRun(
    deps,
    payload.sourceId,
    { requireActive: true, emptyRangesMessage: '来源没有启用的范围' },
  );
  const stats = { listed: 0, created: 0, updated: 0, disabled: 0, failed: 0 };
  const seen = new Set<string>();
  const rangeIdsByItem = new Map<string, Set<string>>();
  let complete = false;
  let hadItemIssues = false;
  let cursorAfter: Record<string, unknown> = source.cursor;
  let lastCheckpoint = Date.now();
  const checkpoint = async (cursor: Record<string, unknown>, status: { complete: boolean }) => {
    cursorAfter = cursor;
    complete = status.complete && stats.failed === 0 && !hadItemIssues;
    await deps.db
      .update(schema.knowledgeSyncRuns)
      .set({ cursorAfter: cursor })
      .where(eq(schema.knowledgeSyncRuns.id, payload.syncRunId));
    lastCheckpoint = Date.now();
  };
  const recordItemIssue = async (
    item: SourceItem,
    info: { status: 'failed' | 'skipped'; code: string; message: string; retryable: boolean },
    err?: unknown,
  ) => {
    hadItemIssues = true;
    if (info.retryable) stats.failed += 1;
    deps.logger.warn(
      {
        ...(err === undefined ? {} : { err }),
        sourceId: source.id,
        itemId: item.sourceId,
        code: info.code,
      },
      'sync item failed',
    );
    await repo.knowledge.recordSyncItem(deps.db, {
      syncRunId: payload.syncRunId,
      sourceId: source.id,
      rangeId: item.rangeId ?? null,
      externalId: item.sourceId,
      documentId: null,
      ...info,
    });
  };

  try {
    for await (const item of connector.sync({
      connectionId: source.id,
      config: snapshot.config,
      secrets,
      ranges: ranges.map(({ id, kind, externalId, ref, paths }) => ({
        id,
        kind,
        externalId,
        ref,
        paths,
      })),
      cursor: source.cursor,
      signal,
      ...(network ? { network } : {}),
      onCheckpoint: checkpoint,
    })) {
      checkAborted(signal);
      stats.listed += 1;
      try {
        if (item.failure) {
          await recordItemIssue(item, {
            status: item.failure.retryable ? 'failed' : 'skipped',
            ...item.failure,
          });
          continue;
        }
        if (item.deleted === true) {
          const existing = await repo.knowledge.findSourceDocument(
            deps.db,
            source.baseId,
            source.type,
            item.sourceId,
          );
          if (existing && existing.status !== 'disabled') {
            await disableSourceDocument(deps, existing.id);
            stats.disabled += 1;
          }
          continue;
        }
        seen.add(item.sourceId);
        const rangeIds = rangeIdsByItem.get(item.sourceId) ?? new Set<string>();
        const rangeId = item.rangeId ?? (ranges.length === 1 ? ranges[0]?.id : undefined);
        if (rangeId) rangeIds.add(rangeId);
        rangeIdsByItem.set(item.sourceId, rangeIds);
        if (
          await upsertSourceItem(
            deps,
            source,
            snapshot,
            job.id,
            payload.syncRunId,
            item,
            rangeIds,
            signal,
          )
        )
          stats.created += 1;
        else stats.updated += 1;
      } catch (err) {
        if (
          err instanceof KnowledgeCancelled ||
          err instanceof SourceAuthError ||
          err instanceof SourceSnapshotStale
        )
          throw err;
        const retryable = isRetryableKnowledgeError(err);
        if (!retryable) stats.failed += 1;
        await recordItemIssue(
          item,
          {
            status: 'failed',
            code: 'ingest_failed',
            message: describeKnowledgeError(err),
            retryable,
          },
          err,
        );
        if (retryable) throw err;
      }
      if (
        stats.listed % SYNC_CHECKPOINT_ITEMS === 0 ||
        Date.now() - lastCheckpoint > SYNC_CHECKPOINT_MS
      ) {
        await checkpoint(cursorAfter, { complete: false });
      }
    }
  } catch (err) {
    if (err instanceof KnowledgeCancelled) throw err;
    const authError = err instanceof SourceAuthError;
    if (authError || (err instanceof KnowledgeModelError && err.kind === 'auth')) {
      try {
        await repo.knowledge.updateSource(deps.db, source.id, { status: 'auth_error' });
      } finally {
        if (authError) await repo.knowledge.disableDocumentsBySource(deps.db, source.id);
      }
    }
    throw err;
  }

  if (stats.failed > 0) throw new Error(`${stats.failed} 个条目同步失败，游标未推进`);
  if (snapshot.config.syncDeletions === true && complete) {
    const documents = await listAllPages((cursor) =>
      repo.knowledge.listDocuments(deps.db, {
        baseId: source.baseId,
        sourceConnectionId: source.id,
        status: 'ready',
        limit: LIST_PAGE_SIZE,
        cursor,
      }),
    );
    for (const document of documents) {
      checkAborted(signal);
      if (document.sourceId !== null && seen.has(document.sourceId)) continue;
      await disableSourceDocument(deps, document.id);
      stats.disabled += 1;
    }
  }
  return { cursorAfter, stats };
}

async function runSourceProbe(
  deps: KnowledgeDeps,
  job: KnowledgeJobRow,
  signal: AbortSignal,
): Promise<KnowledgeSourceProbeResult> {
  const payload = requirePayload(job);
  if (payload.type !== 'source_probe') throw new Error('job 类型不是 source_probe');
  const { snapshot, connector, ranges, secrets, network } = await prepareSourceRun(
    deps,
    payload.sourceId,
    { requireProbe: true, emptyRangesMessage: '来源没有启用的范围，无法探测' },
  );
  const checks: KnowledgeSourceProbeResult['checks'] = [];
  for (const range of ranges) {
    checkAborted(signal);
    try {
      await connector.probe?.({
        config: snapshot.config,
        secrets,
        range: {
          kind: range.kind,
          externalId: range.externalId,
          ref: range.ref,
          paths: range.paths,
        },
        signal,
        ...(network ? { network } : {}),
      });
      checks.push({ rangeId: range.id, ok: true });
    } catch (err) {
      if (err instanceof KnowledgeCancelled || signal.aborted) throw err;
      checks.push({
        rangeId: range.id,
        ok: false,
        code: err instanceof SourceAuthError ? 'auth_failed' : 'probe_failed',
        message: describeKnowledgeError(err),
      });
    }
  }
  return { ok: checks.every((check) => check.ok), checks };
}

async function reembedMissing(
  deps: KnowledgeDeps,
  document: KnowledgeDocumentRow,
  signal: AbortSignal,
): Promise<void> {
  const versionId = document.currentVersionId;
  if (!versionId) throw new Error('文档没有当前版本');
  const base = await repo.knowledge.getBase(deps.db, document.baseId);
  if (!base) throw new Error('知识库不存在');
  const version = await repo.knowledge.getVersion(deps.db, versionId);
  if (!version) throw new Error('文档当前版本不存在');
  if (version.embeddingProfileId !== base.embeddingProfileId)
    throw new KnowledgeProfileMismatch(
      '当前版本使用的 embedding profile 与知识库不一致，请完整重建该文档',
    );
  const client = await embeddingClient(deps, base.embeddingProfileId);
  const chunks = await listAllPages((cursor) =>
    repo.knowledge.listChunks(deps.db, versionId, { limit: LIST_PAGE_SIZE, cursor }),
  );
  const imageProcessing = knowledgeBaseSettingsSchema.parse(base.settings).imageProcessing;
  const roleOf = (chunk: (typeof chunks)[number]) =>
    knowledgeImageChunkMetadataSchema.safeParse(chunk.metadata).data ?? null;
  const candidates = chunks.filter(
    (chunk) =>
      chunk.embedding === null &&
      chunk.indexRole !== 'parent' &&
      (imageProcessing.enabled || !roleOf(chunk)),
  );
  const textLike = candidates.filter((chunk) => roleOf(chunk)?.imageRole !== 'vector');
  const vectors = await embedAll(
    client,
    textLike.map((c) => c.content),
    signal,
  );
  for (const [index, chunk] of textLike.entries()) {
    checkAborted(signal);
    await repo.knowledge.patchChunk(deps.db, chunk.id, { embedding: vectors[index] ?? null });
  }
  const vectorChunks = candidates.flatMap((chunk) => {
    const image = roleOf(chunk);
    return image?.imageRole === 'vector' ? [{ chunk, image: image.image }] : [];
  });
  if (vectorChunks.length === 0) return;
  if (!client.imageVectors)
    throw new Error('当前 embedding profile 不支持图片向量，无法补齐 vector 分块');
  const whitelist = new Map((version.images ?? []).map((image) => [image.name, image.mimeType]));
  for (const { chunk, image } of vectorChunks) {
    checkAborted(signal);
    const mimeType = whitelist.get(image.name);
    if (!mimeType) throw new Error(`图片 ${image.name} 不在版本清单中`);
    const data = await readFile(
      knowledgeVersionImagePath(deps.knowledgeDir, document.id, versionId, image.name),
    ).catch(() => null);
    if (!data) throw new Error(`图片 ${image.name} 的文件缺失`);
    await repo.knowledge.patchChunk(deps.db, chunk.id, {
      embedding: await client.embedImage({ mimeType, dataBase64: data.toString('base64') }, signal),
    });
  }
}

async function runReindex(
  deps: KnowledgeDeps,
  job: KnowledgeJobRow,
  signal: AbortSignal,
): Promise<void> {
  const payload = requirePayload(job);
  if (payload.type !== 'reindex') throw new Error('job 类型不是 reindex');
  const documents = payload.documentIds?.length
    ? (
        await Promise.all(payload.documentIds.map((id) => repo.knowledge.getDocument(deps.db, id)))
      ).filter((row): row is KnowledgeDocumentRow => row !== null)
    : await listAllPages((cursor) =>
        repo.knowledge.listDocuments(deps.db, {
          baseId: payload.baseId,
          limit: LIST_PAGE_SIZE,
          cursor,
        }),
      );

  let failed = 0;
  for (const [index, document] of documents.entries()) {
    checkAborted(signal);
    try {
      if (payload.chunksOnly) {
        if (!document.currentVersionId)
          deps.logger.warn(
            { documentId: document.id },
            'chunksOnly skipped: document has no current version',
          );
        else await reembedMissing(deps, document, signal);
        continue;
      }
      const skip =
        document.status === 'disabled' || document.disabledReason !== null
          ? 'reindex skipped disabled document'
          : (await repo.knowledge.hasUnpublishedDraft(deps.db, document))
            ? 'reindex skipped: unpublished draft requires explicit publish'
            : document.sourceType === 'manual' &&
                document.contentKind === 'document' &&
                document.currentVersionId === null
              ? 'reindex skipped: manual document requires explicit ingest'
              : !payload.confirmOverwriteManualChunks && (await hasManualEdits(deps, document))
                ? 'reindex skipped: manual edits require confirmOverwriteManualChunks'
                : null;
      if (skip) {
        deps.logger.warn({ documentId: document.id }, skip);
        continue;
      }
      if (document.contentKind === 'faq') {
        await rebuildFaqDocument(deps, document, job.id, signal);
        continue;
      }
      if (!document.contentHash) throw new Error('文档没有已上传的原件');
      if (!document.currentVersionId)
        await repo.knowledge.updateDocument(deps.db, document.id, { status: 'processing' });
      const data = await readFile(knowledgeBlobPath(deps.knowledgeDir, document.contentHash));
      const sourceSnapshot = document.sourceConnectionId
        ? (await repo.knowledge.getSourceReadSnapshot(deps.db, document.sourceConnectionId))
            ?.snapshot
        : undefined;
      if (document.sourceConnectionId && !sourceSnapshot)
        throw new Error('来源不存在，未发布本次结果');
      await setStep(
        deps,
        job.id,
        `reindex:${index + 1}/${documents.length}`,
        Math.round((index / documents.length) * 100),
      );
      const indexedWikiVersion =
        document.contentKind === 'wiki' && document.currentVersionId
          ? await repo.knowledge.getVersion(deps.db, document.currentVersionId)
          : null;
      await ingestContent(deps, document, {
        filename: filenameOf(document),
        mimeType: document.mimeType,
        data,
        sourceRevision: null,
        origin: originOf(document),
        versionMetadata: {
          ...(typeof document.metadata.contentCompleteness === 'string'
            ? { contentCompleteness: document.metadata.contentCompleteness }
            : {}),
          ...(indexedWikiVersion
            ? {
                wikiPageId: indexedWikiVersion.metadata.wikiPageId,
                wikiVersionId: indexedWikiVersion.metadata.wikiVersionId,
              }
            : {}),
        },
        expectedCurrentVersionId: document.currentVersionId,
        forbidUnpublishedDraft: true,
        ...(sourceSnapshot ? { sourceSnapshot } : {}),
        signal,
        jobId: job.id,
      });
    } catch (err) {
      if (!document.currentVersionId) await settleDocumentStatus(deps, document, 'failed');
      if (err instanceof KnowledgeCancelled || err instanceof KnowledgeProfileMismatch) throw err;
      failed += 1;
      deps.logger.warn({ err, documentId: document.id }, 'reindex document failed');
      if (isRetryableKnowledgeError(err)) throw err;
    }
  }
  if (failed > 0) throw new Error(`${failed} 个文档重建失败，旧版本保留`);
}

async function pruneOldSubentries(
  root: string,
  keep: ReadonlySet<string>,
  cutoff: number,
  recursive: boolean,
  signal: AbortSignal,
) {
  for (const parent of await readdir(root).catch(() => [])) {
    checkAborted(signal);
    for (const child of await readdir(join(root, parent)).catch(() => [])) {
      if (keep.has(child)) continue;
      const target = join(root, parent, child);
      const info = await stat(target).catch(() => null);
      if (info && info.mtimeMs < cutoff)
        await rm(target, recursive ? { recursive: true, force: true } : { force: true });
    }
  }
}

async function runCleanup(
  deps: KnowledgeDeps,
  _job: KnowledgeJobRow,
  signal: AbortSignal,
): Promise<void> {
  const versions = await deps.db
    .select({
      id: schema.knowledgeDocumentVersions.id,
      blob: schema.knowledgeDocumentVersions.blobSha256,
    })
    .from(schema.knowledgeDocumentVersions);
  const referencedBlobs = new Set(versions.map((row) => row.blob));
  for (const row of await deps.db
    .selectDistinct({ blob: schema.knowledgeDocuments.contentHash })
    .from(schema.knowledgeDocuments)) {
    if (row.blob) referencedBlobs.add(row.blob);
  }
  const pending = await deps.db
    .select({ payload: schema.knowledgeJobs.payload })
    .from(schema.knowledgeJobs)
    .where(inArray(schema.knowledgeJobs.status, ['queued', 'running']));
  for (const { payload } of pending) {
    const blob =
      payload.input && typeof payload.input === 'object'
        ? (payload.input as Record<string, unknown>).blobSha256
        : undefined;
    if (typeof blob === 'string') referencedBlobs.add(blob);
  }
  const cutoff = Date.now() - BLOB_RETENTION_MS;
  await pruneOldSubentries(
    knowledgeBlobsRoot(deps.knowledgeDir),
    referencedBlobs,
    cutoff,
    false,
    signal,
  );
  await pruneOldSubentries(
    knowledgeDocsRoot(deps.knowledgeDir),
    new Set(versions.map((row) => row.id)),
    cutoff,
    true,
    signal,
  );
}

const sdkDeps = (deps: KnowledgeDeps, signal: AbortSignal) => ({
  db: deps.db,
  config: {
    KNOWLEDGE_DIR: deps.knowledgeDir,
    KNOWLEDGE_SUMMARY_MODEL: deps.summaryModel,
    KNOWLEDGE_WIKI_MODEL: deps.wikiModel,
    ANTHROPIC_BASE_URL: deps.anthropicBaseUrl,
  },
  signal,
  ...(deps.queryFn === undefined ? {} : { queryFn: deps.queryFn }),
});

const KNOWLEDGE_JOB_HANDLERS: Record<
  KnowledgeJobRow['type'],
  (
    deps: KnowledgeDeps,
    job: KnowledgeJobRow,
    signal: AbortSignal,
  ) => Promise<KnowledgeJobResult | undefined>
> = {
  ingest: async (deps, job, signal) => void (await runIngest(deps, job, signal)),
  reindex: async (deps, job, signal) => void (await runReindex(deps, job, signal)),
  sync: async (deps, job, signal) => ({ result: await runSync(deps, job, signal) }),
  source_probe: async (deps, job, signal) => ({
    probeResult: await runSourceProbe(deps, job, signal),
  }),
  cleanup: async (deps, job, signal) => void (await runCleanup(deps, job, signal)),
  wiki_generate: async (deps, job, signal) =>
    void (await runWikiGenerate(job, sdkDeps(deps, signal))),
  summary: async (deps, job, signal) =>
    void (await runKnowledgeSummary(job, sdkDeps(deps, signal))),
  tag_generate: async (deps, job, signal) =>
    void (await runKnowledgeTagging(job, sdkDeps(deps, signal))),
};

export function runKnowledgeJob(
  deps: KnowledgeDeps,
  job: KnowledgeJobRow,
  signal: AbortSignal,
): Promise<KnowledgeJobResult | undefined> {
  return KNOWLEDGE_JOB_HANDLERS[job.type](deps, job, signal);
}
