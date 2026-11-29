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
  writeFile,
} from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { hasErrorCode } from '@agentport/shared';
import { fail } from './errors.js';
import { pathSegmentsProblem } from './path-segments.js';

const READ_CHUNK_BYTES = 64 * 1024;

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

export const lstatOrNull = (path: string): Promise<Stats | null> =>
  lstat(path).catch((error: unknown) => {
    if (hasErrorCode(error, 'ENOENT')) return null;
    throw error;
  });

export const removeQuietly = (path: string): Promise<void> =>
  rm(path, { recursive: true, force: true });

export function assertRegularFileInfo(
  info: Stats,
  errorPath: string,
  messages: Pick<SafeFileMessages, 'notRegular' | 'hardlink'>,
): void {
  if (info.isSymbolicLink() || !info.isFile())
    fail('INVALID_INPUT', messages.notRegular, { path: errorPath });
  if (info.nlink !== 1) fail('INVALID_INPUT', messages.hardlink, { path: errorPath });
}

export const resolvePhysicalRoot = (
  root: string,
  missingRoot: string,
  label: string,
): Promise<string> =>
  realpath(resolve(root)).catch((error: unknown) => {
    if (hasErrorCode(error, 'ENOENT')) return fail('NOT_FOUND', missingRoot, { path: `/${label}` });
    throw error;
  });

export async function resolveTrustedPath(options: {
  root: string;
  segments: readonly string[];
  label: string;
  messages: SafePathMessages;
  physicalRoot?: string;
}): Promise<string> {
  const logicalRoot = resolve(options.root);
  const physicalRoot =
    options.physicalRoot ??
    (await resolvePhysicalRoot(options.root, options.messages.missingRoot, options.label));
  const problem = await pathSegmentsProblem(physicalRoot, options.segments);
  if (problem === 'link')
    fail('INVALID_INPUT', options.messages.link, { path: `/${options.label}` });
  if (problem === 'outside')
    fail('INVALID_INPUT', options.messages.outside, { path: `/${options.label}` });
  return join(options.physicalRoot ?? logicalRoot, ...options.segments);
}

export async function existingSafeDirectory(
  root: string,
  segments: readonly string[],
): Promise<string | null> {
  const logicalRoot = resolve(root);
  const physicalRoot = await realpath(logicalRoot).catch((e: unknown) =>
    hasErrorCode(e, 'ENOENT') ? null : Promise.reject(e),
  );
  if (physicalRoot === null) return null;
  let physical = physicalRoot;
  for (const segment of segments) {
    physical = join(physical, segment);
    const info = await lstatOrNull(physical);
    if (info === null || info.isSymbolicLink() || !info.isDirectory()) return null;
    const actual = await realpath(physical).catch((e: unknown) =>
      hasErrorCode(e, 'ENOENT') ? null : Promise.reject(e),
    );
    if (actual === null || (actual !== physicalRoot && !actual.startsWith(`${physicalRoot}${sep}`)))
      return null;
  }
  return join(logicalRoot, ...segments);
}

export async function prepareSafeDirectory(options: {
  root: string;
  segments: readonly string[];
  label: string;
  mode: number;
  messages: SafePathMessages;
}): Promise<string> {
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
  if (info.size > maxBytes) fail('INVALID_INPUT', tooLarge, { path: errorPath });
  const handle = await open(full, 'r');
  try {
    const opened = await handle.stat();
    if (opened.size > maxBytes) fail('INVALID_INPUT', tooLarge, { path: errorPath });
    const chunks: Buffer[] = [];
    let offset = 0;
    while (offset <= maxBytes) {
      const chunk = Buffer.alloc(Math.min(READ_CHUNK_BYTES, maxBytes + 1 - offset));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
      if (bytesRead === 0) break;
      chunks.push(chunk.subarray(0, bytesRead));
      offset += bytesRead;
    }
    if (offset > maxBytes) fail('INVALID_INPUT', tooLarge, { path: errorPath });
    return Buffer.concat(chunks);
  } finally {
    await handle.close();
  }
}

export async function writeFileAtomic(
  target: string,
  data: string | Uint8Array,
  options?: { mode?: number; tempPath?: string },
): Promise<void> {
  const temp = options?.tempPath ?? join(dirname(target), `.tmp-${crypto.randomUUID()}`);
  try {
    await writeFile(temp, data, {
      flag: 'wx',
      ...(options?.mode === undefined ? {} : { mode: options.mode }),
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
): Promise<void> {
  const written: string[] = [];
  const temps: string[] = [];
  try {
    for (const file of files) {
      const destination = join(dir, file.name);
      const temp = join(dir, `.tmp-${crypto.randomUUID()}`);
      temps.push(temp);
      await writeFile(temp, file.data, { flag: 'wx', mode });
      await rename(temp, destination);
      written.push(destination);
      await chmod(destination, mode);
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
