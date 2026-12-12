import type { Stats } from 'node:fs';
import { mkdir, opendir, readdir, rm } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';

import * as S from '@agentport/shared';
import * as Bun from 'bun';
import { z } from 'zod';

import { AGENT_DIR_SLUG_INVALID_MESSAGE, fail, INVALID_CURSOR_MESSAGE, invalidInput } from './errors.js';
import { stripBom } from './plugin-display.js';
import { sha256Hex } from './runtime.js';
import * as fs from './safe-fs.js';

type DraftId = fs.ConvId & { runId: string };
const LIM = { files: 2_000, entries: 20_000, file: 32 << 20, total: 256 << 20, depth: 16, io: 8 };
const cmp = (a: string, b: string) => (a === b ? 0 : a < b ? -1 : 1);
const ownerId = (v: string, field: string) =>
  S.outputOwnerIdSchema.safeParse(v).success ? v : invalidInput(`${field} 不能用作产出目录名`, `/${field}`);
const safePath = (v: string) => {
  const p = S.outputPathSchema.safeParse(v);
  return p.success ? p.data : invalidInput('产出路径必须是不逃逸的安全相对路径', '/path');
};
const convSegs = (i: { slug: string; conversationId: string }) => {
  if (!S.slugSchema.safeParse(i.slug).success) invalidInput(AGENT_DIR_SLUG_INVALID_MESSAGE, '/slug');
  ownerId(i.conversationId, 'conversationId');
  return [i.slug, 'conversation-outputs', i.conversationId];
};
const outPath = (i: fs.ConvId, segs: readonly string[], label: string, physRoot?: string) =>
  fs.trustedPath(i.root, segs, 'output', label, physRoot);
const isNotFound = (e: unknown) => e instanceof Error && 'code' in e && e.code === 'NOT_FOUND';
const assertDraftDir = (info: Stats, runId: string) => {
  if (info.isSymbolicLink() || !info.isDirectory()) invalidInput('产出草稿目录非法', `/${runId}`);
};
const fileOf = (
  { version: _v, files: _f, ...meta }: S.OutputManifest,
  { changed: _c, ...file }: S.OutputManifest['files'][number],
): S.OutputFile => ({ ...meta, ...file });
const writeManifest = (dir: string, m: S.OutputManifest) =>
  Bun.write(join(dir, 'manifest.json'), `${JSON.stringify(m, null, 2)}\n`);
const writeLatestPointer = (runsDir: string, m: Pick<S.OutputManifest, 'runId' | 'createdAt'>) =>
  fs.atomicWriteFile(
    join(runsDir, 'latest.json'),
    `${JSON.stringify({ version: 1, runId: m.runId, createdAt: m.createdAt })}\n`,
  );
