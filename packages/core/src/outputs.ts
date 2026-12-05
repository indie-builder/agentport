import { mkdir, opendir, readdir, rm } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import {
  hasErrorCode,
  type OutputFile,
  type OutputList,
  type OutputManifest,
  type OutputStatus,
  outputManifestSchema,
  outputOwnerIdSchema,
  outputPathSchema,
  slugSchema,
} from '@agentport/shared';
import * as Bun from 'bun';
import { z } from 'zod';
import { AGENT_DIR_SLUG_INVALID_MESSAGE, fail, INVALID_CURSOR_MESSAGE } from './errors.js';
import { sha256Hex } from './runtime.js';
import {
  assertRegularFile,
  type ConvId,
  lstatOrNull,
  mediaTypeOf,
  physicalRootOf,
  readBoundedRegularFile,
  rmQuiet,
  trustedPath,
  withStagingDir,
  writeFileTree,
} from './safe-fs.js';

type DraftId = ConvId & { runId: string };
const MAX_FILES = 2_000;
const MAX_ENTRIES = 20_000;
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_TOTAL_BYTES = 256 * 1024 * 1024;
const MAX_DEPTH = 16;

const cmp = (a: string, b: string) => (a === b ? 0 : a < b ? -1 : 1);
const ownerId = (v: string, field: string) =>
  outputOwnerIdSchema.safeParse(v).success
    ? v
    : fail('INVALID_INPUT', `${field} 不能用作产出目录名`, { path: `/${field}` });
const safePath = (v: string) => {
  const p = outputPathSchema.safeParse(v);
  if (!p.success) fail('INVALID_INPUT', '产出路径必须是不逃逸的安全相对路径', { path: '/path' });
  return p.data;
};
const convSegs = (i: { slug: string; conversationId: string }) => {
  if (!slugSchema.safeParse(i.slug).success) {
    fail('INVALID_INPUT', AGENT_DIR_SLUG_INVALID_MESSAGE, { path: '/slug' });
  }
  ownerId(i.conversationId, 'conversationId');
  return [i.slug, 'conversation-outputs', i.conversationId];
};
const outPath = (i: ConvId, segs: readonly string[], label: string, physRoot?: string) =>
  trustedPath(i.root, segs, 'output', label, physRoot);
const isNotFound = (e: unknown) => e instanceof Error && 'code' in e && e.code === 'NOT_FOUND';
const fileOf = (m: OutputManifest, f: OutputManifest['files'][number]): OutputFile => ({
  runId: m.runId,
  path: f.path,
  size: f.size,
  sha256: f.sha256,
  mediaType: f.mediaType,
  createdAt: m.createdAt,
  status: m.status,
  userMessageId: m.userMessageId,
  afterMessageId: m.afterMessageId,
});

async function readRegular(i: ConvId, full: string, path: string, maxBytes?: number) {
  await outPath(i, relative(resolve(i.root), full).split(sep), path);
  return readBoundedRegularFile(full, 'output', path, maxBytes);
}

async function loadManifest(
  i: ConvId,
  runId: string,
  physRoot?: string,
): Promise<OutputManifest | null> {
  const full = await outPath(
    i,
    [...convSegs(i), 'runs', ownerId(runId, 'runId'), 'manifest.json'],
    'manifest.json',
    physRoot,
  );
  if (!(await lstatOrNull(full))) return null;
  await assertRegularFile(full, 'output', 'manifest.json');
  const bytes = await Bun.file(full)
    .bytes()
    .catch((e: unknown) =>
      hasErrorCode(e, 'ENOENT')
        ? fail('NOT_FOUND', '产出文件不存在', { path: '/manifest.json' })
        : Promise.reject(e),
    );
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes));
  } catch {
    fail('INTERNAL_ERROR', '产出快照索引损坏，拒绝读取', { path: `/${runId}/manifest.json` });
  }
  const parsed = outputManifestSchema.safeParse(json);
  if (!parsed.success || parsed.data.runId !== runId) {
    fail('INTERNAL_ERROR', '产出快照索引损坏，拒绝读取', { path: `/${runId}/manifest.json` });
  }
  return parsed.data;
}

async function publishedVersions(i: ConvId) {
  const phys = await physicalRootOf(i.root, 'output', 'runs');
  const dir = await outPath(i, [...convSegs(i), 'runs'], 'runs', phys);
  const entries = await readdir(dir, { withFileTypes: true }).catch((e: unknown) =>
    hasErrorCode(e, 'ENOENT') ? [] : Promise.reject(e),
  );
  const versions: Array<{ runId: string; manifest: OutputManifest }> = [];
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    if (e.isSymbolicLink())
      fail('INVALID_INPUT', '产出路径不能经过符号链接', { path: `/${e.name}` });
    if (!e.isDirectory()) continue;
    const manifest = await loadManifest(i, e.name, phys);
    if (manifest) versions.push({ runId: e.name, manifest });
  }
  return versions.sort(
    (a, b) => cmp(b.manifest.createdAt, a.manifest.createdAt) || cmp(b.runId, a.runId),
  );
}

