import type { Stats } from 'node:fs';
import { chmod, lstat, mkdir, open, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, extname, join, resolve, sep } from 'node:path';

import { type AttachmentMimeType, hasErrorCode, PERSONAL_MEMORY_FILENAME } from '@agentport/shared';
import * as Bun from 'bun';

import { fail } from './errors.js';
import { sha256Hex } from './runtime.js';
import { WORKSPACE_DIR_MODE, WORKSPACE_FILE_MODE } from './workspace-input.js';

export type ConvId = { root: string; slug: string; conversationId: string };
type FsDomain = 'output' | 'attachment';

const DOMAIN_ERRS: Record<
  FsDomain,
  {
    missingRoot: string;
    link: string;
    outside: string;
    missing: string;
    notReg: string;
    hardlink: string;
  }
> = {
  output: {
    missingRoot: '产出根目录不存在',
    link: '产出路径不能经过符号链接',
    outside: '产出路径不能经过符号链接',
    missing: '产出文件不存在',
    notReg: '产出文件不是普通文件',
    hardlink: '产出文件不允许硬链接',
  },
  attachment: {
    missingRoot: '工作区根目录不存在',
    link: '附件路径不能经过符号链接',
    outside: '附件路径越界',
    missing: '附件不存在，可能已被删除',
    notReg: '附件文件不是普通文件',
    hardlink: '附件文件不允许硬链接',
  },
};

export const lstatOrNull = (p: string): Promise<Stats | null> =>
  lstat(p).catch((e: unknown) => (hasErrorCode(e, 'ENOENT') ? null : Promise.reject(e)));
const statOrNull = (p: string): Promise<Stats | null> =>
  stat(p).catch((e: unknown) => (hasErrorCode(e, 'ENOENT') ? null : Promise.reject(e)));
export const rmQuiet = (p: string) => rm(p, { recursive: true, force: true });
export const OUTPUT_FILE_TOO_BIG_MSG = '产出文件超过单文件上限';

export function domainErrorMessage(domain: FsDomain, kind: keyof (typeof DOMAIN_ERRS)[FsDomain]): string {
  return DOMAIN_ERRS[domain][kind];
}

export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (let idx = next++; idx < items.length; idx = next++) {
      out[idx] = await fn(items[idx] as T, idx);
    }
  });
  await Promise.all(workers);
  return out;
}

async function segmentsProblem(physRoot: string, segs: readonly string[]): Promise<'link' | 'outside' | null> {
  let phys = physRoot;
  for (const s of segs) {
    phys = join(phys, s);
    const info = await lstatOrNull(phys);
    if (!info) break;
    if (info.isSymbolicLink()) return 'link';
    const actual = await realpath(phys);
    if (actual !== physRoot && !actual.startsWith(`${physRoot}${sep}`)) return 'outside';
  }
  return null;
}

export async function physicalRootOf(root: string, domain: FsDomain, label: string): Promise<string> {
  return realpath(resolve(root)).catch((e: unknown) =>
    hasErrorCode(e, 'ENOENT')
      ? fail('NOT_FOUND', DOMAIN_ERRS[domain].missingRoot, { path: `/${label}` })
      : Promise.reject(e),
  );
}

export async function trustedPath(
  root: string,
  segs: readonly string[],
  domain: FsDomain,
  label: string,
  physRoot?: string,
): Promise<string> {
  const logical = resolve(root);
  const phys = physRoot ?? (await physicalRootOf(root, domain, label));
  const problem = await segmentsProblem(phys, segs);
  if (problem) {
    fail('INVALID_INPUT', problem === 'link' ? DOMAIN_ERRS[domain].link : DOMAIN_ERRS[domain].outside, {
      path: `/${label}`,
    });
  }
  return join(physRoot ?? logical, ...segs);
}

export async function assertRegularFile(
  full: string,
  domain: FsDomain,
  path: string,
  missingMsg?: string,
): Promise<Stats> {
  const e = DOMAIN_ERRS[domain];
  const info = await lstatOrNull(full);
  if (!info) fail('NOT_FOUND', missingMsg ?? e.missing, { path: `/${path}` });
  if (info.isSymbolicLink() || !info.isFile()) fail('INVALID_INPUT', e.notReg, { path: `/${path}` });
  if (info.nlink !== 1) fail('INVALID_INPUT', e.hardlink, { path: `/${path}` });
  return info;
}