const makeByteGuard = () => {
  let total = 0;
  return (n: number, path: string) => {
    if ((total += n) > LIM.total) invalidInput('产出总字节超过上限', `/${path}`);
  };
};
async function draftCtx(i: DraftId, label: string) {
  const [phys, segs, runId] = [
    await fs.physicalRootOf(i.root, 'output', label),
    convSegs(i),
    ownerId(i.runId, 'runId'),
  ];
  const [convRoot, draftDir] = await Promise.all([
    outPath(i, segs, 'conversationId', phys),
    outPath(i, [...segs, 'drafts', runId], runId, phys),
  ]);
  return { phys, segs, runId, convRoot, draftDir };
}
async function copyBoundedCow(entries: readonly { path: string; full: string }[], destDir: string): Promise<void> {
  if (!entries.length) return;
  await fs.ensureTargetDirs(
    destDir,
    entries.map((e) => e.path),
  );
  const addBytes = makeByteGuard();
  await fs.mapLimit(entries, LIM.io, async (e) => {
    const dst = join(destDir, ...e.path.split('/'));
    await fs.copyFileCow(e.full, dst);
    const dstInfo = await fs.assertRegularFile(dst, 'output', e.path);
    if (dstInfo.size > LIM.file) invalidInput(fs.OUTPUT_FILE_TOO_BIG_MSG, `/${e.path}`);
    addBytes(dstInfo.size, e.path);
  });
}
async function readRegular(i: fs.ConvId, full: string, path: string, maxBytes?: number) {
  await outPath(i, relative(resolve(i.root), full).split(sep), path);
  return fs.readBoundedRegularFile(full, 'output', path, maxBytes);
}
async function loadManifest(i: fs.ConvId, runId: string, physRoot?: string): Promise<S.OutputManifest | null> {
  const full = await outPath(
    i,
    [...convSegs(i), 'runs', ownerId(runId, 'runId'), 'manifest.json'],
    'manifest.json',
    physRoot,
  );
  if (!(await fs.lstatOrNull(full))) return null;
  await fs.assertRegularFile(full, 'output', 'manifest.json');
  const raw = await Bun.file(full)
    .text()
    .catch((e: unknown) =>
      S.hasErrorCode(e, 'ENOENT') ? fail('NOT_FOUND', '产出文件不存在', { path: '/manifest.json' }) : Promise.reject(e),
    );
  let json: unknown;
  try {
    json = JSON.parse(stripBom(raw));
  } catch {
    fail('INTERNAL_ERROR', '产出快照索引损坏，拒绝读取', { path: `/${runId}/manifest.json` });
  }
  const parsed = S.outputManifestSchema.safeParse(json);
  if (!parsed.success || parsed.data.runId !== runId)
    fail('INTERNAL_ERROR', '产出快照索引损坏，拒绝读取', { path: `/${runId}/manifest.json` });
  return parsed.data;
}
async function loadLatestManifest(i: fs.ConvId, physRoot?: string): Promise<S.OutputManifest | null> {
  const phys = physRoot ?? (await fs.physicalRootOf(i.root, 'output', 'runs'));
  const runsDir = await outPath(i, [...convSegs(i), 'runs'], 'runs', phys);
  const ptrPath = join(runsDir, 'latest.json');
  const ptrInfo = await fs.lstatOrNull(ptrPath);
  if (ptrInfo) {
    if (!ptrInfo.isSymbolicLink() && ptrInfo.isFile() && ptrInfo.nlink === 1) {
      try {
        const raw: unknown = JSON.parse(stripBom(await Bun.file(ptrPath).text()));
        if (raw && typeof raw === 'object' && 'runId' in raw && typeof raw.runId === 'string') {
          const m = await loadManifest(i, raw.runId, phys);
          if (m) return m;
        }
      } catch {}
    }
  } else if (!(await fs.lstatOrNull(runsDir))) {
    return null;
  }
  const latest = (await publishedVersions(i, phys))[0]?.manifest ?? null;
  if (latest) await writeLatestPointer(runsDir, latest).catch(() => undefined);
  return latest;
}
async function publishedVersions(i: fs.ConvId, physRoot?: string) {
  const phys = physRoot ?? (await fs.physicalRootOf(i.root, 'output', 'runs'));
  const dir = await outPath(i, [...convSegs(i), 'runs'], 'runs', phys);
  const entries = await readdir(dir, { withFileTypes: true }).catch((e: unknown) =>
    S.hasErrorCode(e, 'ENOENT') ? [] : Promise.reject(e),
  );
  const runIds = entries.flatMap((e) => {
    if (e.name.startsWith('.')) return [];
    if (e.isSymbolicLink()) invalidInput(fs.domainErrorMessage('output', 'link'), `/${e.name}`);
    return e.isDirectory() ? [e.name] : [];
  });
  const loaded = await fs.mapLimit(runIds, LIM.io, async (runId) => {
    const manifest = await loadManifest(i, runId, phys);
    return manifest ? [{ runId, manifest }] : [];
  });
  return loaded.flat().sort((a, b) => cmp(b.manifest.createdAt, a.manifest.createdAt) || cmp(b.runId, a.runId));
}
export const outputMessageAnchors = async (i: fs.ConvId): Promise<string[]> => [
  ...new Set((await publishedVersions(i)).flatMap(({ manifest: m }) => [m.userMessageId, m.afterMessageId])),
];