export async function outputMessageAnchors(i: ConvId): Promise<string[]> {
  const ids = new Set<string>();
  for (const { manifest } of await publishedVersions(i)) {
    ids.add(manifest.userMessageId);
    ids.add(manifest.afterMessageId);
  }
  return [...ids];
}

async function draftEntries(
  i: ConvId,
  dir: string,
  budget: { files: number; entries: number; bytes: number },
  prefix = '',
  depth = 0,
): Promise<Array<{ path: string; data: Buffer }>> {
  if (depth > MAX_DEPTH) fail('INVALID_INPUT', '产出目录层级过深', { path: `/${prefix}` });
  await outPath(i, relative(resolve(i.root), dir).split(sep), 'draft');
  const reader = await opendir(dir);
  const files: Array<{ path: string; data: Buffer }> = [];
  try {
    for await (const e of reader) {
      if (++budget.entries > MAX_ENTRIES)
        fail('INVALID_INPUT', '产出目录项超过上限', { path: `/${prefix}` });
      const path = prefix ? `${prefix}/${e.name}` : e.name;
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        files.push(...(await draftEntries(i, full, budget, path, depth + 1)));
        continue;
      }
      const safe = safePath(path);
      if (++budget.files > MAX_FILES)
        fail('INVALID_INPUT', '产出文件数超过上限', { path: `/${safe}` });
      const data = await readRegular(
        i,
        full,
        safe,
        Math.min(MAX_FILE_BYTES, MAX_TOTAL_BYTES - budget.bytes),
      );
      budget.bytes += data.length;
      if (budget.bytes > MAX_TOTAL_BYTES)
        fail('INVALID_INPUT', '产出总字节超过上限', { path: `/${safe}` });
      files.push({ path: safe, data });
    }
  } finally {
    await reader
      .close()
      .catch((e: unknown) => (hasErrorCode(e, 'ERR_DIR_CLOSED') ? undefined : Promise.reject(e)));
  }
  return files.sort((a, b) => cmp(a.path, b.path));
}

async function copySnapshot(i: ConvId, m: OutputManifest, target: string) {
  const convDir = join(resolve(i.root), ...convSegs(i));
  for (const f of m.files) {
    const data = await readRegular(
      i,
      join(convDir, 'runs', m.runId, 'files', ...f.path.split('/')),
      f.path,
    );
    const dest = await outPath(
      i,
      [...relative(resolve(i.root), target).split(sep), ...f.path.split('/')],
      f.path,
    );
    await mkdir(dirname(dest), { recursive: true });
    await Bun.write(dest, data);
  }
}

const discardDraft = async (convRoot: string, runId: string) => {
  await rmQuiet(join(convRoot, 'drafts', runId));
  await rmQuiet(join(convRoot, 'drafts', `${runId}.base`));
};
const blockedPath = (i: DraftId) =>
  outPath(i, [...convSegs(i), 'drafts', `${ownerId(i.runId, 'runId')}.blocked`], 'runId');

export async function setOutputDraftBlocked(i: DraftId, problem: string | null): Promise<void> {
  const p = await blockedPath(i);
  if (problem === null) {
    await rm(p, { force: true });
    return;
  }
  await mkdir(dirname(p), { recursive: true });
  if (await lstatOrNull(p)) await readRegular(i, p, 'blocked');
  await Bun.write(p, problem);
}

export async function outputDraftBlockedReason(i: DraftId): Promise<string | null> {
  const p = await blockedPath(i);
  return readRegular(i, p, 'blocked')
    .then((d) => d.toString('utf8'))
    .catch((e: unknown) => (isNotFound(e) ? null : Promise.reject(e)));
}

