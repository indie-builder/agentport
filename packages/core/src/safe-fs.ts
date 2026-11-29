import type { Stats } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { hasErrorCode } from '@agentport/shared';
import { fail, invalidInput } from './errors.js';

const READ_CHUNK_BYTES = 64 * 1024;
const enoentNull = <T>(p: Promise<T>): Promise<T | null> =>
  p.catch((e: unknown) => (hasErrorCode(e, 'ENOENT') ? null : Promise.reject(e)));
const insideRoot = (actual: string, physicalRoot: string) =>
  actual === physicalRoot || actual.startsWith(`${physicalRoot}${sep}`);

export const sdkSessionsRoot = (dir: string, slug: string) => join(dir, slug, 'sdk-sessions');
export const sessionSandboxesRoot = (dir: string, slug: string) =>
  join(dir, slug, 'session-sandboxes');
export const sdkSessionDir = (dir: string, slug: string, convId: string) =>
  join(sdkSessionsRoot(dir, slug), convId);
export const sessionSandboxDir = (dir: string, slug: string, convId: string) =>
  join(sessionSandboxesRoot(dir, slug), convId);

export const knowledgeBlobsRoot = (kDir: string) => join(kDir, 'blobs');
export const knowledgeBlobPath = (kDir: string, sha: string) =>
  join(kDir, 'blobs', sha.slice(0, 2), sha);
export const knowledgeDocsRoot = (kDir: string) => join(kDir, 'docs');
export const knowledgeDocumentDir = (kDir: string, docId: string) => join(kDir, 'docs', docId);
export const knowledgeVersionDir = (kDir: string, docId: string, verId: string) =>
  join(kDir, 'docs', docId, verId);
export const knowledgeVersionMarkdownPath = (kDir: string, docId: string, verId: string) =>
  join(knowledgeVersionDir(kDir, docId, verId), 'markdown.md');
export const knowledgeVersionImagesDir = (kDir: string, docId: string, verId: string) =>
  join(knowledgeVersionDir(kDir, docId, verId), 'images');
export const knowledgeVersionImagePath = (
  kDir: string,
  docId: string,
  verId: string,
  name: string,
) => join(knowledgeVersionImagesDir(kDir, docId, verId), name);

export async function writeKnowledgeBlob(
  knowledgeDir: string,
  sha: string,
  data: Uint8Array,
): Promise<void> {
  const target = knowledgeBlobPath(knowledgeDir, sha);
  await mkdir(dirname(target), { recursive: true });
  await writeFileAtomic(target, data, { tempPath: `${target}.tmp-${crypto.randomUUID()}` });
}
export async function ensureKnowledgeBlob(
  knowledgeDir: string,
  sha: string,
  data: Uint8Array,
): Promise<void> {
  if ((await enoentNull(stat(knowledgeBlobPath(knowledgeDir, sha)))) === null)
    await writeKnowledgeBlob(knowledgeDir, sha, data);
}

export interface SafePathMessages {
  missingRoot: string;
  link: string;
  outside: string;
}
export interface SafeFileMessages {
  missing: string;
  notRegular: string;
  hardlink: string;
  tooLarge?: string;
}

export const lstatOrNull = (path: string): Promise<Stats | null> => enoentNull(lstat(path));
export const removeQuietly = (path: string) => rm(path, { recursive: true, force: true });

export function assertRegularFileInfo(
  info: Stats,
  errorPath: string,
  messages: Pick<SafeFileMessages, 'notRegular' | 'hardlink'>,
) {
  if (info.isSymbolicLink() || !info.isFile()) invalidInput(messages.notRegular, errorPath);
  if (info.nlink !== 1) invalidInput(messages.hardlink, errorPath);
}

export const resolvePhysicalRoot = (root: string, missingRoot: string, label: string) =>
  realpath(resolve(root)).catch((e: unknown) =>
    hasErrorCode(e, 'ENOENT')
      ? fail('NOT_FOUND', missingRoot, { path: `/${label}` })
      : Promise.reject(e),
  );

export async function resolveTrustedPath(options: {
  root: string;
  segments: readonly string[];
  label: string;
  messages: SafePathMessages;
  physicalRoot?: string;
}) {
  const logicalRoot = resolve(options.root);
  const physicalRoot =
    options.physicalRoot ??
    (await resolvePhysicalRoot(options.root, options.messages.missingRoot, options.label));
  let physical = physicalRoot;
  for (const segment of options.segments) {
    physical = join(physical, segment);
    const info = await lstatOrNull(physical);
    if (info === null) break;
    if (info.isSymbolicLink()) invalidInput(options.messages.link, `/${options.label}`);
    if (!insideRoot(await realpath(physical), physicalRoot))
      invalidInput(options.messages.outside, `/${options.label}`);
  }
  return join(options.physicalRoot ?? logicalRoot, ...options.segments);
}

