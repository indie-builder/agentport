import { mkdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { type OutputManifest, type OutputStatus, outputManifestSchema } from '@agentport/shared';
import * as Bun from 'bun';
import { sha256Hex } from '../hash.js';
import { lstatOrNull, withStagingDir } from '../safe-fs.js';
import { assertDraftDir, discardDraft, draftEntries } from './draft.js';
import {
  conversationSegments,
  copySnapshot,
  DRAFTS,
  FILES,
  loadManifest,
  MANIFEST,
  mediaTypeOf,
  publishedVersions,
  RUNS,
  readOutputRegularFile,
  resolveDraftContext,
  trustedOutputPath,
  writeStagingFiles,
} from './shared.js';

async function writeSnapshotDir(
  runsDir: string,
  runId: string,
  targetDir: string,
  manifest: OutputManifest,
  populateFiles: (filesDir: string) => Promise<void>,
): Promise<void> {
  await mkdir(runsDir, { recursive: true });
  await withStagingDir(runsDir, runId, async (staging) => {
    const filesDir = join(staging, FILES);
    await mkdir(filesDir, { recursive: true });
    await populateFiles(filesDir);
    await Bun.write(join(staging, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
    await rename(staging, targetDir);
  });
}

export async function publishOutputSnapshot(input: {
  root: string;
  slug: string;
  conversationId: string;
  runId: string;
  status: OutputStatus;
  userMessageId: string;
  afterMessageId: string;
}): Promise<void> {
  const { segments, conversationRoot, runId, draftDir } = await resolveDraftContext(input);
  if (!(await assertDraftDir(draftDir, runId))) return;

  const snapshotDir = await trustedOutputPath(input, [...segments, RUNS, runId], runId);
  if ((await lstatOrNull(snapshotDir)) !== null) {
    await discardDraft(conversationRoot, runId);
    return;
  }

  const basePath = await trustedOutputPath(input, [...segments, DRAFTS, `${runId}.base`], runId);
  const baseRunId = (
    await readOutputRegularFile(input, basePath, `${runId}.base`).catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'NOT_FOUND')
        return Buffer.from('');
      throw error;
    })
  )
    .toString('utf8')
    .trim();
  const base = baseRunId === '' ? null : await loadManifest(input, baseRunId);
  const files = await draftEntries(input, draftDir, { files: 0, entries: 0, bytes: 0 });
  if (files.length === 0 && (base === null || base.files.length === 0)) {
    await discardDraft(conversationRoot, runId);
    return;
  }
  const baseFiles = new Map(base?.files.map((file) => [file.path, file]) ?? []);
  const manifestFiles = files.map((file) => {
    const previous = baseFiles.get(file.path);
    const digest = sha256Hex(file.data);
    return {
      path: file.path,
      size: file.data.length,
      sha256: digest,
      mediaType: mediaTypeOf(file.path),
      changed:
        previous === undefined || previous.sha256 !== digest || previous.size !== file.data.length,
    };
  });
  const unchanged =
    base !== null &&
    base.files.length === manifestFiles.length &&
    manifestFiles.every((file) => baseFiles.get(file.path)?.sha256 === file.sha256);
  if (unchanged) {
    await discardDraft(conversationRoot, runId);
    return;
  }

  const manifest = outputManifestSchema.parse({
    version: 1,
    runId,
    createdAt: new Date().toISOString(),
    status: input.status,
    userMessageId: input.userMessageId,
    afterMessageId: input.afterMessageId,
    files: manifestFiles,
  });
  await writeSnapshotDir(join(conversationRoot, RUNS), runId, snapshotDir, manifest, (dir) =>
    writeStagingFiles(dir, files),
  );
  await discardDraft(conversationRoot, runId);
}

export async function copyConversationOutputs(input: {
  root: string;
  slug: string;
  sourceConversationId: string;
  targetConversationId: string;
  messageIds: Record<string, string>;
}): Promise<void> {
  const sourceIdentity = {
    root: input.root,
    slug: input.slug,
    conversationId: input.sourceConversationId,
  };
  const targetIdentity = {
    root: input.root,
    slug: input.slug,
    conversationId: input.targetConversationId,
  };
  const sourceRoot = await trustedOutputPath(
    sourceIdentity,
    conversationSegments(sourceIdentity),
    'sourceConversationId',
  );
  const targetRoot = await trustedOutputPath(
    targetIdentity,
    conversationSegments(targetIdentity),
    'targetConversationId',
  );
  if (sourceRoot === targetRoot) return;

  for (const { runId, manifest } of await publishedVersions(sourceIdentity)) {
    const userMessageId = input.messageIds[manifest.userMessageId];
    const afterMessageId = input.messageIds[manifest.afterMessageId];
    if (userMessageId === undefined || afterMessageId === undefined) continue;

    const targetRun = await trustedOutputPath(
      targetIdentity,
      [...conversationSegments(targetIdentity), RUNS, runId],
      runId,
    );
    if ((await lstatOrNull(targetRun)) !== null) continue;

    const remapped = outputManifestSchema.parse({ ...manifest, userMessageId, afterMessageId });
    await writeSnapshotDir(join(targetRoot, RUNS), runId, targetRun, remapped, (dir) =>
      copySnapshot(sourceIdentity, manifest, dir),
    );
  }
}