export async function prepareOutputDraft(
  i: DraftId & { sourceRunId?: string; sourcePath?: string },
): Promise<string> {
  if (i.sourcePath !== undefined && i.sourceRunId === undefined) {
    fail('INVALID_INPUT', '选择产出文件必须提供 sourceRunId', { path: '/sourceRunId' });
  }
  const sourcePath = i.sourcePath === undefined ? undefined : safePath(i.sourcePath);
  if (i.sourceRunId !== undefined) ownerId(i.sourceRunId, 'runId');
  const segs = convSegs(i);
  const convRoot = await outPath(i, segs, 'conversationId');
  const runId = ownerId(i.runId, 'runId');
  const draftDir = await outPath(i, [...segs, 'drafts', runId], runId);
  const existing = await lstatOrNull(draftDir);
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory())
      fail('INVALID_INPUT', '产出草稿目录非法', { path: `/${runId}` });
    return draftDir;
  }
  const latest = (await publishedVersions(i))[0]?.manifest ?? null;
  const source =
    i.sourceRunId === undefined ? latest : await loadManifest(i, ownerId(i.sourceRunId, 'runId'));
  if (i.sourceRunId !== undefined && !source)
    fail('NOT_FOUND', '所选产出快照不存在', { path: `/${i.sourceRunId}` });
  const baseline = latest ?? source;
  const initial = i.sourceRunId !== undefined && sourcePath === undefined ? source : baseline;
  await withStagingDir(
    join(convRoot, 'drafts'),
    runId,
    draftDir,
    async (staging) => {
      if (initial) await copySnapshot(i, initial, staging);
      if (sourcePath !== undefined && source) {
        const selected = await readOutputFile({ ...i, runId: source.runId, path: sourcePath });
        await writeFileTree(staging, [{ path: sourcePath, data: selected.data }]);
      }
      const baseFile = await outPath(i, [...segs, 'drafts', `${runId}.base`], runId);
      await Bun.write(baseFile, baseline?.runId ?? '');
    },
    { onError: () => rmQuiet(join(convRoot, 'drafts', `${runId}.base`)) },
  );
  return draftDir;
}

export async function captureOutputDraft(i: DraftId & { sourceDir: string }): Promise<void> {
  const segs = convSegs(i);
  const convRoot = await outPath(i, segs, 'conversationId');
  const runId = ownerId(i.runId, 'runId');
  const draftDir = await outPath(i, [...segs, 'drafts', runId], runId);
  const srcDir = await outPath(
    i,
    relative(resolve(i.root), resolve(i.sourceDir)).split(sep),
    'sourceDir',
  );
  const info = await lstatOrNull(srcDir);
  if (!info) fail('NOT_FOUND', '产出挂载目录不存在', { path: '/sourceDir' });
  if (info.isSymbolicLink() || !info.isDirectory())
    fail('INVALID_INPUT', '产出挂载目录非法', { path: '/sourceDir' });
  const files = await draftEntries(i, srcDir, { files: 0, entries: 0, bytes: 0 });
  await withStagingDir(join(convRoot, 'drafts'), runId, draftDir, (s) => writeFileTree(s, files), {
    replaceMsg: '产出草稿目录非法',
  });
}

