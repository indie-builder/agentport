import { mkdir, opendir, rename, rm } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { hasErrorCode } from '@agentport/shared';
import * as Bun from 'bun';
import { fail } from '../errors.js';
import { lstatOrNull, removeQuietly, withStagingDir } from '../safe-fs.js';
import { readOutputFile } from './read.js';
import {
  type ConversationIdentity,
  compareText,
  conversationSegments,
  copySnapshot,
  DRAFTS,
  loadManifest,
  publishedVersions,
  readOutputRegularFile,
  resolveDraftContext,
  runIdOf,
  safePath,
  trustedOutputPath,
  writeStagingFiles,
} from './shared.js';

const CAPTURE_MAX_FILES = 2_000;
const CAPTURE_MAX_ENTRIES = 20_000;
const CAPTURE_MAX_FILE_BYTES = 32 * 1024 * 1024;
const CAPTURE_MAX_TOTAL_BYTES = 256 * 1024 * 1024;
const CAPTURE_MAX_DEPTH = 16;

interface OutputDraftIdentity extends ConversationIdentity {
  runId: string;
}

export async function draftEntries(
  identity: ConversationIdentity,
  dir: string,
  budget: { files: number; entries: number; bytes: number },
  prefix = '',
  depth = 0,
): Promise<Array<{ path: string; data: Buffer }>> {
  if (depth > CAPTURE_MAX_DEPTH) fail('INVALID_INPUT', '产出目录层级过深', { path: `/${prefix}` });
  await trustedOutputPath(identity, relative(resolve(identity.root), dir).split(sep), 'draft');
  const reader = await opendir(dir);
  const files: Array<{ path: string; data: Buffer }> = [];
  try {
    for await (const entry of reader) {
      budget.entries += 1;
      if (budget.entries > CAPTURE_MAX_ENTRIES) {
        fail('INVALID_INPUT', '产出目录项超过上限', { path: `/${prefix}` });
      }
      const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        files.push(...(await draftEntries(identity, full, budget, path, depth + 1)));
        continue;
      }
      const safe = safePath(path);
      budget.files += 1;
      if (budget.files > CAPTURE_MAX_FILES) {
        fail('INVALID_INPUT', '产出文件数超过上限', { path: `/${safe}` });
      }
      const data = await readOutputRegularFile(
        identity,
        full,
        safe,
        Math.min(CAPTURE_MAX_FILE_BYTES, CAPTURE_MAX_TOTAL_BYTES - budget.bytes),
      );
      budget.bytes += data.length;
      if (budget.bytes > CAPTURE_MAX_TOTAL_BYTES) {
        fail('INVALID_INPUT', '产出总字节超过上限', { path: `/${safe}` });
      }
      files.push({ path: safe, data });
    }
  } finally {
    await reader.close().catch((error: unknown) => {
      if (!hasErrorCode(error, 'ERR_DIR_CLOSED')) throw error;
    });
  }
  return files.sort((a, b) => compareText(a.path, b.path));
}

export async function assertDraftDir(dir: string, runId: string): Promise<boolean> {
  const info = await lstatOrNull(dir);
  if (info === null) return false;
  if (info.isSymbolicLink() || !info.isDirectory()) {
    fail('INVALID_INPUT', '产出草稿目录非法', { path: `/${runId}` });
  }
  return true;
}

export async function discardDraft(conversationRoot: string, runId: string): Promise<void> {
  await removeQuietly(join(conversationRoot, DRAFTS, runId));
  await removeQuietly(join(conversationRoot, DRAFTS, `${runId}.base`));
}

const blockedDraftPath = (input: OutputDraftIdentity) =>
  trustedOutputPath(
    input,
    [...conversationSegments(input), DRAFTS, `${runIdOf(input.runId)}.blocked`],
    'runId',
  );

export async function setOutputDraftBlocked(
  input: OutputDraftIdentity,
  problem: string | null,
): Promise<void> {
  const path = await blockedDraftPath(input);
  if (problem === null) {
    await rm(path, { force: true });
    return;
  }
  await mkdir(dirname(path), { recursive: true });
  if ((await lstatOrNull(path)) !== null) await readOutputRegularFile(input, path, 'blocked');
  await Bun.write(path, problem);
}

