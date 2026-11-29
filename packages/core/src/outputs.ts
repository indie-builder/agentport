import { mkdir, opendir, readdir, rename, rm } from 'node:fs/promises';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import * as s from '@agentport/shared';
import * as Bun from 'bun';
import { z } from 'zod';
import {
  AGENT_DIR_SLUG_INVALID_MESSAGE,
  fail,
  INVALID_CURSOR_MESSAGE,
  invalidInput,
} from './errors.js';
import { sha256Hex } from './mcp-json.js';
import {
  assertRegularFileInfo,
  lstatOrNull,
  readRegularFile,
  removeQuietly,
  resolvePhysicalRoot,
  resolveTrustedPath,
  type SafeFileMessages,
  type SafePathMessages,
  withStagingDir,
} from './safe-fs.js';

const [RUNS, DRAFTS, FILES, MANIFEST] = ['runs', 'drafts', 'files', 'manifest.json'];
const [LINK_MSG, ROOT_MSG] = ['产出路径不能经过符号链接', '产出根目录不存在'];
const PATH_MSG: SafePathMessages = { missingRoot: ROOT_MSG, link: LINK_MSG, outside: LINK_MSG };
const FILE_MSG: SafeFileMessages = {
  missing: '产出文件不存在',
  notRegular: '产出文件不是普通文件',
  hardlink: '产出文件不允许硬链接',
  tooLarge: '产出文件超过单文件上限',
};
const OXML = 'application/vnd.openxmlformats-officedocument';
const ODF = 'application/vnd.oasis.opendocument';
const MEDIA_TYPES = Object.fromEntries(
  (
    'md,markdown=text/markdown txt,log=text/plain csv=text/csv tsv=text/tab-separated-values ' +
    'json=application/json jsonl=application/x-ndjson html,htm=text/html svg=image/svg+xml ' +
    'xml=application/xml yaml,yml=application/yaml pdf=application/pdf png=image/png ' +
    'jpg,jpeg=image/jpeg gif=image/gif webp=image/webp avif=image/avif bmp=image/bmp ' +
    'tif,tiff=image/tiff doc=application/msword zip=application/zip xls=application/vnd.ms-excel ' +
    `ppt=application/vnd.ms-powerpoint docx=${OXML}.wordprocessingml.document ` +
    `xlsx=${OXML}.spreadsheetml.sheet pptx=${OXML}.presentationml.presentation ` +
    `odt=${ODF}.text ods=${ODF}.spreadsheet odp=${ODF}.presentation`
  )
    .split(' ')
    .flatMap((pair) => {
      const [exts = '', mime = ''] = pair.split('=');
      return exts.split(',').map((ext) => [ext, mime] as const);
    }),
);

type ConvId = { root: string; slug: string; conversationId: string };
type DraftId = ConvId & { runId: string };
const [MAX_FILES, MAX_ENTRIES, MAX_FILE_BYTES, MAX_TOTAL_BYTES, MAX_DEPTH] = [
  2_000,
  20_000,
  32 * 1024 * 1024,
  256 * 1024 * 1024,
  16,
];

const mediaTypeOf = (p: string) =>
  MEDIA_TYPES[extname(p).slice(1).toLowerCase()] ?? 'application/octet-stream';
const ownerId = (v: string, field: string) =>
  s.outputOwnerIdSchema.safeParse(v).success
    ? v
    : invalidInput(`${field} 不能用作产出目录名`, `/${field}`);
