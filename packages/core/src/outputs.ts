import { lstat, mkdir, opendir, readdir, realpath, rm } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';

import {
  hasErrorCode,
  type OutputFile,
  type OutputList,
  type OutputManifest,
  outputManifestSchema,
  outputOwnerIdSchema,
  outputPathSchema,
  type OutputStatus,
  slugSchema,
} from '@agentport/shared';
import * as Bun from 'bun';
import { z } from 'zod';

import { AGENT_DIR_SLUG_INVALID_MESSAGE, fail, INVALID_CURSOR_MESSAGE } from './errors.js';
import { sha256Hex } from './runtime.js';
import {
  assertRegularFile,
  type ConvId,
  domainErrorMessage,
  hashBoundedRegularFile,
  lstatOrNull,
  mapLimit,
  mediaTypeOf,
  OUTPUT_FILE_TOO_BIG_MSG,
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
const OUTPUT_IO_CONCURRENCY = 8;
const TOTAL_BYTES_EXCEEDED_MSG = '产出总字节超过上限';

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

async function loadManifest(i: ConvId, runId: string, physRoot?: string): Promise<OutputManifest | null> {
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
      hasErrorCode(e, 'ENOENT') ? fail('NOT_FOUND', '产出文件不存在', { path: '/manifest.json' }) : Promise.reject(e),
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

async function publishedVersions(i: ConvId, physRoot?: string) {
  const phys = physRoot ?? (await physicalRootOf(i.root, 'output', 'runs'));
  const dir = await outPath(i, [...convSegs(i), 'runs'], 'runs', phys);
  const entries = await readdir(dir, { withFileTypes: true }).catch((e: unknown) =>
    hasErrorCode(e, 'ENOENT') ? [] : Promise.reject(e),
  );
  const runIds: string[] = [];
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    if (e.isSymbolicLink()) fail('INVALID_INPUT', domainErrorMessage('output', 'link'), { path: `/${e.name}` });
    if (e.isDirectory()) runIds.push(e.name);
  }
  const loaded = await mapLimit(runIds, OUTPUT_IO_CONCURRENCY, async (runId) => {
    const manifest = await loadManifest(i, runId, phys);
    return manifest ? { runId, manifest } : null;
  });
  return loaded
    .filter((v): v is { runId: string; manifest: OutputManifest } => v !== null)
    .sort((a, b) => cmp(b.manifest.createdAt, a.manifest.createdAt) || cmp(b.runId, a.runId));
}

export async function outputMessageAnchors(i: ConvId): Promise<string[]> {
  const ids = new Set<string>();
  for (const { manifest } of await publishedVersions(i)) {
    ids.add(manifest.userMessageId);
    ids.add(manifest.afterMessageId);
  }
  return [...ids];
}

interface ScannedDraftFile {
  path: string;
  full: string;
  size: number;
}

async function scanDraftFiles(
  i: ConvId,
  rootDir: string,
  label: string,
  physRoot?: string,
): Promise<ScannedDraftFile[]> {
  const phys = physRoot ?? (await physicalRootOf(i.root, 'output', label));
  await outPath(i, relative(resolve(i.root), rootDir).split(sep), label, phys);
  const budget = { files: 0, entries: 0, bytes: 0 };

  const walk = async (dir: string, prefix: string, depth: number): Promise<ScannedDraftFile[]> => {
    if (depth > MAX_DEPTH) fail('INVALID_INPUT', '产出目录层级过深', { path: `/${prefix}` });
    const reader = await opendir(dir);
    const subdirs: Array<{ path: string; full: string }> = [];
    const fileTargets: Array<{ path: string; full: string }> = [];
    try {
      for await (const e of reader) {
        if (++budget.entries > MAX_ENTRIES) fail('INVALID_INPUT', '产出目录项超过上限', { path: `/${prefix}` });
        const path = prefix ? `${prefix}/${e.name}` : e.name;
        const full = join(dir, e.name);
        if (e.isSymbolicLink()) fail('INVALID_INPUT', domainErrorMessage('output', 'link'), { path: `/${path}` });
        if (e.isDirectory()) {
          subdirs.push({ path, full });
          continue;
        }
        const safe = safePath(path);
        if (++budget.files > MAX_FILES) fail('INVALID_INPUT', '产出文件数超过上限', { path: `/${safe}` });
        fileTargets.push({ path: safe, full });
      }
    } finally {
      await reader.close().catch((e: unknown) => (hasErrorCode(e, 'ERR_DIR_CLOSED') ? undefined : Promise.reject(e)));
    }

    const [nested, files] = await Promise.all([
      mapLimit(subdirs, OUTPUT_IO_CONCURRENCY, async (sub) => {
        const info = await lstat(sub.full);
        if (info.isSymbolicLink() || !info.isDirectory()) {
          fail('INVALID_INPUT', domainErrorMessage('output', 'link'), { path: `/${sub.path}` });
        }
        const actual = await realpath(sub.full);
        if (actual !== phys && !actual.startsWith(`${phys}${sep}`)) {
          fail('INVALID_INPUT', domainErrorMessage('output', 'outside'), { path: `/${sub.path}` });
        }
        return walk(sub.full, sub.path, depth + 1);
      }),
      mapLimit(fileTargets, OUTPUT_IO_CONCURRENCY, async (f): Promise<ScannedDraftFile> => {
        const info = await assertRegularFile(f.full, 'output', f.path);
        if (info.size > MAX_FILE_BYTES) {
          fail('INVALID_INPUT', OUTPUT_FILE_TOO_BIG_MSG, { path: `/${f.path}` });
        }
        budget.bytes += info.size;
        if (budget.bytes > MAX_TOTAL_BYTES) fail('INVALID_INPUT', TOTAL_BYTES_EXCEEDED_MSG, { path: `/${f.path}` });
        return { path: f.path, full: f.full, size: info.size };
      }),
    ]);
    return [...files, ...nested.flat()];
  };

  const collected = await walk(rootDir, '', 0);
  return collected.sort((a, b) => cmp(a.path, b.path));
}

async function ensureTargetDirs(baseDir: string, paths: readonly string[]): Promise<void> {
  const dirs = new Set<string>();
  for (const p of paths) {
    const dir = dirname(join(baseDir, ...p.split('/')));
    if (dir !== baseDir) dirs.add(dir);
  }
  if (dirs.size === 0) return;
  await Promise.all([...dirs].map((d) => mkdir(d, { recursive: true })));
}

async function verifyTrustedSubdirs(physRoot: string, baseDir: string, relPaths: readonly string[]): Promise<void> {
  const dirsByDepth = new Map<number, string[]>();
  const seen = new Set<string>();
  for (const rel of relPaths) {
    const parts = rel.split('/');
    for (let d = 1; d < parts.length; d += 1) {
      const sub = parts.slice(0, d).join('/');
      if (seen.has(sub)) continue;
      seen.add(sub);
      const list = dirsByDepth.get(d);
      if (list) list.push(sub);
      else dirsByDepth.set(d, [sub]);
    }
  }
  for (const depth of [...dirsByDepth.keys()].sort((a, b) => a - b)) {
    const subs = dirsByDepth.get(depth) ?? [];
    await mapLimit(subs, OUTPUT_IO_CONCURRENCY, async (sub) => {
      const full = join(baseDir, ...sub.split('/'));
      const info = await lstatOrNull(full);
      if (!info) return;
      if (info.isSymbolicLink() || !info.isDirectory()) {
        fail('INVALID_INPUT', domainErrorMessage('output', 'link'), { path: `/${sub}` });
      }
      const actual = await realpath(full);
      if (actual !== physRoot && !actual.startsWith(`${physRoot}${sep}`)) {
        fail('INVALID_INPUT', domainErrorMessage('output', 'outside'), { path: `/${sub}` });
      }
    });
  }
}

async function copySnapshot(i: ConvId, m: OutputManifest, target: string, physRoot?: string) {
  if (m.files.length === 0) return;
  const phys = physRoot ?? (await physicalRootOf(i.root, 'output', 'runs'));
  const [srcRoot, dstRoot] = await Promise.all([
    outPath(i, [...convSegs(i), 'runs', m.runId, 'files'], 'files', phys),
    outPath(i, relative(resolve(i.root), target).split(sep), 'target', phys),
  ]);
  const safePaths = m.files.map((f) => safePath(f.path));
  await Promise.all([verifyTrustedSubdirs(phys, srcRoot, safePaths), ensureTargetDirs(dstRoot, safePaths)]);
  await mapLimit(safePaths, OUTPUT_IO_CONCURRENCY, async (p) => {
    const segs = p.split('/');
    const data = await readBoundedRegularFile(join(srcRoot, ...segs), 'output', p);
    await Bun.write(join(dstRoot, ...segs), data);
  });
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

export async function prepareOutputDraft(i: DraftId & { sourceRunId?: string; sourcePath?: string }): Promise<string> {
  if (i.sourcePath !== undefined && i.sourceRunId === undefined) {
    fail('INVALID_INPUT', '选择产出文件必须提供 sourceRunId', { path: '/sourceRunId' });
  }
  const sourcePath = i.sourcePath === undefined ? undefined : safePath(i.sourcePath);
  if (i.sourceRunId !== undefined) ownerId(i.sourceRunId, 'runId');
  const phys = await physicalRootOf(i.root, 'output', 'drafts');
  const segs = convSegs(i);
  const convRoot = await outPath(i, segs, 'conversationId', phys);
  const runId = ownerId(i.runId, 'runId');
  const draftDir = await outPath(i, [...segs, 'drafts', runId], runId, phys);
  const existing = await lstatOrNull(draftDir);
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory())
      fail('INVALID_INPUT', '产出草稿目录非法', { path: `/${runId}` });
    return draftDir;
  }
  const versions = await publishedVersions(i, phys);
  const latest = versions[0]?.manifest ?? null;
  const source =
    i.sourceRunId === undefined
      ? latest
      : (versions.find((v) => v.runId === i.sourceRunId)?.manifest ??
        (await loadManifest(i, ownerId(i.sourceRunId, 'runId'), phys)));
  if (i.sourceRunId !== undefined && !source) fail('NOT_FOUND', '所选产出快照不存在', { path: `/${i.sourceRunId}` });
  const baseline = latest ?? source;
  const initial = i.sourceRunId !== undefined && sourcePath === undefined ? source : baseline;
  await withStagingDir(
    join(convRoot, 'drafts'),
    runId,
    draftDir,
    async (staging) => {
      if (sourcePath !== undefined && source) {
        const [, selected] = await Promise.all([
          initial ? copySnapshot(i, initial, staging, phys) : Promise.resolve(),
          readOutputFile({ ...i, runId: source.runId, path: sourcePath }),
        ]);
        await writeFileTree(staging, [{ path: sourcePath, data: selected.data }]);
      } else if (initial) {
        await copySnapshot(i, initial, staging, phys);
      }
      const baseFile = await outPath(i, [...segs, 'drafts', `${runId}.base`], runId, phys);
      await Bun.write(baseFile, baseline?.runId ?? '');
    },
    { onError: () => rmQuiet(join(convRoot, 'drafts', `${runId}.base`)) },
  );
  return draftDir;
}

