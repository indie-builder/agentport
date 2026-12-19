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

import {
  type ConnectorNetwork,
  KnowledgeCancelled,
  netOpts,
  SourceAuthError,
  type SourceItem,
} from './connector-kit.js';
import * as ing from './ingestion.js';
import { probeSource, syncSource } from './sources.js';
import { createJobSpanRecorder, extractProcessOverrides } from './spans.js';

const kr = repo.knowledge;
type SourceRow = typeof schema.knowledgeSources.$inferSelect;
class SourceSnapshotStale extends Error {}
class ProfileMismatch extends Error {}

async function loadSourceCtx(deps: ing.KnowledgeDeps, sourceId: string, emptyRangeMsg: string) {
  const read = await kr.getSourceReadSnapshot(deps.db, sourceId);
  if (!read) throw new Error(core.KNOWLEDGE_SOURCE_NOT_FOUND_MESSAGE);
  const { source, snapshot } = read;
  const ranges = snapshot.ranges.filter((r) => r.enabled);
  if (!ranges.length) throw new Error(emptyRangeMsg);
  const secrets = snapshot.secretsEncrypted ? await deps.decrypt(snapshot.secretsEncrypted) : {};
  const net = netOpts(deps);
  const network: ConnectorNetwork | undefined = Object.keys(net).length ? net : undefined;
  return { source, snapshot, ranges, secrets, network };
}

async function reembedMissing(deps: ing.KnowledgeDeps, doc: ing.DocRow, signal: AbortSignal) {
  const { db, knowledgeDir } = deps;
  const vid = doc.currentVersionId;
  if (!vid) throw new Error('文档没有当前版本');
  const [base, ver] = await Promise.all([kr.getBase(db, doc.baseId), kr.getVersion(db, vid)]);
  if (!base) throw new Error('知识库不存在');
  if (!ver) throw new Error('文档当前版本不存在');
  if (ver.embeddingProfileId !== base.embeddingProfileId)
    throw new ProfileMismatch('当前版本使用的 embedding profile 与知识库不一致，请完整重建该文档');
  const client = await ing.embeddingClient(deps, base.embeddingProfileId);
  const chunks = await ing.listAllPages((c) => kr.listChunks(db, vid, { limit: 200, cursor: c }));
  const imgOn = knowledgeBaseSettingsSchema.parse(base.settings).imageProcessing.enabled;
  const imgMeta = (c: (typeof chunks)[number]) => knowledgeImageChunkMetadataSchema.safeParse(c.metadata).data ?? null;
  const cands = chunks.filter((c) => c.embedding === null && c.indexRole !== 'parent' && (imgOn || !imgMeta(c)));
  const textLike = cands.filter((c) => imgMeta(c)?.imageRole !== 'vector');
  if (textLike.length) {
    const vecs = await ing.embedAll(
      client,
      textLike.map((c) => core.composeChunkIndexText(c.content, c.generatedQuestions)),
      signal,
    );
    ing.checkAborted(signal);
    await kr.patchChunkEmbeddings(
      db,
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
      const path = core.knowledgeVersionImagePath(knowledgeDir, doc.id, vid, image.name);
      const buf = await Bun.file(path)
        .arrayBuffer()
        .catch(() => null);
      if (!buf) throw new Error(`图片 ${image.name} 的文件缺失`);
      const dataBase64 = Buffer.from(buf).toString('base64');
      return { id: chunk.id, embedding: await client.embedImage({ mimeType, dataBase64 }, ts) };
    },
    4,
  );
  ing.checkAborted(signal);
  await kr.patchChunkEmbeddings(db, imgUpdates);
}