const runIdOf = (v: string) => ownerId(v, 'runId');
const isNotFound = (e: unknown) => e instanceof Error && 'code' in e && e.code === 'NOT_FOUND';
function notFoundAt(msg: string, path: string): never {
  fail('NOT_FOUND', msg, { path });
}
const cmp = (a: string, b: string) => (a === b ? 0 : a < b ? -1 : 1);
function convSegs(id: { slug: string; conversationId: string }) {
  if (!s.slugSchema.safeParse(id.slug).success)
    invalidInput(AGENT_DIR_SLUG_INVALID_MESSAGE, '/slug');
  ownerId(id.conversationId, 'conversationId');
  return [id.slug, 'conversation-outputs', id.conversationId];
}
function safePath(v: string) {
  const r = s.outputPathSchema.safeParse(v);
  return r.success ? r.data : invalidInput('产出路径必须是不逃逸的安全相对路径', '/path');
}
const fileOf = (m: s.OutputManifest, f: s.OutputManifest['files'][number]): s.OutputFile => ({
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
const tPath = (id: ConvId, segments: readonly string[], label: string, physicalRoot?: string) =>
  resolveTrustedPath({
    root: id.root,
    segments,
    label,
    messages: PATH_MSG,
    ...(physicalRoot !== undefined && { physicalRoot }),
  });
const cPath = (id: ConvId, rest: readonly string[], label: string, phys?: string) =>
  tPath(id, [...convSegs(id), ...rest], label, phys);
async function readOut(id: ConvId, full: string, path: string, maxBytes?: number) {
  await tPath(id, relative(resolve(id.root), full).split(sep), path);
  return readRegularFile(full, `/${path}`, FILE_MSG, maxBytes);
}
async function assertDraft(dir: string, runId: string) {
  const info = await lstatOrNull(dir);
  if (info === null) return false;
  if (info.isSymbolicLink() || !info.isDirectory()) invalidInput('产出草稿目录非法', `/${runId}`);
  return true;
}

async function loadManifest(id: ConvId, runId: string, physicalRoot?: string) {
  const full = await cPath(id, [RUNS, runIdOf(runId), MANIFEST], MANIFEST, physicalRoot);
  const info = await lstatOrNull(full);
  if (info === null) return null;
  assertRegularFileInfo(info, `/${MANIFEST}`, FILE_MSG);
  const bytes = await Bun.file(full)
    .bytes()
    .catch((e: unknown) =>
      s.hasErrorCode(e, 'ENOENT')
        ? notFoundAt(FILE_MSG.missing, `/${MANIFEST}`)
        : Promise.reject(e),
    );
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes));
  } catch {
    fail('INTERNAL_ERROR', '产出快照索引损坏，拒绝读取', { path: `/${runId}/${MANIFEST}` });
  }
  const parsed = s.outputManifestSchema.safeParse(json);
  if (!parsed.success || parsed.data.runId !== runId)
    fail('INTERNAL_ERROR', '产出快照索引损坏，拒绝读取', { path: `/${runId}/${MANIFEST}` });
  return parsed.data;
}

async function publishedVersions(id: ConvId) {
  const physicalRoot = await resolvePhysicalRoot(id.root, ROOT_MSG, RUNS);
  const runsDir = await cPath(id, [RUNS], RUNS, physicalRoot);
  const entries = await readdir(runsDir, { withFileTypes: true }).catch((e: unknown) =>
    s.hasErrorCode(e, 'ENOENT') ? [] : Promise.reject(e),
  );
  const versions: Array<{ runId: string; manifest: s.OutputManifest }> = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    if (entry.isSymbolicLink()) invalidInput(LINK_MSG, `/${entry.name}`);
    if (!entry.isDirectory()) continue;
    const manifest = await loadManifest(id, entry.name, physicalRoot);
    if (manifest !== null) versions.push({ runId: entry.name, manifest });
  }
  return versions.sort(
    (a, b) => cmp(b.manifest.createdAt, a.manifest.createdAt) || cmp(b.runId, a.runId),
  );
}

async function writeStagingFiles(
  dir: string,
  files: ReadonlyArray<{ path: string; data: Uint8Array }>,
  resolveDest?: (relPath: string) => Promise<string>,
) {
  for (const file of files) {
    const dest = resolveDest ? await resolveDest(file.path) : join(dir, ...file.path.split('/'));
    await mkdir(dirname(dest), { recursive: true });
    await Bun.write(dest, file.data);
  }
}

async function copyRunFiles(
  srcId: ConvId,
  runId: string,
  files: s.OutputManifest['files'],
  targetDir: string,
) {
  const convDir = join(resolve(srcId.root), ...convSegs(srcId));
  const relTarget = relative(resolve(srcId.root), targetDir).split(sep);
  const loaded = await Promise.all(
    files.map(async (f) => ({
      path: f.path,
      data: await readOut(srcId, join(convDir, RUNS, runId, FILES, ...f.path.split('/')), f.path),
    })),
  );
  await writeStagingFiles(targetDir, loaded, (rel) =>
    tPath(srcId, [...relTarget, ...rel.split('/')], rel),
  );
}

const cursorSchema = z.object({
  createdAt: z.string().min(1),
  runId: z.string().min(1),
  path: s.outputPathSchema,
});
type Cursor = z.infer<typeof cursorSchema>;
const encodeCursor = (i: s.OutputFile) =>
  Buffer.from(JSON.stringify({ createdAt: i.createdAt, runId: i.runId, path: i.path })).toString(
    'base64url',
  );