export async function readBoundedRegularFile(
  full: string,
  domain: FsDomain,
  path: string,
  maxBytes?: number,
): Promise<Buffer> {
  const info = await assertRegularFile(full, domain, path);
  const tooBig = () => fail('INVALID_INPUT', OUTPUT_FILE_TOO_BIG_MSG, { path: `/${path}` });
  if (maxBytes !== undefined && info.size > maxBytes) tooBig();
  if (maxBytes === undefined) return readFile(full);
  const handle = await open(full, 'r');
  try {
    const statSize = (await handle.stat()).size;
    if (statSize > maxBytes) tooBig();
    const chunkCap = Math.min(maxBytes + 1, Math.max(64 * 1024, statSize + 1));
    const chunks: Buffer[] = [];
    let off = 0;
    while (off <= maxBytes) {
      const want = Math.min(chunkCap, maxBytes + 1 - off);
      const buf = Buffer.allocUnsafe(want);
      const { bytesRead } = await handle.read(buf, 0, want, off);
      if (bytesRead === 0) break;
      chunks.push(buf.subarray(0, bytesRead));
      off += bytesRead;
    }
    if (off > maxBytes) tooBig();
    return chunks.length === 1 ? (chunks[0] ?? Buffer.alloc(0)) : Buffer.concat(chunks);
  } finally {
    await handle.close();
  }
}

export async function hashBoundedRegularFile(
  full: string,
  domain: FsDomain,
  path: string,
  maxBytes: number,
): Promise<{ sha256: string; size: number }> {
  const info = await assertRegularFile(full, domain, path);
  const tooBig = () => fail('INVALID_INPUT', OUTPUT_FILE_TOO_BIG_MSG, { path: `/${path}` });
  if (info.size > maxBytes) tooBig();
  const handle = await open(full, 'r');
  try {
    const statSize = (await handle.stat()).size;
    if (statSize > maxBytes) tooBig();
    const buf = Buffer.allocUnsafe(Math.min(256 * 1024, maxBytes + 1));
    const hasher = new Bun.CryptoHasher('sha256');
    let off = 0;
    while (off <= maxBytes) {
      const want = Math.min(buf.length, maxBytes + 1 - off);
      const { bytesRead } = await handle.read(buf, 0, want, off);
      if (bytesRead === 0) break;
      off += bytesRead;
      if (off > maxBytes) tooBig();
      hasher.update(buf.subarray(0, bytesRead));
    }
    return { sha256: hasher.digest('hex'), size: off };
  } finally {
    await handle.close();
  }
}

export async function withStagingDir(
  parentDir: string,
  tag: string,
  targetDir: string,
  build: (staging: string) => Promise<void>,
  opts?: { replaceMsg?: string; onError?: () => Promise<void> },
): Promise<void> {
  await mkdir(parentDir, { recursive: true });
  const staging = join(parentDir, `.tmp-${tag}-${crypto.randomUUID()}`);
  await mkdir(staging, { recursive: true });
  let prev: string | null = null;
  try {
    await build(staging);
    if (opts?.replaceMsg) {
      const existing = await lstatOrNull(targetDir);
      if (existing) {
        if (existing.isSymbolicLink() || !existing.isDirectory()) {
          fail('INVALID_INPUT', opts.replaceMsg, { path: `/${tag}` });
        }
        prev = join(parentDir, `.tmp-${tag}-${crypto.randomUUID()}`);
        await rename(targetDir, prev);
      }
    }
    try {
      await rename(staging, targetDir);
    } catch (err) {
      if (prev) await rename(prev, targetDir);
      throw err;
    }
  } catch (err) {
    await rmQuiet(staging);
    if (opts?.onError) await opts.onError();
    throw err;
  }
  if (prev) await rmQuiet(prev);
}

export async function writeFileTree(baseDir: string, files: ReadonlyArray<{ path: string; data: Buffer }>) {
  if (files.length === 0) return;
  const dirs = new Set<string>();
  for (const f of files) {
    const dir = dirname(join(baseDir, ...f.path.split('/')));
    if (dir !== baseDir) dirs.add(dir);
  }
  await Promise.all([...dirs].map((d) => mkdir(d, { recursive: true })));
  await mapLimit(files, 8, async (f) => {
    await Bun.write(join(baseDir, ...f.path.split('/')), f.data);
  });
}

async function ensureRealDir(dir: string, mode: number, prefix: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode });
  const info = await lstat(dir);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`${prefix} must be a real directory: ${dir}`);
  await chmod(dir, mode);
}

async function atomicWriteFile(
  target: string,
  data: string | Uint8Array,
  opts?: { mode?: number; tempPath?: string; exclusive?: boolean },
): Promise<void> {
  const temp = opts?.tempPath ?? `${target}.tmp-${crypto.randomUUID()}`;
  try {
    if (opts?.exclusive) await writeFile(temp, data, { flag: 'wx', ...(opts.mode ? { mode: opts.mode } : {}) });
    else await Bun.write(temp, data);
    if (opts?.mode !== undefined) await chmod(temp, opts.mode);
    await rename(temp, target);
  } finally {
    await rm(temp, { force: true }).catch(() => undefined);
  }
}