async function scanDraftFiles(i: fs.ConvId, rootDir: string, label: string, physRoot?: string) {
  const phys = physRoot ?? (await fs.physicalRootOf(i.root, 'output', label));
  await outPath(i, relative(resolve(i.root), rootDir).split(sep), label, phys);
  const addBytes = makeByteGuard();
  let [filesCount, entriesCount] = [0, 0];
  const walk = async (
    dir: string,
    prefix: string,
    depth: number,
  ): Promise<Array<{ path: string; full: string; size: number }>> => {
    if (depth > LIM.depth) invalidInput('产出目录层级过深', `/${prefix}`);
    const reader = await opendir(dir);
    const [subdirs, targets]: [Array<{ path: string; full: string }>, Array<{ path: string; full: string }>] = [[], []];
    try {
      for await (const e of reader) {
        if (++entriesCount > LIM.entries) invalidInput('产出目录项超过上限', `/${prefix}`);
        const [path, full] = [prefix ? `${prefix}/${e.name}` : e.name, join(dir, e.name)];
        if (e.isSymbolicLink()) invalidInput(fs.domainErrorMessage('output', 'link'), `/${path}`);
        if (e.isDirectory()) subdirs.push({ path, full });
        else {
          const safe = safePath(path);
          if (++filesCount > LIM.files) invalidInput('产出文件数超过上限', `/${safe}`);
          targets.push({ path: safe, full });
        }
      }
    } finally {
      await reader.close().catch((e: unknown) => (S.hasErrorCode(e, 'ERR_DIR_CLOSED') ? undefined : Promise.reject(e)));
    }
    const [nested, files] = await Promise.all([
      fs.mapLimit(subdirs, LIM.io, async (sub) => {
        await fs.assertTrustedDir(sub.full, phys, 'output', sub.path);
        return walk(sub.full, sub.path, depth + 1);
      }),
      fs.mapLimit(targets, LIM.io, async (f) => {
        const info = await fs.assertRegularFile(f.full, 'output', f.path);
        if (info.size > LIM.file) invalidInput(fs.OUTPUT_FILE_TOO_BIG_MSG, `/${f.path}`);
        addBytes(info.size, f.path);
        return { path: f.path, full: f.full, size: info.size };
      }),
    ]);
    return [...files, ...nested.flat()];
  };
  return (await walk(rootDir, '', 0)).sort((a, b) => cmp(a.path, b.path));
}

async function copySnapshot(i: fs.ConvId, m: S.OutputManifest, target: string, physRoot?: string) {
  if (!m.files.length) return;
  const phys = physRoot ?? (await fs.physicalRootOf(i.root, 'output', 'runs'));
  const [srcRoot, dstRoot] = await Promise.all([
    outPath(i, [...convSegs(i), 'runs', m.runId, 'files'], 'files', phys),
    outPath(i, relative(resolve(i.root), target).split(sep), 'target', phys),
  ]);
  const safePaths = m.files.map((f) => safePath(f.path));
  const subdirs = new Set<string>();
  for (const rel of safePaths) {
    const parts = rel.split('/');
    for (let d = 1; d < parts.length; d++) subdirs.add(parts.slice(0, d).join('/'));
  }
  await Promise.all([
    fs.mapLimit([...subdirs].sort(), LIM.io, (sub) =>
      fs.assertTrustedDir(join(srcRoot, ...sub.split('/')), phys, 'output', sub),
    ),
    fs.ensureTargetDirs(dstRoot, safePaths),
  ]);
  await fs.mapLimit(safePaths, LIM.io, async (p) => {
    const segs = p.split('/');
    const src = join(srcRoot, ...segs);
    await fs.assertRegularFile(src, 'output', p);
    await fs.copyFileCow(src, join(dstRoot, ...segs));
  });
}

const discardDraft = async (convRoot: string, runId: string) => {
  await Promise.all([
    fs.rmQuiet(join(convRoot, 'drafts', runId)),
    fs.rmQuiet(join(convRoot, 'drafts', `${runId}.base`)),
  ]);
};
const blockedPath = (i: DraftId) =>
  outPath(i, [...convSegs(i), 'drafts', `${ownerId(i.runId, 'runId')}.blocked`], 'runId');
export async function setOutputDraftBlocked(i: DraftId, problem: string | null): Promise<void> {
  const p = await blockedPath(i);
  if (problem === null) return rm(p, { force: true });
  await mkdir(dirname(p), { recursive: true });
  if (await fs.lstatOrNull(p)) await readRegular(i, p, 'blocked');
  await Bun.write(p, problem);
}
export async function outputDraftBlockedReason(i: DraftId): Promise<string | null> {
  return readRegular(i, await blockedPath(i), 'blocked')
    .then((d) => d.toString('utf8'))
    .catch((e: unknown) => (isNotFound(e) ? null : Promise.reject(e)));
}