function decodeCursor(value: string): Cursor {
  try {
    const parsed = cursorSchema.safeParse(
      JSON.parse(Buffer.from(value, 'base64url').toString('utf8')),
    );
    if (parsed.success) return parsed.data;
  } catch {}
  invalidInput(INVALID_CURSOR_MESSAGE, '/cursor');
}
const afterCursor = (item: s.OutputFile, c: Cursor) =>
  item.createdAt !== c.createdAt
    ? cmp(item.createdAt, c.createdAt) < 0
    : item.runId !== c.runId
      ? cmp(item.runId, c.runId) < 0
      : cmp(item.path, c.path) > 0;

export async function outputMessageAnchors(identity: ConvId): Promise<string[]> {
  const ids = new Set<string>();
  for (const { manifest } of await publishedVersions(identity)) {
    ids.add(manifest.userMessageId);
    ids.add(manifest.afterMessageId);
  }
  return [...ids];
}

export async function listOutputFiles(
  input: ConvId & { limit: number; before?: string; runId?: string },
): Promise<s.OutputList> {
  if (!Number.isInteger(input.limit) || input.limit < 1)
    invalidInput('limit 必须是正整数', '/limit');
  const cursor = input.before === undefined ? null : decodeCursor(input.before);
  let cursorFound = cursor === null;
  const items: s.OutputFile[] = [];
  for (const { manifest } of await publishedVersions(input)) {
    if (input.runId !== undefined && manifest.runId !== input.runId) continue;
    for (const item of manifest.files
      .filter((f) => f.changed)
      .map((f) => fileOf(manifest, f))
      .sort((a, b) => cmp(a.path, b.path))) {
      if (cursor !== null) {
        if (
          item.createdAt === cursor.createdAt &&
          item.runId === cursor.runId &&
          item.path === cursor.path
        ) {
          cursorFound = true;
          continue;
        }
        if (!afterCursor(item, cursor)) continue;
      }
      items.push(item);
    }
  }
  if (!cursorFound) invalidInput(INVALID_CURSOR_MESSAGE, '/cursor');
  const page = items.slice(0, input.limit);
  const last = page.at(-1);
  return {
    items: page,
    nextCursor: last !== undefined && items.length > page.length ? encodeCursor(last) : null,
  };
}

export async function readOutputFile(
  input: ConvId & { runId: string; path: string },
): Promise<{ file: s.OutputFile; data: Buffer }> {
  const convRoot = await cPath(input, [], 'conversationId');
  const runId = runIdOf(input.runId);
  const path = safePath(input.path);
  const manifest = await loadManifest(input, runId);
  if (manifest === null) notFoundAt('产出快照不存在', `/${runId}`);
  const entry = manifest.files.find((f) => f.path === path);
  if (entry === undefined) notFoundAt(FILE_MSG.missing, `/${path}`);
  return {
    file: fileOf(manifest, entry),
    data: await readOut(input, join(convRoot, RUNS, runId, FILES, ...path.split('/')), path),
  };
}

async function draftEntries(
  id: ConvId,
  dir: string,
  budget: { files: number; entries: number; bytes: number },
  prefix = '',
  depth = 0,
): Promise<Array<{ path: string; data: Buffer }>> {
  const bump = (k: keyof typeof budget, delta: number, max: number, msg: string, path: string) => {
    budget[k] += delta;
    if (budget[k] > max) invalidInput(msg, path);
  };
  if (depth > MAX_DEPTH) invalidInput('产出目录层级过深', `/${prefix}`);
  await tPath(id, relative(resolve(id.root), dir).split(sep), 'draft');
  const reader = await opendir(dir);
  const files: Array<{ path: string; data: Buffer }> = [];
  try {
    for await (const entry of reader) {
      bump('entries', 1, MAX_ENTRIES, '产出目录项超过上限', `/${prefix}`);
      const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        files.push(...(await draftEntries(id, full, budget, path, depth + 1)));
        continue;
      }
      const safe = safePath(path);
      bump('files', 1, MAX_FILES, '产出文件数超过上限', `/${safe}`);
      const data = await readOut(
        id,
        full,
        safe,
        Math.min(MAX_FILE_BYTES, MAX_TOTAL_BYTES - budget.bytes),
      );
      bump('bytes', data.length, MAX_TOTAL_BYTES, '产出总字节超过上限', `/${safe}`);
      files.push({ path: safe, data });
    }
  } finally {
    await reader.close().catch((e: unknown) => {
      if (!s.hasErrorCode(e, 'ERR_DIR_CLOSED')) throw e;
    });
  }
  return files.sort((a, b) => cmp(a.path, b.path));
}