const MIME_PAIRS =
  'md=text/markdown,markdown=text/markdown,txt=text/plain,log=text/plain,csv=text/csv,tsv=text/tab-separated-values,json=application/json,jsonl=application/x-ndjson,html=text/html,htm=text/html,svg=image/svg+xml,xml=application/xml,yaml=application/yaml,yml=application/yaml,pdf=application/pdf,png=image/png,jpg=image/jpeg,jpeg=image/jpeg,gif=image/gif,webp=image/webp,avif=image/avif,bmp=image/bmp,tif=image/tiff,tiff=image/tiff,doc=application/msword,docx=application/vnd.openxmlformats-officedocument.wordprocessingml.document,xls=application/vnd.ms-excel,xlsx=application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,ppt=application/vnd.ms-powerpoint,pptx=application/vnd.openxmlformats-officedocument.presentationml.presentation,odt=application/vnd.oasis.opendocument.text,ods=application/vnd.oasis.opendocument.spreadsheet,odp=application/vnd.oasis.opendocument.presentation,zip=application/zip';
const MEDIA_TYPES = new Map(MIME_PAIRS.split(',').map((p) => p.split('=') as [string, string]));
export const mediaTypeOf = (p: string): string =>
  MEDIA_TYPES.get(extname(p).slice(1).toLowerCase()) ?? 'application/octet-stream';

export function validateAttachmentMagic(mime: AttachmentMimeType, data: Buffer): string | null {
  const hex = (sig: number[]) => data.length >= sig.length && sig.every((b, i) => data[i] === b);
  const str = (a: number, b: number) => data.subarray(a, b).toString('latin1');
  if (mime === 'image/png')
    return hex([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) ? null : '不是有效的 PNG 图片，请确认文件未损坏';
  if (mime === 'image/jpeg') return hex([0xff, 0xd8, 0xff]) ? null : '不是有效的 JPEG 图片，请确认文件未损坏';
  if (mime === 'image/gif')
    return str(0, 6) === 'GIF87a' || str(0, 6) === 'GIF89a' ? null : '不是有效的 GIF 图片，请确认文件未损坏';
  if (mime === 'image/webp')
    return data.length >= 12 && str(0, 4) === 'RIFF' && str(8, 12) === 'WEBP'
      ? null
      : '不是有效的 WebP 图片，请确认文件未损坏';
  if (mime === 'application/pdf') return str(0, 5) === '%PDF-' ? null : '不是有效的 PDF 文件，请确认文件未损坏';
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    return '不是有效的 UTF-8 文本，请另存为 UTF-8 后重试';
  }
  return data.includes(0) ? '含二进制内容，不能用作文本附件' : null;
}

export const personalMemoryDir = (root: string, businessId: string): string =>
  join(root, '_users', sha256Hex(businessId));
export const personalMemoryPath = (root: string, businessId: string): string =>
  join(personalMemoryDir(root, businessId), PERSONAL_MEMORY_FILENAME);

export async function writePersonalMemoryProjection(root: string, businessId: string, content: string): Promise<void> {
  const dir = personalMemoryDir(root, businessId);
  await ensureRealDir(join(dir, '..'), WORKSPACE_DIR_MODE, 'Personal memory root');
  await ensureRealDir(dir, WORKSPACE_DIR_MODE, 'Personal memory path');
  const file = personalMemoryPath(root, businessId);
  const existing = await lstatOrNull(file);
  if (existing && (existing.isSymbolicLink() || !existing.isFile() || existing.nlink !== 1)) {
    throw new Error(`Personal memory file must be a regular file without links: ${file}`);
  }
  const tempPath = join(dir, `.${PERSONAL_MEMORY_FILENAME}.${crypto.getRandomValues(new Uint8Array(8)).toHex()}.tmp`);
  await atomicWriteFile(file, content, { mode: WORKSPACE_FILE_MODE, tempPath, exclusive: true });
}

export const knowledgeBlobsRoot = (d: string) => join(d, 'blobs');
export const knowledgeBlobPath = (d: string, sha: string) => join(knowledgeBlobsRoot(d), sha.slice(0, 2), sha);
export const knowledgeDocsRoot = (d: string) => join(d, 'docs');
export const knowledgeDocumentDir = (d: string, doc: string) => join(knowledgeDocsRoot(d), doc);
export const knowledgeVersionDir = (d: string, doc: string, ver: string) => join(knowledgeDocumentDir(d, doc), ver);
export const knowledgeVersionMarkdownPath = (d: string, doc: string, ver: string) =>
  join(knowledgeVersionDir(d, doc, ver), 'markdown.md');
export const knowledgeVersionImagesDir = (d: string, doc: string, ver: string) =>
  join(knowledgeVersionDir(d, doc, ver), 'images');
export const knowledgeVersionImagePath = (d: string, doc: string, ver: string, name: string) =>
  join(knowledgeVersionImagesDir(d, doc, ver), name);

export async function writeKnowledgeBlob(dir: string, sha: string, data: Uint8Array): Promise<void> {
  const target = knowledgeBlobPath(dir, sha);
  await mkdir(dirname(target), { recursive: true });
  await atomicWriteFile(target, data);
}
export async function ensureKnowledgeBlob(dir: string, sha: string, data: Uint8Array): Promise<void> {
  if (!(await statOrNull(knowledgeBlobPath(dir, sha)))) await writeKnowledgeBlob(dir, sha, data);
}