export async function prepareOutputDraft(i: DraftId & { sourceRunId?: string; sourcePath?: string }): Promise<string> {
  if (i.sourcePath !== undefined && i.sourceRunId === undefined)
    invalidInput('选择产出文件必须提供 sourceRunId', '/sourceRunId');
  const sourcePath = i.sourcePath === undefined ? undefined : safePath(i.sourcePath);
  if (i.sourceRunId !== undefined) ownerId(i.sourceRunId, 'runId');
  const { phys, segs, runId, convRoot, draftDir } = await draftCtx(i, 'drafts');
  const existing = await fs.lstatOrNull(draftDir);
  if (existing) {
    assertDraftDir(existing, runId);
    return draftDir;
  }
  const latest = await loadLatestManifest(i, phys);
  const source =
    i.sourceRunId === undefined
      ? latest
      : latest?.runId === i.sourceRunId
        ? latest
        : await loadManifest(i, i.sourceRunId, phys);
  if (i.sourceRunId !== undefined && !source) fail('NOT_FOUND', '所选产出快照不存在', { path: `/${i.sourceRunId}` });
  const baseline = latest ?? source;
  const initial = i.sourceRunId !== undefined && sourcePath === undefined ? source : baseline;
  const baseFile = await outPath(i, [...segs, 'drafts', `${runId}.base`], runId, phys);
  if (!initial?.files.length && sourcePath === undefined) {
    await mkdir(draftDir, { recursive: true });
    await Bun.write(baseFile, baseline?.runId ?? '');
    return draftDir;
  }
  await fs.withStagingDir(
    join(convRoot, 'drafts'),
    runId,
    draftDir,
    async (staging) => {
      if (initial) await copySnapshot(i, initial, staging, phys);
      if (sourcePath !== undefined && source) {
        const { data } = await readOutputFile({ ...i, runId: source.runId, path: sourcePath });
        const dst = join(staging, ...sourcePath.split('/'));
        await mkdir(dirname(dst), { recursive: true });
        await Bun.write(dst, data);
      }
      await Bun.write(baseFile, baseline?.runId ?? '');
    },
    { onError: () => fs.rmQuiet(join(convRoot, 'drafts', `${runId}.base`)) },
  );
  return draftDir;
}

export async function captureOutputDraft(i: DraftId & { sourceDir: string }): Promise<void> {
  const { phys, runId, convRoot, draftDir } = await draftCtx(i, 'sourceDir');
  const srcDir = await outPath(i, relative(resolve(i.root), resolve(i.sourceDir)).split(sep), 'sourceDir', phys);
  const info = await fs.lstatOrNull(srcDir);
  if (!info) fail('NOT_FOUND', '产出挂载目录不存在', { path: '/sourceDir' });
  if (info.isSymbolicLink() || !info.isDirectory()) invalidInput('产出挂载目录非法', '/sourceDir');
  const entries = await scanDraftFiles(i, srcDir, 'sourceDir', phys);
  if (!entries.length) {
    const existing = await fs.lstatOrNull(draftDir);
    if (existing) {
      assertDraftDir(existing, runId);
      if (!(await readdir(draftDir)).length) return;
    } else {
      await mkdir(draftDir, { recursive: true });
      return;
    }
  }
  await fs.withStagingDir(join(convRoot, 'drafts'), runId, draftDir, (s) => copyBoundedCow(entries, s), {
    replaceMsg: '产出草稿目录非法',
  });
}