export async function outputDraftBlockedReason(input: OutputDraftIdentity): Promise<string | null> {
  const path = await blockedDraftPath(input);
  return readOutputRegularFile(input, path, 'blocked')
    .then((data) => data.toString('utf8'))
    .catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'NOT_FOUND') return null;
      throw error;
    });
}

export async function prepareOutputDraft(input: {
  root: string;
  slug: string;
  conversationId: string;
  runId: string;
  sourceRunId?: string;
  sourcePath?: string;
}): Promise<string> {
  if (input.sourcePath !== undefined && input.sourceRunId === undefined) {
    fail('INVALID_INPUT', '选择产出文件必须提供 sourceRunId', { path: '/sourceRunId' });
  }
  const sourcePath = input.sourcePath === undefined ? undefined : safePath(input.sourcePath);
  if (input.sourceRunId !== undefined) runIdOf(input.sourceRunId);
  const { segments, conversationRoot, runId, draftDir } = await resolveDraftContext(input);
  if (await assertDraftDir(draftDir, runId)) return draftDir;

  const latest = (await publishedVersions(input))[0]?.manifest ?? null;
  const source =
    input.sourceRunId === undefined
      ? latest
      : await loadManifest(input, runIdOf(input.sourceRunId));
  const baseline = latest ?? source;
  const initial = input.sourceRunId !== undefined && sourcePath === undefined ? source : baseline;
  if (input.sourceRunId !== undefined && source === null) {
    fail('NOT_FOUND', '所选产出快照不存在', { path: `/${input.sourceRunId}` });
  }

  const baseFile = join(conversationRoot, DRAFTS, `${runId}.base`);
  await withStagingDir(join(conversationRoot, DRAFTS), runId, async (staging) => {
    try {
      if (initial !== null) await copySnapshot(input, initial, staging);
      if (sourcePath !== undefined && source !== null) {
        const selected = await readOutputFile({ ...input, runId: source.runId, path: sourcePath });
        await writeStagingFiles(staging, [{ path: sourcePath, data: selected.data }]);
      }
      const checkedBase = await trustedOutputPath(
        input,
        [...segments, DRAFTS, `${runId}.base`],
        runId,
      );
      await Bun.write(checkedBase, baseline?.runId ?? '');
      await rename(staging, draftDir);
    } catch (error) {
      await removeQuietly(baseFile);
      throw error;
    }
  });
  return draftDir;
}

export async function captureOutputDraft(input: {
  root: string;
  slug: string;
  conversationId: string;
  runId: string;
  sourceDir: string;
}): Promise<void> {
  const { conversationRoot, runId, draftDir } = await resolveDraftContext(input);
  const sourceDir = await trustedOutputPath(
    input,
    relative(resolve(input.root), resolve(input.sourceDir)).split(sep),
    'sourceDir',
  );
  const sourceInfo = await lstatOrNull(sourceDir);
  if (sourceInfo === null) fail('NOT_FOUND', '产出挂载目录不存在', { path: '/sourceDir' });
  if (sourceInfo.isSymbolicLink() || !sourceInfo.isDirectory()) {
    fail('INVALID_INPUT', '产出挂载目录非法', { path: '/sourceDir' });
  }

  const files = await draftEntries(input, sourceDir, { files: 0, entries: 0, bytes: 0 });
  const draftsDir = join(conversationRoot, DRAFTS);
  let previous: string | null = null;
  await withStagingDir(draftsDir, runId, async (staging) => {
    await writeStagingFiles(staging, files);
    if (await assertDraftDir(draftDir, runId)) {
      previous = join(draftsDir, `.tmp-${runId}-${crypto.randomUUID()}`);
      await rename(draftDir, previous);
    }
    try {
      await rename(staging, draftDir);
    } catch (error) {
      if (previous !== null) await rename(previous, draftDir);
      throw error;
    }
  });
  if (previous !== null) await removeQuietly(previous);
}

export async function removeConversationOutputs(input: ConversationIdentity): Promise<void> {
  await removeQuietly(
    await trustedOutputPath(input, conversationSegments(input), 'conversationId'),
  );
}