export async function existingSafeDirectory(root: string, segments: readonly string[]) {
  const logicalRoot = resolve(root);
  const physicalRoot = await enoentNull(realpath(logicalRoot));
  if (physicalRoot === null) return null;
  let physical = physicalRoot;
  for (const segment of segments) {
    physical = join(physical, segment);
    const info = await lstatOrNull(physical);
    if (info === null || info.isSymbolicLink() || !info.isDirectory()) return null;
    const actual = await enoentNull(realpath(physical));
    if (actual === null || !insideRoot(actual, physicalRoot)) return null;
  }
  return join(logicalRoot, ...segments);
}

export async function prepareSafeDirectory(options: {
  root: string;
  segments: readonly string[];
  label: string;
  mode: number;
  messages: SafePathMessages;
}) {
  const logicalRoot = resolve(options.root);
  await mkdir(logicalRoot, { recursive: true, mode: options.mode });
  await resolveTrustedPath(options);
  const dir = join(logicalRoot, ...options.segments);
  await mkdir(dir, { recursive: true, mode: options.mode });
  await chmod(join(logicalRoot, ...options.segments.slice(0, -1)), options.mode);
  await chmod(dir, options.mode);
  await resolveTrustedPath(options);
  return dir;
}

export async function readRegularFile(
  full: string,
  errorPath: string,
  messages: SafeFileMessages,
  maxBytes?: number,
): Promise<Buffer> {
  const info = await lstatOrNull(full);
  if (info === null) fail('NOT_FOUND', messages.missing, { path: errorPath });
  assertRegularFileInfo(info, errorPath, messages);
  if (maxBytes === undefined) return readFile(full);
  const tooLarge = messages.tooLarge ?? messages.notRegular;
  if (info.size > maxBytes) invalidInput(tooLarge, errorPath);
  const handle = await open(full, 'r');
  try {
    const opened = await handle.stat();
    if (opened.size > maxBytes) invalidInput(tooLarge, errorPath);
    const chunks: Buffer[] = [];
    let offset = 0;
    while (offset <= maxBytes) {
      const chunk = Buffer.alloc(Math.min(READ_CHUNK_BYTES, maxBytes + 1 - offset));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
      if (bytesRead === 0) break;
      chunks.push(chunk.subarray(0, bytesRead));
      offset += bytesRead;
    }
    if (offset > maxBytes) invalidInput(tooLarge, errorPath);
    return Buffer.concat(chunks);
  } finally {
    await handle.close();
  }
}

export async function writeFileAtomic(
  target: string,
  data: string | Uint8Array,
  options?: { mode?: number; tempPath?: string },
) {
  const temp = options?.tempPath ?? join(dirname(target), `.tmp-${crypto.randomUUID()}`);
  try {
    await writeFile(temp, data, {
      flag: 'wx',
      ...(options?.mode !== undefined && { mode: options.mode }),
    });
    if (options?.mode !== undefined) await chmod(temp, options.mode);
    await rename(temp, target);
  } finally {
    await rm(temp, { force: true }).catch(() => undefined);
  }
}

export async function writeFilesAtomic(
  dir: string,
  files: ReadonlyArray<{ name: string; data: Uint8Array }>,
  mode = 0o600,
) {
  const written: string[] = [];
  const temps: string[] = [];
  try {
    for (const file of files) {
      const dest = join(dir, file.name);
      const temp = join(dir, `.tmp-${crypto.randomUUID()}`);
      temps.push(temp);
      await writeFile(temp, file.data, { flag: 'wx', mode });
      await rename(temp, dest);
      written.push(dest);
      await chmod(dest, mode);
    }
  } catch (error) {
    for (const path of [...temps, ...written]) await rm(path, { force: true });
    throw error;
  }
}

export async function withStagingDir<T>(
  parentDir: string,
  prefix: string,
  fn: (stagingDir: string) => Promise<T>,
): Promise<T> {
  const staging = join(parentDir, `.tmp-${prefix}-${crypto.randomUUID()}`);
  await mkdir(staging, { recursive: true });
  try {
    return await fn(staging);
  } catch (error) {
    await removeQuietly(staging);
    throw error;
  }
}