export async function publishOutputSnapshot(
  i: DraftId & { status: OutputStatus; userMessageId: string; afterMessageId: string },
): Promise<void> {
  const segs = convSegs(i);
  const convRoot = await outPath(i, segs, 'conversationId');
  const runId = ownerId(i.runId, 'runId');
  const draftDir = await outPath(i, [...segs, 'drafts', runId], runId);
  const draftInfo = await lstatOrNull(draftDir);
  if (!draftInfo) return;
  if (draftInfo.isSymbolicLink() || !draftInfo.isDirectory()) {
    fail('INVALID_INPUT', '产出草稿目录非法', { path: `/${runId}` });
  }
  const snapshotDir = await outPath(i, [...segs, 'runs', runId], runId);
  if (await lstatOrNull(snapshotDir)) return discardDraft(convRoot, runId);
  const basePath = await outPath(i, [...segs, 'drafts', `${runId}.base`], runId);
  const baseRunId = (
    await readRegular(i, basePath, `${runId}.base`).catch((e: unknown) =>
      isNotFound(e) ? Buffer.from('') : Promise.reject(e),
    )
  )
    .toString('utf8')
    .trim();
  const base = baseRunId ? await loadManifest(i, baseRunId) : null;
  const files = await draftEntries(i, draftDir, { files: 0, entries: 0, bytes: 0 });
  if (files.length === 0 && (!base || base.files.length === 0))
    return discardDraft(convRoot, runId);
  const baseMap = new Map(base?.files.map((f) => [f.path, f]) ?? []);
  const mFiles = files.map((f) => {
    const prev = baseMap.get(f.path);
    const sha256 = sha256Hex(f.data);
    return {
      path: f.path,
      size: f.data.length,
      sha256,
      mediaType: mediaTypeOf(f.path),
      changed: !prev || prev.sha256 !== sha256 || prev.size !== f.data.length,
    };
  });
  if (
    base &&
    base.files.length === mFiles.length &&
    mFiles.every((f) => baseMap.get(f.path)?.sha256 === f.sha256)
  ) {
    return discardDraft(convRoot, runId);
  }
  const manifest = outputManifestSchema.parse({
    version: 1,
    runId,
    createdAt: new Date().toISOString(),
    status: i.status,
    userMessageId: i.userMessageId,
    afterMessageId: i.afterMessageId,
    files: mFiles,
  });
  await withStagingDir(join(convRoot, 'runs'), runId, snapshotDir, async (staging) => {
    await mkdir(join(staging, 'files'), { recursive: true });
    await writeFileTree(join(staging, 'files'), files);
    await Bun.write(join(staging, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  });
  await discardDraft(convRoot, runId);
}

const cursorSchema = z.object({
  createdAt: z.string().min(1),
  runId: z.string().min(1),
  path: outputPathSchema,
});

export async function listOutputFiles(
  i: ConvId & { limit: number; before?: string; runId?: string },
): Promise<OutputList> {
  if (!Number.isInteger(i.limit) || i.limit < 1)
    fail('INVALID_INPUT', 'limit 必须是正整数', { path: '/limit' });
  let cursor: z.infer<typeof cursorSchema> | null = null;
  if (i.before !== undefined) {
    try {
      const p = cursorSchema.safeParse(
        JSON.parse(Buffer.from(i.before, 'base64url').toString('utf8')),
      );
      if (p.success) cursor = p.data;
    } catch {}
    if (!cursor) fail('INVALID_INPUT', INVALID_CURSOR_MESSAGE, { path: '/cursor' });
  }
  let cursorFound = cursor === null;
  const items: OutputFile[] = [];
  for (const { manifest } of await publishedVersions(i)) {
    if (i.runId !== undefined && manifest.runId !== i.runId) continue;
    const changed = manifest.files
      .filter((f) => f.changed)
      .map((f) => fileOf(manifest, f))
      .sort((a, b) => cmp(a.path, b.path));
    for (const item of changed) {
      if (cursor) {
        if (
          item.createdAt === cursor.createdAt &&
          item.runId === cursor.runId &&
          item.path === cursor.path
        ) {
          cursorFound = true;
          continue;
        }
        const after =
          item.createdAt !== cursor.createdAt
            ? cmp(item.createdAt, cursor.createdAt) < 0
            : item.runId !== cursor.runId
              ? cmp(item.runId, cursor.runId) < 0
              : cmp(item.path, cursor.path) > 0;
        if (!after) continue;
      }
      items.push(item);
    }
  }
  if (!cursorFound) fail('INVALID_INPUT', INVALID_CURSOR_MESSAGE, { path: '/cursor' });
  const page = items.slice(0, i.limit);
  const last = page.at(-1);
  return {
    items: page,
    nextCursor:
      last && items.length > page.length
        ? Buffer.from(
            JSON.stringify({ createdAt: last.createdAt, runId: last.runId, path: last.path }),
          ).toString('base64url')
        : null,
  };
}

export async function readOutputFile(
  i: DraftId & { path: string },
): Promise<{ file: OutputFile; data: Buffer }> {
  const convRoot = await outPath(i, convSegs(i), 'conversationId');
  const runId = ownerId(i.runId, 'runId');
  const path = safePath(i.path);
  const manifest = await loadManifest(i, runId);
  if (!manifest) fail('NOT_FOUND', '产出快照不存在', { path: `/${runId}` });
  const entry = manifest.files.find((f) => f.path === path);
  if (!entry) fail('NOT_FOUND', '产出文件不存在', { path: `/${path}` });
  return {
    file: fileOf(manifest, entry),
    data: await readRegular(i, join(convRoot, 'runs', runId, 'files', ...path.split('/')), path),
  };
}

export async function copyConversationOutputs(i: {
  root: string;
  slug: string;
  sourceConversationId: string;
  targetConversationId: string;
  messageIds: Record<string, string>;
}): Promise<void> {
  const src: ConvId = { root: i.root, slug: i.slug, conversationId: i.sourceConversationId };
  const dst: ConvId = { root: i.root, slug: i.slug, conversationId: i.targetConversationId };
  const srcRoot = await outPath(src, convSegs(src), 'sourceConversationId');
  const dstRoot = await outPath(dst, convSegs(dst), 'targetConversationId');
  if (srcRoot === dstRoot) return;
  const dstSegs = convSegs(dst);
  for (const { runId, manifest } of await publishedVersions(src)) {
    const userMessageId = i.messageIds[manifest.userMessageId];
    const afterMessageId = i.messageIds[manifest.afterMessageId];
    if (userMessageId === undefined || afterMessageId === undefined) continue;
    const targetRun = await outPath(dst, [...dstSegs, 'runs', runId], runId);
    if (await lstatOrNull(targetRun)) continue;
    const remapped = outputManifestSchema.parse({ ...manifest, userMessageId, afterMessageId });
    await withStagingDir(join(dstRoot, 'runs'), runId, targetRun, async (staging) => {
      await mkdir(join(staging, 'files'), { recursive: true });
      await copySnapshot(src, manifest, join(staging, 'files'));
      await Bun.write(join(staging, 'manifest.json'), `${JSON.stringify(remapped, null, 2)}\n`);
    });
  }
}

export async function removeConversationOutputs(i: ConvId): Promise<void> {
  await rmQuiet(await outPath(i, convSegs(i), 'conversationId'));
}