async function rebuildFaq(deps: ing.KnowledgeDeps, doc: ing.DocRow, jobId: string, signal: AbortSignal) {
  const { db } = deps;
  const cur = doc.currentVersionId ? await kr.getVersion(db, doc.currentVersionId) : null;
  if (!cur?.faq) throw new Error('FAQ 文档没有可重建的已发布问答数据');
  const base = await kr.getBase(db, doc.baseId);
  if (!base) throw new Error('知识库不存在，文档可能已删除');
  const { blobSha256, markdownSha256, originalFilename, mimeType, sizeBytes, faq, pageMap, images } = cur;
  const ver = await kr.createVersion(db, {
    documentId: doc.id,
    blobSha256,
    markdownSha256,
    originalFilename,
    mimeType,
    sizeBytes,
    sourceRevision: null,
    origin: 'faq',
    parentVersionId: cur.id,
    faq,
    parseStatus: 'parsed',
    pageMap,
    images,
    embeddingProfileId: base.embeddingProfileId,
  });
  const chunks = await ing.buildFaqChunks(deps, doc, jobId, ver.id, signal);
  await kr.insertChunks(db, {
    baseId: doc.baseId,
    documentId: doc.id,
    versionId: ver.id,
    folderId: doc.folderId,
    chunks,
  });
  await ing.ensureRunning(deps, jobId, signal);
  const imageProcessingJson = JSON.stringify(knowledgeBaseSettingsSchema.parse(base.settings).imageProcessing);
  const pub = await kr.setCurrentVersion(
    db,
    doc.id,
    ver.id,
    {
      jobId,
      baseId: doc.baseId,
      embeddingProfileId: base.embeddingProfileId,
      imageProcessingJson,
      expectedCurrentVersionId: cur.id,
      isAborted: () => signal.aborted,
    },
    { expectedCurrentVersionId: cur.id, forbidUnpublishedDraft: true },
  );
  if (!pub) {
    await ing.ensureRunning(deps, jobId, signal);
    throw new Error('知识库配置已变化或已停用，未发布本次结果');
  }
}

const DOC_CONCURRENCY = 6;