export async function publishOutputSnapshot(
  i: DraftId & { status: S.OutputStatus; userMessageId: string; afterMessageId: string },
): Promise<void> {
  const { phys, segs, runId, convRoot, draftDir } = await draftCtx(i, 'draft');
  const [snapshotDir, basePath] = await Promise.all([
    outPath(i, [...segs, 'runs', runId], runId, phys),
    outPath(i, [...segs, 'drafts', `${runId}.base`], runId, phys),
  ]);
  const [draftInfo, snapshotInfo, baseBuf] = await Promise.all([
    fs.lstatOrNull(draftDir),
    fs.lstatOrNull(snapshotDir),
    fs
      .readBoundedRegularFile(basePath, 'output', `${runId}.base`)
      .catch((e: unknown) => (isNotFound(e) ? Buffer.from('') : Promise.reject(e))),
  ]);
  if (!draftInfo) return;
  assertDraftDir(draftInfo, runId);
  if (snapshotInfo) return discardDraft(convRoot, runId);
  const baseRunId = baseBuf.toString('utf8').trim();
  const [base, entries] = await Promise.all([
    baseRunId ? loadManifest(i, baseRunId, phys) : Promise.resolve(null),
    scanDraftFiles(i, draftDir, 'draft', phys),
  ]);
  if (!entries.length && !base?.files.length) return discardDraft(convRoot, runId);
  const baseMap = new Map(base?.files.map((f) => [f.path, f]) ?? []);
  let hashed: Array<{ sha256: string; size: number }> | null = null;
  if (base && base.files.length === entries.length && entries.every((e) => baseMap.get(e.path)?.size === e.size)) {
    const addBytes = makeByteGuard();
    hashed = await fs.mapLimit(entries, LIM.io, async (e) => {
      const h = await fs.hashBoundedRegularFile(e.full, 'output', e.path, LIM.file);
      addBytes(h.size, e.path);
      return h;
    });
    if (entries.every((e, idx) => baseMap.get(e.path)?.sha256 === hashed?.[idx]?.sha256))
      return discardDraft(convRoot, runId);
  }
  let publishedManifest: S.OutputManifest | null = null;
  await fs.withStagingDir(join(convRoot, 'runs'), runId, snapshotDir, async (staging) => {
    const filesDir = join(staging, 'files');
    await mkdir(filesDir, { recursive: true });
    await fs.ensureTargetDirs(
      filesDir,
      entries.map((e) => e.path),
    );
    const addBytes = makeByteGuard();
    const files = await fs.mapLimit(entries, LIM.io, async (e, idx) => {
      const dst = join(filesDir, ...e.path.split('/'));
      const pre = hashed?.[idx];
      let sha256: string;
      let size: number;
      if (pre) {
        await fs.copyFileCow(e.full, dst);
        const dstInfo = await fs.assertRegularFile(dst, 'output', e.path);
        if (dstInfo.size === pre.size) {
          sha256 = pre.sha256;
          size = pre.size;
        } else {
          const h = await fs.hashBoundedRegularFile(dst, 'output', e.path, LIM.file);
          sha256 = h.sha256;
          size = h.size;
        }
      } else {
        await fs.copyFileCow(e.full, dst);
        if (e.size <= 256 * 1024) {
          const dstInfo = await fs.assertRegularFile(dst, 'output', e.path);
          if (dstInfo.size <= 256 * 1024) {
            const buf = new Uint8Array(await Bun.file(dst).arrayBuffer());
            sha256 = sha256Hex(buf);
            size = buf.byteLength;
          } else {
            const h = await fs.hashBoundedRegularFile(dst, 'output', e.path, LIM.file);
            sha256 = h.sha256;
            size = h.size;
          }
        } else {
          const h = await fs.hashBoundedRegularFile(dst, 'output', e.path, LIM.file);
          sha256 = h.sha256;
          size = h.size;
        }
      }
      addBytes(size, e.path);
      const prev = baseMap.get(e.path);
      return {
        path: e.path,
        size,
        sha256,
        mediaType: fs.mediaTypeOf(e.path),
        changed: !prev || prev.sha256 !== sha256 || prev.size !== size,
      };
    });
    const { status, userMessageId, afterMessageId } = i;
    publishedManifest = S.outputManifestSchema.parse({
      version: 1,
      runId,
      createdAt: new Date().toISOString(),
      status,
      userMessageId,
      afterMessageId,
      files,
    });
    await writeManifest(staging, publishedManifest);
  });
  if (publishedManifest) await writeLatestPointer(join(convRoot, 'runs'), publishedManifest);
  await discardDraft(convRoot, runId);
}