export async function setOutputDraftBlocked(input: DraftId, problem: string | null): Promise<void> {
  const path = await cPath(input, [DRAFTS, `${runIdOf(input.runId)}.blocked`], 'runId');
  if (problem === null) return void (await rm(path, { force: true }));
  await mkdir(dirname(path), { recursive: true });
  if ((await lstatOrNull(path)) !== null) await readOut(input, path, 'blocked');
  await Bun.write(path, problem);
}
export async function outputDraftBlockedReason(input: DraftId): Promise<string | null> {
  const p = await cPath(input, [DRAFTS, `${runIdOf(input.runId)}.blocked`], 'runId');
  return readOut(input, p, 'blocked')
    .then((d) => d.toString('utf8'))
    .catch((e: unknown) => (isNotFound(e) ? null : Promise.reject(e)));
}

export async function prepareOutputDraft(
  input: DraftId & { sourceRunId?: string; sourcePath?: string },
): Promise<string> {
  if (input.sourcePath !== undefined && input.sourceRunId === undefined)
    invalidInput('选择产出文件必须提供 sourceRunId', '/sourceRunId');
  const sourcePath = input.sourcePath === undefined ? undefined : safePath(input.sourcePath);
  if (input.sourceRunId !== undefined) runIdOf(input.sourceRunId);
  const convRoot = await cPath(input, [], 'conversationId');
  const runId = runIdOf(input.runId);
  const draftDir = await cPath(input, [DRAFTS, runId], runId);
  if (await assertDraft(draftDir, runId)) return draftDir;

  const latest = (await publishedVersions(input))[0]?.manifest ?? null;
  const source =
    input.sourceRunId === undefined ? latest : await loadManifest(input, input.sourceRunId);
  const baseline = latest ?? source;
  const initial = input.sourceRunId !== undefined && sourcePath === undefined ? source : baseline;
  if (input.sourceRunId !== undefined && source === null)
    notFoundAt('所选产出快照不存在', `/${input.sourceRunId}`);
  const baseFile = join(convRoot, DRAFTS, `${runId}.base`);
  await withStagingDir(join(convRoot, DRAFTS), runId, async (staging) => {
    try {
      if (initial !== null) await copyRunFiles(input, initial.runId, initial.files, staging);
      if (sourcePath !== undefined && source !== null) {
        const selected = await readOutputFile({ ...input, runId: source.runId, path: sourcePath });
        await writeStagingFiles(staging, [{ path: sourcePath, data: selected.data }]);
      }
      await Bun.write(await cPath(input, [DRAFTS, `${runId}.base`], runId), baseline?.runId ?? '');
      await rename(staging, draftDir);
    } catch (error) {
      await removeQuietly(baseFile);
      throw error;
    }
  });
  return draftDir;
}

