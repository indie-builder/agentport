import { readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

import * as core from '@agentport/core';
import { isRecord } from '@agentport/core/record';
import { repo, schema } from '@agentport/db';
import {
  knowledgeBaseSettingsSchema,
  knowledgeImageChunkMetadataSchema,
  type KnowledgeSourceProbeResult,
} from '@agentport/shared';
import { eq, inArray, sql } from 'drizzle-orm';

import { type ConnectorNetwork, netOpts, SourceAuthError, type SourceItem } from './connector-kit.js';
import * as ing from './ingestion.js';

const kr = repo.knowledge;
type SourceRow = typeof schema.knowledgeSources.$inferSelect;
class SourceSnapshotStale extends Error {}
class ProfileMismatch extends Error {}

async function loadSourceCtx(deps: ing.KnowledgeDeps, sourceId: string, emptyRangeMsg: string, requireProbe = false) {
  const read = await kr.getSourceReadSnapshot(deps.db, sourceId);
  if (!read) throw new Error(core.KNOWLEDGE_SOURCE_NOT_FOUND_MESSAGE);
  const { source, snapshot } = read;
  const connector = deps.connectors[source.type];
  if (!connector || (requireProbe && !connector.probe)) throw new Error(`不支持的来源类型 ${source.type}`);
  const ranges = snapshot.ranges.filter((r) => r.enabled);
  if (!ranges.length) throw new Error(emptyRangeMsg);
  const secrets = snapshot.secretsEncrypted ? await deps.decrypt(snapshot.secretsEncrypted) : {};
  const net = netOpts(deps);
  const network: ConnectorNetwork | undefined = Object.keys(net).length ? net : undefined;
  return { source, snapshot, connector, ranges, secrets, network };
}

async function reembedMissing(deps: ing.KnowledgeDeps, doc: ing.DocRow, signal: AbortSignal) {
  const vid = doc.currentVersionId;
  if (!vid) throw new Error('文档没有当前版本');
  const [base, ver] = await Promise.all([kr.getBase(deps.db, doc.baseId), kr.getVersion(deps.db, vid)]);
  if (!base) throw new Error('知识库不存在');
  if (!ver) throw new Error('文档当前版本不存在');
  if (ver.embeddingProfileId !== base.embeddingProfileId)
    throw new ProfileMismatch('当前版本使用的 embedding profile 与知识库不一致，请完整重建该文档');
  const client = await ing.embeddingClient(deps, base.embeddingProfileId);
  const chunks = await ing.listAllPages((c) => kr.listChunks(deps.db, vid, { limit: 200, cursor: c }));
  const imgOn = knowledgeBaseSettingsSchema.parse(base.settings).imageProcessing.enabled;
  const imgMeta = (c: (typeof chunks)[number]) => knowledgeImageChunkMetadataSchema.safeParse(c.metadata).data ?? null;
  const cands = chunks.filter((c) => c.embedding === null && c.indexRole !== 'parent' && (imgOn || !imgMeta(c)));
  const textLike = cands.filter((c) => imgMeta(c)?.imageRole !== 'vector');
  if (textLike.length) {
    const vecs = await ing.embedAll(
      client,
      textLike.map((c) => c.content),
      signal,
    );
    ing.checkAborted(signal);
    await kr.patchChunkEmbeddings(
      deps.db,
      textLike.map((c, i) => ({ id: c.id, embedding: vecs[i] ?? null })),
    );
  }
  const vecChunks = cands.flatMap((c) => {
    const m = imgMeta(c);
    return m?.imageRole === 'vector' ? [{ chunk: c, image: m.image }] : [];
  });
  if (!vecChunks.length) return;
  if (!client.imageVectors) throw new Error('当前 embedding profile 不支持图片向量，无法补齐 vector 分块');
  const whitelist = new Map((ver.images ?? []).map((i) => [i.name, i.mimeType]));
  const imgUpdates = await ing.runBounded(
    vecChunks,
    signal,
    async ({ chunk, image }, ts) => {
      ing.checkAborted(ts);
      const mimeType = whitelist.get(image.name);
      if (!mimeType) throw new Error(`图片 ${image.name} 不在版本清单中`);
      const path = core.knowledgeVersionImagePath(deps.knowledgeDir, doc.id, vid, image.name);
      const data = await Bun.file(path)
        .arrayBuffer()
        .then((b) => Buffer.from(b))
        .catch(() => null);
      if (!data) throw new Error(`图片 ${image.name} 的文件缺失`);
      const embedding = await client.embedImage({ mimeType, dataBase64: data.toString('base64') }, ts);
      return { id: chunk.id, embedding };
    },
    4,
  );
  ing.checkAborted(signal);
  await kr.patchChunkEmbeddings(deps.db, imgUpdates);
}

async function rebuildFaq(deps: ing.KnowledgeDeps, doc: ing.DocRow, jobId: string, signal: AbortSignal) {
  const cur = doc.currentVersionId ? await kr.getVersion(deps.db, doc.currentVersionId) : null;
  if (!cur?.faq) throw new Error('FAQ 文档没有可重建的已发布问答数据');
  const base = await kr.getBase(deps.db, doc.baseId);
  if (!base) throw new Error('知识库不存在，文档可能已删除');
  const ver = await kr.createVersion(deps.db, {
    documentId: doc.id,
    blobSha256: cur.blobSha256,
    markdownSha256: cur.markdownSha256,
    originalFilename: cur.originalFilename,
    mimeType: cur.mimeType,
    sizeBytes: cur.sizeBytes,
    sourceRevision: null,
    origin: 'faq',
    parentVersionId: cur.id,
    faq: cur.faq,
    parseStatus: 'parsed',
    pageMap: cur.pageMap,
    images: cur.images,
    embeddingProfileId: base.embeddingProfileId,
  });
  const chunks = await ing.buildFaqChunks(deps, doc, jobId, ver.id, signal);
  await kr.insertChunks(deps.db, {
    baseId: doc.baseId,
    documentId: doc.id,
    versionId: ver.id,
    folderId: doc.folderId,
    chunks,
  });
  await ing.ensureRunning(deps, jobId, signal);
  const imgJson = JSON.stringify(knowledgeBaseSettingsSchema.parse(base.settings).imageProcessing);
  const guard = {
    jobId,
    baseId: doc.baseId,
    embeddingProfileId: base.embeddingProfileId,
    imageProcessingJson: imgJson,
    expectedCurrentVersionId: cur.id,
    isAborted: () => signal.aborted,
  };
  const pub = await kr.setCurrentVersion(deps.db, doc.id, ver.id, guard, {
    expectedCurrentVersionId: cur.id,
    forbidUnpublishedDraft: true,
  });
  if (!pub) {
    await ing.ensureRunning(deps, jobId, signal);
    throw new Error('知识库配置已变化或已停用，未发布本次结果');
  }
}

async function runReindex(deps: ing.KnowledgeDeps, job: ing.JobRow, signal: AbortSignal): Promise<void> {
  const p = ing.requirePayload(job);
  if (p.type !== 'reindex') throw new Error('job 类型不是 reindex');
  const docs = p.documentIds?.length
    ? (await Promise.all(p.documentIds.map((id) => kr.getDocument(deps.db, id)))).filter(
        (r): r is ing.DocRow => r !== null,
      )
    : await ing.listAllPages((c) => kr.listDocuments(deps.db, { baseId: p.baseId, limit: 200, cursor: c }));

  let failed = 0;
  for (const [i, doc] of docs.entries()) {
    ing.checkAborted(signal);
    const skip = (msg: string) => deps.logger.warn({ documentId: doc.id }, msg);
    try {
      if (p.chunksOnly) {
        if (!doc.currentVersionId) skip('chunksOnly skipped: document has no current version');
        else await reembedMissing(deps, doc, signal);
        continue;
      }
      if (doc.status === 'disabled' || doc.disabledReason !== null) {
        skip('reindex skipped disabled document');
        continue;
      }
      if (await kr.hasUnpublishedDraft(deps.db, doc)) {
        skip('reindex skipped: unpublished draft requires explicit publish');
        continue;
      }
      if (doc.sourceType === 'manual' && doc.contentKind === 'document' && doc.currentVersionId === null) {
        skip('reindex skipped: manual document requires explicit ingest');
        continue;
      }
      if (!p.confirmOverwriteManualChunks && (await ing.hasManualEdits(deps, doc))) {
        skip('reindex skipped: manual edits require confirmOverwriteManualChunks');
        continue;
      }
      if (doc.contentKind === 'faq') {
        await rebuildFaq(deps, doc, job.id, signal);
        continue;
      }
      if (!doc.contentHash) throw new Error('文档没有已上传的原件');
      if (!doc.currentVersionId) await kr.updateDocument(deps.db, doc.id, { status: 'processing' });
      const data = Buffer.from(
        await Bun.file(core.knowledgeBlobPath(deps.knowledgeDir, doc.contentHash)).arrayBuffer(),
      );
      const snap = doc.sourceConnectionId
        ? (await kr.getSourceReadSnapshot(deps.db, doc.sourceConnectionId))?.snapshot
        : undefined;
      if (doc.sourceConnectionId && !snap) throw new Error('来源不存在，未发布本次结果');
      await ing.setStep(deps, job.id, `reindex:${i + 1}/${docs.length}`, Math.round((i / docs.length) * 100));
      const wikiVer =
        doc.contentKind === 'wiki' && doc.currentVersionId ? await kr.getVersion(deps.db, doc.currentVersionId) : null;
      const versionMetadata = {
        ...(typeof doc.metadata.contentCompleteness === 'string'
          ? { contentCompleteness: doc.metadata.contentCompleteness }
          : {}),
        ...(wikiVer
          ? {
              wikiPageId: wikiVer.metadata.wikiPageId,
              wikiVersionId: wikiVer.metadata.wikiVersionId,
            }
          : {}),
      };
      await ing.ingestContent(deps, doc, {
        filename: ing.filenameOf(doc),
        mimeType: doc.mimeType,
        data,
        sourceRevision: null,
        origin: ing.originOf(doc),
        versionMetadata,
        expectedCurrentVersionId: doc.currentVersionId,
        forbidUnpublishedDraft: true,
        ...(snap ? { sourceSnapshot: snap } : {}),
        signal,
        jobId: job.id,
      });
    } catch (err) {
      if (!doc.currentVersionId) await ing.settleDocumentStatus(deps, doc, 'failed');
      if (err instanceof ing.KnowledgeCancelled || err instanceof ProfileMismatch) throw err;
      failed += 1;
      deps.logger.warn({ err, documentId: doc.id }, 'reindex document failed');
      if (ing.isRetryableKnowledgeError(err)) throw err;
    }
  }
  if (failed > 0) throw new Error(`${failed} 个文档重建失败，旧版本保留`);
}

async function upsertSourceItem(
  deps: ing.KnowledgeDeps,
  source: SourceRow,
  snapshot: repo.knowledge.SourceReadSnapshot,
  jobId: string,
  syncRunId: string,
  item: SourceItem,
  rangeIds: ReadonlySet<string>,
  signal: AbortSignal,
): Promise<boolean> {
  const data = Buffer.isBuffer(item.content) ? item.content : Buffer.from(item.content.markdown, 'utf8');
  const contentHash = core.sha256Hex(data);
  const existing = await kr.findSourceDocument(deps.db, source.baseId, source.type, item.sourceId);
  const keepFull = item.completeness === 'summary' && existing?.metadata.contentCompleteness === 'full';
  const metadata = {
    ...existing?.metadata,
    originalFilename: item.title,
    ...(item.completeness && !keepFull ? { contentCompleteness: item.completeness } : {}),
  };
  const patch: repo.knowledge.SourceDocumentPatch = {
    title: item.title,
    sourceUrl: item.sourceUrl,
    sourcePath: item.sourcePath,
    mimeType: item.mimeType,
    sizeBytes: data.length,
    metadata,
  };
  if (!existing) await repo.governance.assertKnowledgeDocumentQuota(deps.db, source.baseId);
  const doc =
    existing ??
    (await kr.createDocument(deps.db, {
      baseId: source.baseId,
      folderId: null,
      sourceType: source.type,
      sourceId: item.sourceId,
      sourceConnectionId: source.id,
      ...patch,
    }));
  if (!existing) await repo.governance.notifyKnowledgeDocumentQuota(deps.db, source.baseId);
  const authDoc = await kr.setDocumentSourceRanges(deps.db, doc.id, [...rangeIds], snapshot, patch);
  if (!authDoc) throw new SourceSnapshotStale('来源配置已变化，本轮同步中止');
  if (existing?.contentHash === contentHash) return false;
  if (existing && keepFull) {
    deps.logger.warn(
      { sourceId: source.id, itemId: item.sourceId, documentId: existing.id },
      'feed summary skipped: existing full text kept',
    );
    await ing.settleDocumentStatus(deps, authDoc, authDoc.currentVersionId ? 'ready' : 'failed');
    return false;
  }
  const skip =
    existing && authDoc.disabledReason === 'manual'
      ? {
          code: 'manual_disabled',
          msg: '文档已人工停用，已忽略外部内容更新',
          log: 'manual_disabled: external update skipped, disabled state kept',
        }
      : existing && (await ing.hasManualEdits(deps, authDoc))
        ? {
            code: 'manual_edit_conflict',
            msg: '外部内容更新与人工编辑冲突，已保留人工版本',
            log: 'manual_edit_conflict: external update skipped, old version kept',
          }
        : null;
  if (skip && existing) {
    deps.logger.warn({ sourceId: source.id, itemId: item.sourceId, documentId: existing.id }, skip.log);
    await kr.recordSyncItem(deps.db, {
      syncRunId,
      sourceId: source.id,
      rangeId: item.rangeId ?? null,
      externalId: item.sourceId,
      documentId: existing.id,
      status: 'skipped',
      code: skip.code,
      message: skip.msg,
      retryable: false,
    });
    return false;
  }
  try {
    await ing.ingestContent(deps, authDoc, {
      filename: item.title,
      mimeType: item.mimeType,
      data,
      markdown: Buffer.isBuffer(item.content) ? undefined : item.content.markdown,
      sourceRevision: item.revision,
      origin: 'source',
      versionMetadata: item.completeness ? { contentCompleteness: item.completeness } : {},
      expectedCurrentVersionId: authDoc.currentVersionId,
      sourceSnapshot: snapshot,
      signal,
      jobId,
    });
  } catch (err) {
    await ing.settleDocumentStatus(deps, authDoc, authDoc.currentVersionId ? 'ready' : 'failed');
    throw err;
  }
  return existing === null || existing.status === 'disabled';
}

async function runSync(deps: ing.KnowledgeDeps, job: ing.JobRow, signal: AbortSignal) {
  const p = ing.requirePayload(job);
  if (p.type !== 'sync') throw new Error('job 类型不是 sync');
  const { source, snapshot, connector, ranges, secrets, network } = await loadSourceCtx(
    deps,
    p.sourceId,
    '来源没有启用的范围',
  );
  if (source.status !== 'active') throw new ing.KnowledgeCancelled();

  const stats = { listed: 0, created: 0, updated: 0, disabled: 0, failed: 0 };
  const seen = new Set<string>();
  const rangeMap = new Map<string, Set<string>>();
  let [complete, hadIssues, lastCp] = [false, false, Date.now()];
  let cursorAfter: Record<string, unknown> = source.cursor;
  const checkpoint = async (cursor: Record<string, unknown>, st: { complete: boolean }) => {
    cursorAfter = cursor;
    complete = st.complete && stats.failed === 0 && !hadIssues;
    await deps.db
      .update(schema.knowledgeSyncRuns)
      .set({ cursorAfter: cursor })
      .where(eq(schema.knowledgeSyncRuns.id, p.syncRunId));
    lastCp = Date.now();
  };
  const recItem = (
    item: SourceItem,
    extra: { status: 'failed' | 'skipped'; code: string; message: string; retryable: boolean },
  ) =>
    kr.recordSyncItem(deps.db, {
      syncRunId: p.syncRunId,
      sourceId: source.id,
      rangeId: item.rangeId ?? null,
      externalId: item.sourceId,
      documentId: null,
      ...extra,
    });
  const disableDoc = async (docId: string) => {
    await kr.updateDocument(deps.db, docId, { status: 'disabled', disabledReason: 'source' });
    await kr.markWikiStaleByDocument(deps.db, docId);
    stats.disabled += 1;
  };

  try {
    const syncIn = {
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
    };
    for await (const item of connector.sync(syncIn)) {
      ing.checkAborted(signal);
      stats.listed += 1;
      try {
        if (item.failure) {
          hadIssues = true;
          if (item.failure.retryable) stats.failed += 1;
          deps.logger.warn({ sourceId: source.id, itemId: item.sourceId, code: item.failure.code }, 'sync item failed');
          await recItem(item, {
            status: item.failure.retryable ? 'failed' : 'skipped',
            ...item.failure,
          });
          continue;
        }
        if (item.deleted === true) {
          const ex = await kr.findSourceDocument(deps.db, source.baseId, source.type, item.sourceId);
          if (ex && ex.status !== 'disabled') await disableDoc(ex.id);
          continue;
        }
        seen.add(item.sourceId);
        const rids = rangeMap.get(item.sourceId) ?? new Set<string>();
        const rid = item.rangeId ?? (ranges.length === 1 ? ranges[0]?.id : undefined);
        if (rid) rids.add(rid);
        rangeMap.set(item.sourceId, rids);
        if (await upsertSourceItem(deps, source, snapshot, job.id, p.syncRunId, item, rids, signal)) stats.created += 1;
        else stats.updated += 1;
      } catch (err) {
        if (
          err instanceof ing.KnowledgeCancelled ||
          err instanceof SourceAuthError ||
          err instanceof SourceSnapshotStale
        )
          throw err;
        stats.failed += 1;
        hadIssues = true;
        deps.logger.warn({ err, sourceId: source.id, itemId: item.sourceId }, 'sync item failed');
        const retryable = ing.isRetryableKnowledgeError(err);
        await recItem(item, {
          status: 'failed',
          code: 'ingest_failed',
          message: ing.describeKnowledgeError(err),
          retryable,
        });
        if (retryable) throw err;
      }
      if (stats.listed % 50 === 0 || Date.now() - lastCp > 30_000) await checkpoint(cursorAfter, { complete: false });
    }
  } catch (err) {
    if (err instanceof ing.KnowledgeCancelled) throw err;
    const authErr = err instanceof SourceAuthError;
    if (authErr || (err instanceof core.KnowledgeModelError && err.kind === 'auth')) {
      try {
        await kr.updateSource(deps.db, source.id, { status: 'auth_error' });
      } finally {
        if (authErr) await kr.disableDocumentsBySource(deps.db, source.id);
      }
    }
    throw err;
  }

  if (stats.failed > 0) throw new Error(`${stats.failed} 个条目同步失败，游标未推进`);
  if (snapshot.config.syncDeletions === true && complete) {
    const docs = await ing.listAllPages((c) =>
      kr.listDocuments(deps.db, {
        baseId: source.baseId,
        sourceConnectionId: source.id,
        status: 'ready',
        limit: 200,
        cursor: c,
      }),
    );
    for (const d of docs) {
      ing.checkAborted(signal);
      if (d.sourceId === null || !seen.has(d.sourceId)) await disableDoc(d.id);
    }
  }
  return { cursorAfter, stats };
}

async function runSourceProbe(
  deps: ing.KnowledgeDeps,
  job: ing.JobRow,
  signal: AbortSignal,
): Promise<KnowledgeSourceProbeResult> {
  const p = ing.requirePayload(job);
  if (p.type !== 'source_probe') throw new Error('job 类型不是 source_probe');
  const { snapshot, connector, ranges, secrets, network } = await loadSourceCtx(
    deps,
    p.sourceId,
    '来源没有启用的范围，无法探测',
    true,
  );
  const checks: KnowledgeSourceProbeResult['checks'] = [];
  for (const r of ranges) {
    ing.checkAborted(signal);
    try {
      const range = { kind: r.kind, externalId: r.externalId, ref: r.ref, paths: r.paths };
      await connector.probe?.({
        config: snapshot.config,
        secrets,
        range,
        signal,
        ...(network ? { network } : {}),
      });
      checks.push({ rangeId: r.id, ok: true });
    } catch (err) {
      if (err instanceof ing.KnowledgeCancelled || signal.aborted) throw err;
      const code = err instanceof SourceAuthError ? 'auth_failed' : 'probe_failed';
      checks.push({ rangeId: r.id, ok: false, code, message: ing.describeKnowledgeError(err) });
    }
  }
  return { ok: checks.every((c) => c.ok), checks };
}

async function runCleanup(deps: ing.KnowledgeDeps, signal: AbortSignal): Promise<void> {
  const { knowledgeDocumentVersions: tVer, knowledgeDocuments: tDocs, knowledgeJobs: tJobs } = schema;
  const vers = await deps.db.select({ id: tVer.id, blob: tVer.blobSha256 }).from(tVer);
  const blobs = new Set(vers.map((r) => r.blob));
  for (const r of await deps.db.selectDistinct({ blob: tDocs.contentHash }).from(tDocs)) if (r.blob) blobs.add(r.blob);
  const liveJobs = await deps.db
    .select({ payload: tJobs.payload })
    .from(tJobs)
    .where(inArray(tJobs.status, ['queued', 'running']));
  for (const { payload } of liveJobs)
    if (isRecord(payload.input) && typeof payload.input.blobSha256 === 'string') blobs.add(payload.input.blobSha256);
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  const isBlobReferenced = async (sha: string) => {
    const [row] = await deps.db.execute<{ ok: boolean }>(sql`
      select (
        exists (select 1 from ${tVer} where ${tVer.blobSha256} = ${sha})
        or exists (select 1 from ${tDocs} where ${tDocs.contentHash} = ${sha})
        or exists (
          select 1 from ${tJobs}
          where ${tJobs.status} in ('queued', 'running')
            and ${tJobs.payload}->'input'->>'blobSha256' = ${sha}
        )
      ) as ok
    `);
    return row?.ok === true;
  };
  const isVersionReferenced = async (verId: string) => {
    const [row] = await deps.db.execute<{ ok: boolean }>(sql`
      select exists (select 1 from ${tVer} where ${tVer.id} = ${verId}) as ok
    `);
    return row?.ok === true;
  };
  const prune = async (
    root: string,
    keep: Set<string>,
    recursive: boolean,
    isReferenced: (name: string) => Promise<boolean>,
  ) => {
    for (const parent of await readdir(root).catch(() => [])) {
      ing.checkAborted(signal);
      for (const name of await readdir(join(root, parent)).catch(() => [])) {
        if (keep.has(name)) continue;
        const target = join(root, parent, name);
        const info = await stat(target).catch(() => null);
        if (!info || info.mtimeMs >= cutoff) continue;
        if (await isReferenced(name)) continue;
        const fresh = await stat(target).catch(() => null);
        if (fresh && fresh.mtimeMs < cutoff) await rm(target, { recursive, force: true });
      }
    }
  };
  await prune(core.knowledgeBlobsRoot(deps.knowledgeDir), blobs, false, isBlobReferenced);
  await prune(core.knowledgeDocsRoot(deps.knowledgeDir), new Set(vers.map((r) => r.id)), true, isVersionReferenced);
}

export async function runKnowledgeJob(
  deps: ing.KnowledgeDeps,
  job: ing.JobRow,
  signal: AbortSignal,
): Promise<ing.KnowledgeJobResult | undefined> {
  if (job.type === 'ingest') {
    await ing.runIngest(deps, job, signal);
    return undefined;
  }
  if (job.type === 'reindex') {
    await runReindex(deps, job, signal);
    return undefined;
  }
  if (job.type === 'sync') return { result: await runSync(deps, job, signal) };
  if (job.type === 'source_probe') return { probeResult: await runSourceProbe(deps, job, signal) };
  if (job.type === 'cleanup') {
    await runCleanup(deps, signal);
    return undefined;
  }
}