const cursorSchema = z.object({ createdAt: z.string().min(1), runId: z.string().min(1), path: S.outputPathSchema });
export async function listOutputFiles(
  i: fs.ConvId & { limit: number; before?: string; runId?: string },
): Promise<S.OutputList> {
  if (!Number.isInteger(i.limit) || i.limit < 1) invalidInput('limit 必须是正整数', '/limit');
  let cursor: z.infer<typeof cursorSchema> | null = null;
  if (i.before !== undefined) {
    try {
      const p = cursorSchema.safeParse(JSON.parse(Buffer.from(i.before, 'base64url').toString('utf8')));
      cursor = p.success ? p.data : null;
    } catch {}
    if (!cursor) invalidInput(INVALID_CURSOR_MESSAGE, '/cursor');
  }
  let cursorFound = cursor === null;
  const items: S.OutputFile[] = [];
  for (const { manifest } of await publishedVersions(i)) {
    if (i.runId !== undefined && manifest.runId !== i.runId) continue;
    const sorted = manifest.files
      .filter((f) => f.changed)
      .map((f) => fileOf(manifest, f))
      .sort((a, b) => cmp(a.path, b.path));
    for (const item of sorted) {
      if (cursor) {
        const d = cmp(cursor.createdAt, item.createdAt) || cmp(cursor.runId, item.runId) || cmp(item.path, cursor.path);
        if (d <= 0) {
          if (d === 0) cursorFound = true;
          continue;
        }
      }
      items.push(item);
    }
  }
  if (!cursorFound) invalidInput(INVALID_CURSOR_MESSAGE, '/cursor');
  const page = items.slice(0, i.limit);
  const last = items.length > page.length ? page.at(-1) : undefined;
  return {
    items: page,
    nextCursor: last
      ? Buffer.from(JSON.stringify({ createdAt: last.createdAt, runId: last.runId, path: last.path })).toString(
          'base64url',
        )
      : null,
  };
}

export async function statOutputFile(
  i: DraftId & { path: string },
): Promise<{ file: S.OutputFile; fullPath: string; size: number }> {
  const [convRoot, runId, path] = [
    await outPath(i, convSegs(i), 'conversationId'),
    ownerId(i.runId, 'runId'),
    safePath(i.path),
  ];
  const manifest = await loadManifest(i, runId);
  if (!manifest) fail('NOT_FOUND', '产出快照不存在', { path: `/${runId}` });
  const entry = manifest.files.find((f) => f.path === path);
  if (!entry) fail('NOT_FOUND', '产出文件不存在', { path: `/${path}` });
  const fullPath = join(convRoot, 'runs', runId, 'files', ...path.split('/'));
  await outPath(i, relative(resolve(i.root), fullPath).split(sep), path);
  const info = await fs.assertRegularFile(fullPath, 'output', path);
  return { file: fileOf(manifest, entry), fullPath, size: info.size };
}

export async function readOutputFile(i: DraftId & { path: string }): Promise<{ file: S.OutputFile; data: Buffer }> {
  const { file, fullPath } = await statOutputFile(i);
  return { file, data: await readRegular(i, fullPath, file.path) };
}

export async function copyConversationOutputs(
  i: Record<'root' | 'slug' | 'sourceConversationId' | 'targetConversationId', string> & {
    messageIds: Record<string, string>;
  },
): Promise<void> {
  const [src, dst] = [
    { ...i, conversationId: i.sourceConversationId },
    { ...i, conversationId: i.targetConversationId },
  ];
  const [srcRoot, dstRoot] = await Promise.all([
    outPath(src, convSegs(src), 'sourceConversationId'),
    outPath(dst, convSegs(dst), 'targetConversationId'),
  ]);
  if (srcRoot === dstRoot) return;
  const dstSegs = convSegs(dst);
  let newest: S.OutputManifest | null = null;
  for (const { runId, manifest } of await publishedVersions(src)) {
    const [userMessageId, afterMessageId] = [
      i.messageIds[manifest.userMessageId],
      i.messageIds[manifest.afterMessageId],
    ];
    if (userMessageId === undefined || afterMessageId === undefined) continue;
    const targetRun = await outPath(dst, [...dstSegs, 'runs', runId], runId);
    if (await fs.lstatOrNull(targetRun)) continue;
    const remapped = S.outputManifestSchema.parse({ ...manifest, userMessageId, afterMessageId });
    await fs.withStagingDir(join(dstRoot, 'runs'), runId, targetRun, async (staging) => {
      await mkdir(join(staging, 'files'), { recursive: true });
      await copySnapshot(src, manifest, join(staging, 'files'));
      await writeManifest(staging, remapped);
    });
    if (!newest || cmp(remapped.createdAt, newest.createdAt) > 0) newest = remapped;
  }
  if (newest) await writeLatestPointer(join(dstRoot, 'runs'), newest);
}
export async function removeConversationOutputs(i: fs.ConvId): Promise<void> {
  await fs.rmQuiet(await outPath(i, convSegs(i), 'conversationId'));
}