export async function captureOutputDraft(input: DraftId & { sourceDir: string }): Promise<void> {
  const convRoot = await cPath(input, [], 'conversationId');
  const runId = runIdOf(input.runId);
  const draftDir = await cPath(input, [DRAFTS, runId], runId);
  const sourceDir = await tPath(
    input,
    relative(resolve(input.root), resolve(input.sourceDir)).split(sep),
    'sourceDir',
  );
  const sourceInfo = await lstatOrNull(sourceDir);
  if (sourceInfo === null) notFoundAt('产出挂载目录不存在', '/sourceDir');
  if (sourceInfo.isSymbolicLink() || !sourceInfo.isDirectory())
    invalidInput('产出挂载目录非法', '/sourceDir');
  const files = await draftEntries(input, sourceDir, { files: 0, entries: 0, bytes: 0 });
  const draftsDir = join(convRoot, DRAFTS);
  let previous: string | null = null;
  await withStagingDir(draftsDir, runId, async (staging) => {
    await writeStagingFiles(staging, files);
    if (await assertDraft(draftDir, runId)) {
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

export async function removeConversationOutputs(input: ConvId): Promise<void> {
  await removeQuietly(await cPath(input, [], 'conversationId'));
}

async function writeSnapshotDir(
  runsDir: string,
  runId: string,
  targetDir: string,
  manifest: s.OutputManifest,
  populateFiles: (filesDir: string) => Promise<void>,
) {
  await mkdir(runsDir, { recursive: true });
  await withStagingDir(runsDir, runId, async (staging) => {
    const filesDir = join(staging, FILES);
    await mkdir(filesDir, { recursive: true });
    await populateFiles(filesDir);
    await Bun.write(join(staging, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
    await rename(staging, targetDir);
  });
}

export async function publishOutputSnapshot(
  input: DraftId & { status: s.OutputStatus; userMessageId: string; afterMessageId: string },
): Promise<void> {
  const convRoot = await cPath(input, [], 'conversationId');
  const runId = runIdOf(input.runId);
  const draftDir = await cPath(input, [DRAFTS, runId], runId);
  if (!(await assertDraft(draftDir, runId))) return;
  const discard = () =>
    Promise.all([
      removeQuietly(join(convRoot, DRAFTS, runId)),
      removeQuietly(join(convRoot, DRAFTS, `${runId}.base`)),
    ]).then(() => undefined);
  const snapshotDir = await cPath(input, [RUNS, runId], runId);
  if ((await lstatOrNull(snapshotDir)) !== null) return discard();
  const basePath = await cPath(input, [DRAFTS, `${runId}.base`], runId);
  const baseRunId = (
    await readOut(input, basePath, `${runId}.base`).catch((e: unknown) =>
      isNotFound(e) ? Buffer.from('') : Promise.reject(e),
    )
  )
    .toString('utf8')
    .trim();
  const base = baseRunId === '' ? null : await loadManifest(input, baseRunId);
  const files = await draftEntries(input, draftDir, { files: 0, entries: 0, bytes: 0 });
  if (files.length === 0 && (base === null || base.files.length === 0)) return discard();
  const baseFiles = new Map(base?.files.map((f) => [f.path, f]) ?? []);
  const manifestFiles = files.map((file) => {
    const prev = baseFiles.get(file.path);
    const digest = sha256Hex(file.data);
    return {
      path: file.path,
      size: file.data.length,
      sha256: digest,
      mediaType: mediaTypeOf(file.path),
      changed: prev === undefined || prev.sha256 !== digest || prev.size !== file.data.length,
    };
  });
  if (
    base !== null &&
    base.files.length === manifestFiles.length &&
    manifestFiles.every((f) => baseFiles.get(f.path)?.sha256 === f.sha256)
  )
    return discard();
  const manifest = s.outputManifestSchema.parse({
    version: 1,
    runId,
    createdAt: new Date().toISOString(),
    status: input.status,
    userMessageId: input.userMessageId,
    afterMessageId: input.afterMessageId,
    files: manifestFiles,
  });
  await writeSnapshotDir(join(convRoot, RUNS), runId, snapshotDir, manifest, (dir) =>
    writeStagingFiles(dir, files),
  );
  await discard();
}

export async function copyConversationOutputs(input: {
  root: string;
  slug: string;
  sourceConversationId: string;
  targetConversationId: string;
  messageIds: Record<string, string>;
}): Promise<void> {
  const { root, slug, sourceConversationId, targetConversationId } = input;
  const sourceId = { root, slug, conversationId: sourceConversationId };
  const targetId = { root, slug, conversationId: targetConversationId };
  if (
    (await cPath(sourceId, [], 'sourceConversationId')) ===
    (await cPath(targetId, [], 'targetConversationId'))
  )
    return;
  const targetRoot = await cPath(targetId, [], 'targetConversationId');
  for (const { runId, manifest } of await publishedVersions(sourceId)) {
    const userMessageId = input.messageIds[manifest.userMessageId];
    const afterMessageId = input.messageIds[manifest.afterMessageId];
    if (userMessageId === undefined || afterMessageId === undefined) continue;
    const targetRun = await cPath(targetId, [RUNS, runId], runId);
    if ((await lstatOrNull(targetRun)) !== null) continue;
    await writeSnapshotDir(
      join(targetRoot, RUNS),
      runId,
      targetRun,
      s.outputManifestSchema.parse({ ...manifest, userMessageId, afterMessageId }),
      (dir) => copyRunFiles(sourceId, manifest.runId, manifest.files, dir),
    );
  }
}