export async function captureOutputDraft(i: DraftId & { sourceDir: string }): Promise<void> {
  const phys = await physicalRootOf(i.root, 'output', 'sourceDir');
  const segs = convSegs(i);
  const [convRoot, draftDir, srcDir] = await Promise.all([
    outPath(i, segs, 'conversationId', phys),
    outPath(i, [...segs, 'drafts', ownerId(i.runId, 'runId')], i.runId, phys),
    outPath(i, relative(resolve(i.root), resolve(i.sourceDir)).split(sep), 'sourceDir', phys),
  ]);
  const runId = ownerId(i.runId, 'runId');
  const info = await lstatOrNull(srcDir);
  if (!info) fail('NOT_FOUND', '产出挂载目录不存在', { path: '/sourceDir' });
  if (info.isSymbolicLink() || !info.isDirectory()) fail('INVALID_INPUT', '产出挂载目录非法', { path: '/sourceDir' });
  const entries = await scanDraftFiles(i, srcDir, 'sourceDir', phys);
  await withStagingDir(
    join(convRoot, 'drafts'),
    runId,
    draftDir,
    async (staging) => {
      await ensureTargetDirs(
        staging,
        entries.map((e) => e.path),
      );
      let totalBytes = 0;
      await mapLimit(entries, OUTPUT_IO_CONCURRENCY, async (e) => {
        const data = await readBoundedRegularFile(e.full, 'output', e.path, MAX_FILE_BYTES);
        totalBytes += data.length;
        if (totalBytes > MAX_TOTAL_BYTES) fail('INVALID_INPUT', TOTAL_BYTES_EXCEEDED_MSG, { path: `/${e.path}` });
        await Bun.write(join(staging, ...e.path.split('/')), data);
      });
    },
    { replaceMsg: '产出草稿目录非法' },
  );
}

