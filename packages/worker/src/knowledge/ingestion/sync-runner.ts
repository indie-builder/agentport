import { KNOWLEDGE_SOURCE_NOT_FOUND_MESSAGE, KnowledgeModelError } from '@agentport/core';
import { repo, schema } from '@agentport/db';
import type { KnowledgeSourceProbeResult } from '@agentport/shared';
import { eq } from 'drizzle-orm';
import { sourceNetworkOptions } from '../source-http.js';
import { SourceAuthError } from '../sources.js';
import {
  checkAborted,
  describeKnowledgeError,
  isRetryableKnowledgeError,
  KnowledgeCancelled,
  SourceSnapshotStale,
} from './errors.js';
import { disableSourceDocument, disableStaleDocuments, upsertSourceItem } from './sync-item.js';
import {
  type ConnectorNetwork,
  type KnowledgeDeps,
  type KnowledgeJobRow,
  requirePayload,
  type SourceCheckpoint,
  type SourceItem,
  type SyncRunResult,
} from './types.js';

const SYNC_CHECKPOINT_ITEMS = 50;
const SYNC_CHECKPOINT_MS = 30_000;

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
  if (!connector || (options.requireProbe && !connector.probe)) {
    throw new Error(`不支持的来源类型 ${source.type}`);
  }
  const ranges = snapshot.ranges.filter((range) => range.enabled);
  if (ranges.length === 0) throw new Error(options.emptyRangesMessage);
  const secrets = snapshot.secretsEncrypted ? await deps.decrypt(snapshot.secretsEncrypted) : {};
  const networkOptions = sourceNetworkOptions(deps);
  const network: ConnectorNetwork | undefined =
    Object.keys(networkOptions).length > 0 ? networkOptions : undefined;
  return { source, snapshot, connector, ranges, secrets, network };
}

function recordSyncFailure(
  deps: KnowledgeDeps,
  sourceId: string,
  syncRunId: string,
  item: SourceItem,
  info: { status: 'failed' | 'skipped'; code: string; message: string; retryable: boolean },
) {
  return repo.knowledge.recordSyncItem(deps.db, {
    syncRunId,
    sourceId,
    rangeId: item.rangeId ?? null,
    externalId: item.sourceId,
    documentId: null,
    ...info,
  });
}

export async function runSync(
  deps: KnowledgeDeps,
  job: KnowledgeJobRow,
  signal: AbortSignal,
): Promise<SyncRunResult> {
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
  const checkpoint = async (
    cursor: Record<string, unknown>,
    status: SourceCheckpoint,
  ): Promise<void> => {
    cursorAfter = cursor;
    complete = status.complete && stats.failed === 0 && !hadItemIssues;
    await deps.db
      .update(schema.knowledgeSyncRuns)
      .set({ cursorAfter: cursor })
      .where(eq(schema.knowledgeSyncRuns.id, payload.syncRunId));
    lastCheckpoint = Date.now();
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
          hadItemIssues = true;
          if (item.failure.retryable) stats.failed += 1;
          deps.logger.warn(
            { sourceId: source.id, itemId: item.sourceId, code: item.failure.code },
            'sync item failed',
          );
          await recordSyncFailure(deps, source.id, payload.syncRunId, item, {
            status: item.failure.retryable ? 'failed' : 'skipped',
            code: item.failure.code,
            message: item.failure.message,
            retryable: item.failure.retryable,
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
        const created = await upsertSourceItem(
          deps,
          source,
          snapshot,
          job.id,
          payload.syncRunId,
          item,
          rangeIds,
          signal,
        );
        if (created) stats.created += 1;
        else stats.updated += 1;
      } catch (err) {
        if (
          err instanceof KnowledgeCancelled ||
          err instanceof SourceAuthError ||
          err instanceof SourceSnapshotStale
        ) {
          throw err;
        }
        stats.failed += 1;
        hadItemIssues = true;
        deps.logger.warn({ err, sourceId: source.id, itemId: item.sourceId }, 'sync item failed');
        await recordSyncFailure(deps, source.id, payload.syncRunId, item, {
          status: 'failed',
          code: 'ingest_failed',
          message: describeKnowledgeError(err),
          retryable: isRetryableKnowledgeError(err),
        });
        if (isRetryableKnowledgeError(err)) throw err;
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
    stats.disabled += await disableStaleDocuments(deps, source, seen, signal);
  }
  return { cursorAfter, stats };
}

export async function runSourceProbe(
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