async function runReindex(deps: ing.KnowledgeDeps, job: ing.JobRow, signal: AbortSignal): Promise<void> {
  const { db, logger, knowledgeDir } = deps;
  const p = ing.requirePayload(job);
  if (p.type !== 'reindex') throw new Error('job 类型不是 reindex');
  const docs = p.documentIds?.length
    ? (await Promise.all(p.documentIds.map((id) => kr.getDocument(db, id)))).filter((r): r is ing.DocRow => r !== null)
    : await ing.listAllPages((c) => kr.listDocuments(db, { baseId: p.baseId, limit: 200, cursor: c }));
  if (!docs.length) return;
  const sharedBase = !p.chunksOnly ? await kr.getBase(db, p.baseId) : null;
  const sharedClient =
    sharedBase && sharedBase.status === 'active'
      ? await ing.embeddingClient(deps, sharedBase.embeddingProfileId)
      : undefined;
  const snapCache = new Map<string, Promise<repo.knowledge.SourceReadSnapshot | undefined>>();
  const getSnap = (cid: string) => {
    let cur = snapCache.get(cid);
    if (!cur) {
      cur = kr.getSourceReadSnapshot(db, cid).then((r) => r?.snapshot);
      snapCache.set(cid, cur);
    }
    return cur;
  };

  const limit = core.createConcurrencyLimit(DOC_CONCURRENCY);
  const ac = new AbortController();
  const ts = AbortSignal.any([signal, ac.signal]);
  const spans = createJobSpanRecorder(db, job.id);
  let [failed, completed] = [0, 0];
  let fatal: unknown;
  let hasFatal = false;

  await Promise.all(
    docs.map((doc) =>
      limit(async () => {
        if (hasFatal) return;
        const skip = (msg: string) => logger.warn({ documentId: doc.id }, msg);
        try {
          ing.checkAborted(ts);
          if (p.chunksOnly) {
            if (!doc.currentVersionId) skip('chunksOnly skipped: document has no current version');
            else await reembedMissing(deps, doc, ts);
            return;
          }
          const skipReason =
            doc.status === 'disabled' || doc.disabledReason !== null
              ? 'reindex skipped disabled document'
              : (await kr.hasUnpublishedDraft(db, doc))
                ? 'reindex skipped: unpublished draft requires explicit publish'
                : doc.sourceType === 'manual' && doc.contentKind === 'document' && doc.currentVersionId === null
                  ? 'reindex skipped: manual document requires explicit ingest'
                  : !p.confirmOverwriteManualChunks && (await ing.hasManualEdits(deps, doc))
                    ? 'reindex skipped: manual edits require confirmOverwriteManualChunks'
                    : null;
          if (skipReason) {
            skip(skipReason);
            return;
          }
          if (doc.contentKind === 'faq') {
            await rebuildFaq(deps, doc, job.id, ts);
            return;
          }
          if (!doc.contentHash) throw new Error('文档没有已上传的原件');
          if (!doc.currentVersionId) await kr.updateDocument(db, doc.id, { status: 'processing' });
          const [data, snap, wikiVer] = await Promise.all([
            Bun.file(core.knowledgeBlobPath(knowledgeDir, doc.contentHash))
              .arrayBuffer()
              .then((ab) => Buffer.from(ab)),
            doc.sourceConnectionId ? getSnap(doc.sourceConnectionId) : Promise.resolve(undefined),
            doc.contentKind === 'wiki' && doc.currentVersionId ? kr.getVersion(db, doc.currentVersionId) : null,
          ]);
          if (doc.sourceConnectionId && !snap) throw new Error('来源不存在，未发布本次结果');
          const idx = completed;
          await ing.setStep(deps, job.id, `reindex:${idx + 1}/${docs.length}`, Math.round((idx / docs.length) * 100));
          const versionMetadata = {
            ...(typeof doc.metadata.contentCompleteness === 'string'
              ? { contentCompleteness: doc.metadata.contentCompleteness }
              : {}),
            ...(wikiVer
              ? { wikiPageId: wikiVer.metadata.wikiPageId, wikiVersionId: wikiVer.metadata.wikiVersionId }
              : {}),
          };
          const overrides = extractProcessOverrides(p.overrides, doc.metadata);
          await ing.ingestContent(deps, doc, {
            filename: ing.filenameOf(doc),
            mimeType: doc.mimeType,
            data,
            contentHash: doc.contentHash,
            sourceRevision: null,
            origin: ing.originOf(doc),
            versionMetadata,
            expectedCurrentVersionId: doc.currentVersionId,
            forbidUnpublishedDraft: true,
            ...(snap ? { sourceSnapshot: snap } : {}),
            ...(sharedBase ? { base: sharedBase } : {}),
            ...(sharedClient ? { client: sharedClient } : {}),
            ...(overrides ? { overrides } : {}),
            spans,
            signal: ts,
            jobId: job.id,
          });
          completed += 1;
        } catch (err) {
          if (!doc.currentVersionId) await ing.settleDocumentStatus(deps, doc, 'failed');
          if (err instanceof KnowledgeCancelled || err instanceof ProfileMismatch) {
            if (!hasFatal) [hasFatal, fatal] = [true, err];
            ac.abort();
            return;
          }
          failed += 1;
          logger.warn({ err, documentId: doc.id }, 'reindex document failed');
          if (ing.isRetryableKnowledgeError(err)) {
            if (!hasFatal) [hasFatal, fatal] = [true, err];
            ac.abort();
          }
        }
      }),
    ),
  );
  if (hasFatal) throw fatal;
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
  shared?: {
    base?: ing.BaseRow | undefined;
    client?: ing.EmbedClient | undefined;
    existingBySourceId?: Map<string, ing.DocRow>;
  },
): Promise<boolean> {
  const { db, logger } = deps;
  const data = Buffer.isBuffer(item.content) ? item.content : Buffer.from(item.content.markdown, 'utf8');
  const contentHash = core.sha256Hex(data);
  const existing =
    shared?.existingBySourceId?.get(item.sourceId) ??
    (await kr.findSourceDocument(db, source.baseId, source.type, item.sourceId));
  const keepFull = item.completeness === 'summary' && existing?.metadata.contentCompleteness === 'full';
  const patch: repo.knowledge.SourceDocumentPatch = {
    title: item.title,
    sourceUrl: item.sourceUrl,
    sourcePath: item.sourcePath,
    mimeType: item.mimeType,
    sizeBytes: data.length,
    metadata: {
      ...existing?.metadata,
      originalFilename: item.title,
      ...(item.completeness && !keepFull ? { contentCompleteness: item.completeness } : {}),
    },
  };
  if (!existing) await repo.governance.assertKnowledgeDocumentQuota(db, source.baseId);
  const doc =
    existing ??
    (await kr.createDocument(db, {
      baseId: source.baseId,
      folderId: null,
      sourceType: source.type,
      sourceId: item.sourceId,
      sourceConnectionId: source.id,
      ...patch,
    }));
  if (!existing) {
    shared?.existingBySourceId?.set(item.sourceId, doc);
    await repo.governance.notifyKnowledgeDocumentQuota(db, source.baseId);
  }
  const authDoc = await kr.setDocumentSourceRanges(db, doc.id, [...rangeIds], snapshot, patch);
  if (!authDoc) throw new SourceSnapshotStale('来源配置已变化，本轮同步中止');
  shared?.existingBySourceId?.set(item.sourceId, authDoc);
  if (existing?.contentHash === contentHash) return false;
  if (existing && keepFull) {
    logger.warn(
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
    logger.warn({ sourceId: source.id, itemId: item.sourceId, documentId: existing.id }, skip.log);
    await kr.recordSyncItem(db, {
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
      contentHash,
      markdown: Buffer.isBuffer(item.content) ? undefined : item.content.markdown,
      sourceRevision: item.revision,
      origin: 'source',
      versionMetadata: item.completeness ? { contentCompleteness: item.completeness } : {},
      expectedCurrentVersionId: authDoc.currentVersionId,
      sourceSnapshot: snapshot,
      ...(shared?.base ? { base: shared.base } : {}),
      ...(shared?.client ? { client: shared.client } : {}),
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
  const { db, logger } = deps;
  const p = ing.requirePayload(job);
  if (p.type !== 'sync') throw new Error('job 类型不是 sync');
  const { source, snapshot, ranges, secrets, network } = await loadSourceCtx(deps, p.sourceId, '来源没有启用的范围');
  if (source.status !== 'active') throw new KnowledgeCancelled();

  const stats = { listed: 0, created: 0, updated: 0, disabled: 0, failed: 0 };
  const seen = new Set<string>();
  const rangeMap = new Map<string, Set<string>>();
  let [complete, hadIssues, lastCp] = [false, false, Date.now()];
  let cursorAfter: Record<string, unknown> = source.cursor;
  const checkpoint = async (cursor: Record<string, unknown>, st: { complete: boolean }) => {
    cursorAfter = cursor;
    complete = st.complete && stats.failed === 0 && !hadIssues;
    await db
      .update(schema.knowledgeSyncRuns)
      .set({ cursorAfter: cursor })
      .where(eq(schema.knowledgeSyncRuns.id, p.syncRunId));
    lastCp = Date.now();
  };
  const recItem = (
    item: SourceItem,
    extra: { status: 'failed' | 'skipped'; code: string; message: string; retryable: boolean },
  ) =>
    kr.recordSyncItem(db, {
      syncRunId: p.syncRunId,
      sourceId: source.id,
      rangeId: item.rangeId ?? null,
      externalId: item.sourceId,
      documentId: null,
      ...extra,
    });
  const disableDoc = async (docId: string) => {
    await kr.updateDocument(db, docId, { status: 'disabled', disabledReason: 'source' });
    await kr.markWikiStaleByDocument(db, docId);
    stats.disabled += 1;
  };

  try {
    const [sharedBase, existingDocs] = await Promise.all([
      kr.getBase(db, source.baseId),
      ing.listAllPages((c) =>
        kr.listDocuments(db, { baseId: source.baseId, sourceConnectionId: source.id, limit: 200, cursor: c }),
      ),
    ]);
    const sharedClient =
      sharedBase && sharedBase.status === 'active'
        ? await ing.embeddingClient(deps, sharedBase.embeddingProfileId)
        : undefined;
    const existingBySourceId = new Map<string, ing.DocRow>();
    for (const d of existingDocs) if (d.sourceId !== null) existingBySourceId.set(d.sourceId, d);
    const shared = { base: sharedBase ?? undefined, client: sharedClient, existingBySourceId };

    const ac = new AbortController();
    const ts = AbortSignal.any([signal, ac.signal]);
    const limit = core.createConcurrencyLimit(DOC_CONCURRENCY);
    const pending: Array<Promise<void>> = [];
    const bySourceId = new Map<string, Promise<void>>();
    let fatal: unknown;
    let hasFatal = false;
    const recordFatal = (err: unknown) => {
      if (!hasFatal) [hasFatal, fatal] = [true, err];
      ac.abort();
    };

    const syncIn = {
      connectionId: source.id,
      config: snapshot.config,
      secrets,
      ranges: ranges.map(({ id, kind, externalId, ref, paths }) => ({ id, kind, externalId, ref, paths })),
      cursor: source.cursor,
      signal: ts,
      ...(network ? { network } : {}),
      onCheckpoint: checkpoint,
    };
    for await (const item of syncSource(source.type, syncIn)) {
      if (hasFatal) break;
      ing.checkAborted(ts);
      stats.listed += 1;
      if (item.failure) {
        hadIssues = true;
        if (item.failure.retryable) stats.failed += 1;
        logger.warn({ sourceId: source.id, itemId: item.sourceId, code: item.failure.code }, 'sync item failed');
        await recItem(item, { status: item.failure.retryable ? 'failed' : 'skipped', ...item.failure });
        continue;
      }
      if (item.deleted === true) {
        const ex =
          existingBySourceId.get(item.sourceId) ??
          (await kr.findSourceDocument(db, source.baseId, source.type, item.sourceId));
        if (ex && ex.status !== 'disabled') await disableDoc(ex.id);
        continue;
      }
      seen.add(item.sourceId);
      const rids = rangeMap.get(item.sourceId) ?? new Set<string>();
      const rid = item.rangeId ?? (ranges.length === 1 ? ranges[0]?.id : undefined);
      if (rid) rids.add(rid);
      rangeMap.set(item.sourceId, rids);
      const ridsCopy = new Set(rids);
      const prevForItem = bySourceId.get(item.sourceId);
      const taskP = limit(async () => {
        if (prevForItem) await prevForItem.catch(() => undefined);
        if (hasFatal) return;
        ing.checkAborted(ts);
        try {
          if (await upsertSourceItem(deps, source, snapshot, job.id, p.syncRunId, item, ridsCopy, ts, shared))
            stats.created += 1;
          else stats.updated += 1;
        } catch (err) {
          if (err instanceof KnowledgeCancelled || err instanceof SourceAuthError || err instanceof SourceSnapshotStale)
            return recordFatal(err);
          stats.failed += 1;
          hadIssues = true;
          logger.warn({ err, sourceId: source.id, itemId: item.sourceId }, 'sync item failed');
          const retryable = ing.isRetryableKnowledgeError(err);
          await recItem(item, {
            status: 'failed',
            code: 'ingest_failed',
            message: ing.describeKnowledgeError(err),
            retryable,
          });
          if (retryable) recordFatal(err);
        }
      });
      bySourceId.set(item.sourceId, taskP);
      pending.push(taskP);
      if (pending.length >= DOC_CONCURRENCY * 4) {
        await Promise.all(pending.splice(0, pending.length));
        if (hasFatal) break;
      }
      if (stats.listed % 50 === 0 || Date.now() - lastCp > 30_000) await checkpoint(cursorAfter, { complete: false });
    }
    await Promise.all(pending);
    if (hasFatal) throw fatal;
  } catch (err) {
    if (err instanceof KnowledgeCancelled) throw err;
    const authErr = err instanceof SourceAuthError;
    if (authErr || (err instanceof core.KnowledgeModelError && err.kind === 'auth')) {
      try {
        await kr.updateSource(db, source.id, { status: 'auth_error' });
      } finally {
        if (authErr) await kr.disableDocumentsBySource(db, source.id);
      }
    }
    throw err;
  }

  if (stats.failed > 0) throw new Error(`${stats.failed} 个条目同步失败，游标未推进`);
  if (snapshot.config.syncDeletions === true && complete) {
    const docs = await ing.listAllPages((c) =>
      kr.listDocuments(db, {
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
  const { source, snapshot, ranges, secrets, network } = await loadSourceCtx(
    deps,
    p.sourceId,
    '来源没有启用的范围，无法探测',
  );
  const checks: KnowledgeSourceProbeResult['checks'] = [];
  for (const r of ranges) {
    ing.checkAborted(signal);
    try {
      const range = { kind: r.kind, externalId: r.externalId, ref: r.ref, paths: r.paths };
      await probeSource(source.type, {
        config: snapshot.config,
        secrets,
        range,
        signal,
        ...(network ? { network } : {}),
      });
      checks.push({ rangeId: r.id, ok: true });
    } catch (err) {
      if (err instanceof KnowledgeCancelled || signal.aborted) throw err;
      const code = err instanceof SourceAuthError ? 'auth_failed' : 'probe_failed';
      checks.push({ rangeId: r.id, ok: false, code, message: ing.describeKnowledgeError(err) });
    }
  }
  return { ok: checks.every((c) => c.ok), checks };
}

async function runCleanup({ db, knowledgeDir }: ing.KnowledgeDeps, signal: AbortSignal): Promise<void> {
  const { knowledgeDocumentVersions: tVer, knowledgeDocuments: tDocs, knowledgeJobs: tJobs } = schema;
  const vers = await db.select({ id: tVer.id, blob: tVer.blobSha256 }).from(tVer);
  const blobs = new Set(vers.map((r) => r.blob));
  for (const r of await db.selectDistinct({ blob: tDocs.contentHash }).from(tDocs)) if (r.blob) blobs.add(r.blob);
  const activeJobs = await db
    .select({ payload: tJobs.payload })
    .from(tJobs)
    .where(inArray(tJobs.status, ['queued', 'running']));
  for (const { payload } of activeJobs)
    if (isRecord(payload.input) && typeof payload.input.blobSha256 === 'string') blobs.add(payload.input.blobSha256);
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  const findRefBlobs = async (names: string[]): Promise<Set<string>> => {
    const [vRows, dRows, jRows] = await Promise.all([
      db.select({ sha: tVer.blobSha256 }).from(tVer).where(inArray(tVer.blobSha256, names)),
      db.select({ sha: tDocs.contentHash }).from(tDocs).where(inArray(tDocs.contentHash, names)),
      db
        .select({ sha: sql<string>`${tJobs.payload}->'input'->>'blobSha256'` })
        .from(tJobs)
        .where(
          sql`${tJobs.status} in ('queued', 'running') and (${tJobs.payload}->'input'->>'blobSha256') in (${sql.join(
            names.map((n) => sql`${n}`),
            sql`, `,
          )})`,
        ),
    ]);
    const refs = new Set<string>();
    for (const r of vRows) refs.add(r.sha);
    for (const r of dRows) if (r.sha) refs.add(r.sha);
    for (const r of jRows) if (r.sha) refs.add(r.sha);
    return refs;
  };
  const findRefVers = async (names: string[]): Promise<Set<string>> =>
    new Set((await db.select({ id: tVer.id }).from(tVer).where(inArray(tVer.id, names))).map((r) => r.id));
  const prune = async (
    root: string,
    keep: Set<string>,
    recursive: boolean,
    findRefs: (names: string[]) => Promise<Set<string>>,
  ) => {
    const candidates: Array<{ name: string; target: string }> = [];
    for (const parent of await readdir(root).catch(() => [])) {
      ing.checkAborted(signal);
      for (const name of await readdir(join(root, parent)).catch(() => [])) {
        if (keep.has(name)) continue;
        const target = join(root, parent, name);
        const info = await stat(target).catch(() => null);
        if (info && info.mtimeMs < cutoff) candidates.push({ name, target });
      }
    }
    const rmLim = core.createConcurrencyLimit(16);
    for (let i = 0; i < candidates.length; i += 200) {
      ing.checkAborted(signal);
      const batch = candidates.slice(i, i + 200);
      const refs = await findRefs(batch.map((c) => c.name));
      await Promise.all(
        batch.map((c) =>
          rmLim(async () => {
            if (refs.has(c.name)) return;
            const fresh = await stat(c.target).catch(() => null);
            if (fresh && fresh.mtimeMs < cutoff) await rm(c.target, { recursive, force: true });
          }),
        ),
      );
    }
  };
  await prune(core.knowledgeBlobsRoot(knowledgeDir), blobs, false, findRefBlobs);
  await prune(core.knowledgeDocsRoot(knowledgeDir), new Set(vers.map((r) => r.id)), true, findRefVers);
}

export async function runKnowledgeJob(
  deps: ing.KnowledgeDeps,
  job: ing.JobRow,
  signal: AbortSignal,
): Promise<ing.KnowledgeJobResult | undefined> {
  if (job.type === 'ingest') await ing.runIngest(deps, job, signal);
  else if (job.type === 'reindex') await runReindex(deps, job, signal);
  else if (job.type === 'sync') return { result: await runSync(deps, job, signal) };
  else if (job.type === 'source_probe') return { probeResult: await runSourceProbe(deps, job, signal) };
  else if (job.type === 'cleanup') await runCleanup(deps, signal);
}