export async function publishOutputSnapshot(
  i: DraftId & { status: OutputStatus; userMessageId: string; afterMessageId: string },
): Promise<void> {
  const phys = await physicalRootOf(i.root, 'output', 'draft');
  const segs = convSegs(i);
  const runId = ownerId(i.runId, 'runId');
  const [convRoot, draftDir, snapshotDir, basePath] = await Promise.all([
    outPath(i, segs, 'conversationId', phys),
    outPath(i, [...segs, 'drafts', runId], runId, phys),
    outPath(i, [...segs, 'runs', runId], runId, phys),
    outPath(i, [...segs, 'drafts', `${runId}.base`], runId, phys),
  ]);
  const [draftInfo, snapshotInfo, baseBuf] = await Promise.all([
    lstatOrNull(draftDir),
    lstatOrNull(snapshotDir),
    readBoundedRegularFile(basePath, 'output', `${runId}.base`).catch((e: unknown) =>
      isNotFound(e) ? Buffer.from('') : Promise.reject(e),
    ),
  ]);
  if (!draftInfo) return;
  if (draftInfo.isSymbolicLink() || !draftInfo.isDirectory()) {
    fail('INVALID_INPUT', '产出草稿目录非法', { path: `/${runId}` });
  }
  if (snapshotInfo) return discardDraft(convRoot, runId);
  const baseRunId = baseBuf.toString('utf8').trim();
  const [base, entries] = await Promise.all([
    baseRunId ? loadManifest(i, baseRunId, phys) : Promise.resolve(null),
    scanDraftFiles(i, draftDir, 'draft', phys),
  ]);
  if (entries.length === 0 && (!base || base.files.length === 0)) return discardDraft(convRoot, runId);

  const baseMap = new Map(base?.files.map((f) => [f.path, f]) ?? []);
  const samePathsAndSizes =
    base !== null && base.files.length === entries.length && entries.every((e) => baseMap.get(e.path)?.size === e.size);

  let hashed: Array<{ sha256: string; size: number }> | null = null;
  if (samePathsAndSizes) {
    let totalBytes = 0;
    hashed = await mapLimit(entries, OUTPUT_IO_CONCURRENCY, async (e) => {
      const h = await hashBoundedRegularFile(e.full, 'output', e.path, MAX_FILE_BYTES);
      totalBytes += h.size;
      if (totalBytes > MAX_TOTAL_BYTES) fail('INVALID_INPUT', TOTAL_BYTES_EXCEEDED_MSG, { path: `/${e.path}` });
      return h;
    });
    if (entries.every((e, idx) => baseMap.get(e.path)?.sha256 === hashed?.[idx]?.sha256)) {
      return discardDraft(convRoot, runId);
    }
  }

  const manifestEntry = (path: string, size: number, sha256: string) => {
    const prev = baseMap.get(path);
    return {
      path,
      size,
      sha256,
      mediaType: mediaTypeOf(path),
      changed: !prev || prev.sha256 !== sha256 || prev.size !== size,
    };
  };

  await withStagingDir(join(convRoot, 'runs'), runId, snapshotDir, async (staging) => {
    const filesDir = join(staging, 'files');
    await mkdir(filesDir, { recursive: true });
    await ensureTargetDirs(
      filesDir,
      entries.map((e) => e.path),
    );
    let totalBytes = 0;
    const mFiles = await mapLimit(entries, OUTPUT_IO_CONCURRENCY, async (e, idx) => {
      const data = await readBoundedRegularFile(e.full, 'output', e.path, MAX_FILE_BYTES);
      totalBytes += data.length;
      if (totalBytes > MAX_TOTAL_BYTES) fail('INVALID_INPUT', TOTAL_BYTES_EXCEEDED_MSG, { path: `/${e.path}` });
      const pre = hashed?.[idx];
      const sha256 = pre && pre.size === data.length ? pre.sha256 : sha256Hex(data);
      await Bun.write(join(filesDir, ...e.path.split('/')), data);
      return manifestEntry(e.path, data.length, sha256);
    });
    const manifest = outputManifestSchema.parse({
      version: 1,
      runId,
      createdAt: new Date().toISOString(),
      status: i.status,
      userMessageId: i.userMessageId,
      afterMessageId: i.afterMessageId,
      files: mFiles,
    });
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
  if (!Number.isInteger(i.limit) || i.limit < 1) fail('INVALID_INPUT', 'limit 必须是正整数', { path: '/limit' });
  let cursor: z.infer<typeof cursorSchema> | null = null;
  if (i.before !== undefined) {
    try {
      const p = cursorSchema.safeParse(JSON.parse(Buffer.from(i.before, 'base64url').toString('utf8')));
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
        if (item.createdAt === cursor.createdAt && item.runId === cursor.runId && item.path === cursor.path) {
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
        ? Buffer.from(JSON.stringify({ createdAt: last.createdAt, runId: last.runId, path: last.path })).toString(
            'base64url',
          )
        : null,
  };
}

export async function readOutputFile(i: DraftId & { path: string }): Promise<{ file: OutputFile; data: Buffer }> {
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
