import { readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { knowledgeBlobsRoot, knowledgeDocsRoot } from '@agentport/core';
import { schema } from '@agentport/db';
import { inArray } from 'drizzle-orm';
import { checkAborted } from './errors.js';
import type { KnowledgeDeps, KnowledgeJobRow } from './types.js';

const BLOB_RETENTION_MS = 24 * 60 * 60 * 1000;

async function pruneOldSubentries(
  root: string,
  keep: ReadonlySet<string>,
  cutoff: number,
  recursive: boolean,
  signal: AbortSignal,
): Promise<void> {
  for (const parent of await readdir(root).catch(() => [])) {
    checkAborted(signal);
    for (const child of await readdir(join(root, parent)).catch(() => [])) {
      if (keep.has(child)) continue;
      const target = join(root, parent, child);
      const info = await stat(target).catch(() => null);
      if (info && info.mtimeMs < cutoff) {
        await rm(target, recursive ? { recursive: true, force: true } : { force: true });
      }
    }
  }
}

export async function runCleanup(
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
  const pendingOriginals = await deps.db
    .selectDistinct({ blob: schema.knowledgeDocuments.contentHash })
    .from(schema.knowledgeDocuments);
  for (const row of pendingOriginals) {
    if (row.blob) referencedBlobs.add(row.blob);
  }
  const pendingJobBlobs = await deps.db
    .select({ payload: schema.knowledgeJobs.payload })
    .from(schema.knowledgeJobs)
    .where(inArray(schema.knowledgeJobs.status, ['queued', 'running']));
  for (const { payload } of pendingJobBlobs) {
    const input = payload.input;
    if (input && typeof input === 'object') {
      const blob = (input as Record<string, unknown>).blobSha256;
      if (typeof blob === 'string') referencedBlobs.add(blob);
    }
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
