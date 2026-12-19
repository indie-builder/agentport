import { constants as fsConstants, type Stats } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, open, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, extname, join, resolve, sep } from 'node:path';

import { type AttachmentMimeType, hasErrorCode, PERSONAL_MEMORY_FILENAME } from '@agentport/shared';
import * as Bun from 'bun';
import { LRUCache } from 'lru-cache';

import { fail, invalidInput } from './errors.js';
import { createConcurrencyLimit, sha256Hex } from './runtime.js';
import { WORKSPACE_DIR_MODE, WORKSPACE_FILE_MODE } from './workspace-input.js';

export type ConvId = { root: string; slug: string; conversationId: string };
type FsDomain = 'output' | 'attachment';
const mkErrs = (p: string, missingRoot: string, outside: string, missing: string) => ({
  missingRoot,
  link: `${p}路径不能经过符号链接`,
  outside,
  missing,
  notReg: `${p}文件不是普通文件`,
  hardlink: `${p}文件不允许硬链接`,
});
const DOMAIN_ERRS = {
  output: mkErrs('产出', '产出根目录不存在', '产出路径不能经过符号链接', '产出文件不存在'),
  attachment: mkErrs('附件', '工作区根目录不存在', '附件路径越界', '附件不存在，可能已被删除'),
} as const;
const enoentNull = (e: unknown) => (hasErrorCode(e, 'ENOENT') ? null : Promise.reject(e));
export const lstatOrNull = (p: string): Promise<Stats | null> => lstat(p).catch(enoentNull);
export const rmQuiet = (p: string) => rm(p, { recursive: true, force: true });
export const OUTPUT_FILE_TOO_BIG_MSG = '产出文件超过单文件上限';
export const domainErrorMessage = (d: FsDomain, k: keyof (typeof DOMAIN_ERRS)[FsDomain]) => DOMAIN_ERRS[d][k];
export const mapLimit = <T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>) => {
  if (!items.length) return Promise.resolve<R[]>([]);
  const run = createConcurrencyLimit(limit);
  return Promise.all(items.map((item, idx) => run(() => fn(item, idx))));
};
export const isInsideRoot = (physRoot: string, actual: string) =>
  actual === physRoot || actual.startsWith(`${physRoot}${sep}`);
export const physicalRootOf = (root: string, domain: FsDomain, label: string): Promise<string> =>
  realpath(resolve(root)).catch((e: unknown) =>
    hasErrorCode(e, 'ENOENT')
      ? fail('NOT_FOUND', DOMAIN_ERRS[domain].missingRoot, { path: `/${label}` })
      : Promise.reject(e),
  );

export async function trustedPath(
  root: string,
  segs: readonly string[],
  domain: FsDomain,
  label: string,
  physRoot?: string,
) {
  const phys = physRoot ?? (await physicalRootOf(root, domain, label));
  const e = DOMAIN_ERRS[domain];
  let cur = phys;
  for (const s of segs) {
    cur = join(cur, s);
    const info = await lstatOrNull(cur);
    if (!info) break;
    if (info.isSymbolicLink()) invalidInput(e.link, `/${label}`);
    if (!isInsideRoot(phys, await realpath(cur))) invalidInput(e.outside, `/${label}`);
  }
  return join(physRoot ?? resolve(root), ...segs);
}
export async function assertTrustedDir(full: string, physRoot: string, domain: FsDomain, path: string) {
  const info = await lstatOrNull(full);
  if (!info) return;
  if (info.isSymbolicLink() || !info.isDirectory()) invalidInput(DOMAIN_ERRS[domain].link, `/${path}`);
  if (!isInsideRoot(physRoot, await realpath(full))) invalidInput(DOMAIN_ERRS[domain].outside, `/${path}`);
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
  if (info.isSymbolicLink() || !info.isFile()) invalidInput(e.notReg, `/${path}`);
  if (info.nlink !== 1) invalidInput(e.hardlink, `/${path}`);
  return info;
}

async function consumeBounded(
  full: string,
  domain: FsDomain,
  path: string,
  maxBytes: number,
  hasher: Bun.CryptoHasher | null,
) {
  const info = await assertRegularFile(full, domain, path);
  if (info.size > maxBytes) invalidInput(OUTPUT_FILE_TOO_BIG_MSG, `/${path}`);
  const handle = await open(full, 'r');
  try {
    const statSize = (await handle.stat()).size;
    if (statSize > maxBytes) invalidInput(OUTPUT_FILE_TOO_BIG_MSG, `/${path}`);
    const cap = hasher ? Math.min(256 * 1024, maxBytes + 1) : Math.min(maxBytes + 1, Math.max(64 * 1024, statSize + 1));
    const shared = hasher ? Buffer.allocUnsafe(cap) : null;
    const chunks: Buffer[] = [];
    let off = 0;
    while (off <= maxBytes) {
      const want = Math.min(cap, maxBytes + 1 - off);
      const buf = shared ?? Buffer.allocUnsafe(want);
      const { bytesRead } = await handle.read(buf, 0, want, off);
      if (!bytesRead) break;
      if ((off += bytesRead) > maxBytes) invalidInput(OUTPUT_FILE_TOO_BIG_MSG, `/${path}`);
      const slice = buf.subarray(0, bytesRead);
      if (hasher) hasher.update(slice);
      else chunks.push(slice);
    }
    return { chunks, size: off };
  } finally {
    await handle.close();
  }
}
export async function readBoundedRegularFile(
  full: string,
  domain: FsDomain,
  path: string,
  maxBytes?: number,
): Promise<Buffer> {
  if (maxBytes === undefined) {
    await assertRegularFile(full, domain, path);
    return Buffer.from(await Bun.file(full).bytes());
  }
  const { chunks } = await consumeBounded(full, domain, path, maxBytes, null);
  return chunks.length === 1 ? (chunks[0] ?? Buffer.alloc(0)) : Buffer.concat(chunks);
}
export async function hashBoundedRegularFile(full: string, domain: FsDomain, path: string, maxBytes: number) {
  const hasher = new Bun.CryptoHasher('sha256');
  const { size } = await consumeBounded(full, domain, path, maxBytes, hasher);
  return { sha256: hasher.digest('hex'), size };
}

export async function withStagingDir(
  parentDir: string,
  tag: string,
  targetDir: string,
  build: (staging: string) => Promise<unknown>,
  opts?: { replaceMsg?: string; onError?: () => Promise<void> },
) {
  const staging = join(parentDir, `.tmp-${tag}-${crypto.randomUUID()}`);
  await mkdir(staging, { recursive: true });
  let prev: string | null = null;
  try {
    await build(staging);
    const existing = opts?.replaceMsg ? await lstatOrNull(targetDir) : null;
    if (existing && opts?.replaceMsg) {
      if (existing.isSymbolicLink() || !existing.isDirectory()) invalidInput(opts.replaceMsg, `/${tag}`);
      await rename(targetDir, (prev = join(parentDir, `.tmp-${tag}-${crypto.randomUUID()}`)));
    }
    await rename(staging, targetDir).catch(async (err) => {
      if (prev) await rename(prev, targetDir);
      throw err;
    });
  } catch (err) {
    await rmQuiet(staging);
    await opts?.onError?.();
    throw err;
  }
  if (prev) await rmQuiet(prev);
}
export async function ensureTargetDirs(baseDir: string, paths: readonly string[]) {
  const dirs = new Set(paths.map((p) => dirname(join(baseDir, ...p.split('/')))).filter((d) => d !== baseDir));
  if (dirs.size) await Promise.all([...dirs].map((d) => mkdir(d, { recursive: true })));
}
async function ensureRealDir(dir: string, mode: number, prefix: string) {
  await mkdir(dir, { recursive: true, mode });
  const info = await lstat(dir);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`${prefix} must be a real directory: ${dir}`);
  await chmod(dir, mode);
}
export async function copyFileCow(src: string, dst: string): Promise<void> {
  try {
    await copyFile(src, dst, fsConstants.COPYFILE_FICLONE);
  } catch (err) {
    if (
      hasErrorCode(err, 'ENOTSUP') ||
      hasErrorCode(err, 'EOPNOTSUPP') ||
      hasErrorCode(err, 'EXDEV') ||
      hasErrorCode(err, 'EINVAL')
    ) {
      await copyFile(src, dst);
      return;
    }
    throw err;
  }
}
export async function atomicWriteFile(
  target: string,
  data: string | Uint8Array,
  opts?: { mode?: number; tempPath?: string; exclusive?: boolean },
) {
  const temp = opts?.tempPath ?? `${target}.tmp-${crypto.randomUUID()}`;
  try {
    if (opts?.exclusive) await writeFile(temp, data, { flag: 'wx', ...(opts.mode && { mode: opts.mode }) });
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
export const mediaTypeOf = (p: string) =>
  MEDIA_TYPES.get(extname(p).slice(1).toLowerCase()) ?? 'application/octet-stream';
export function validateAttachmentMagic(mime: AttachmentMimeType, data: Buffer): string | null {
  const hex = (sig: number[]) => data.length >= sig.length && sig.every((b, i) => data[i] === b);
  const str = (a: number, b: number) => data.subarray(a, b).toString('latin1');
  const checks: Partial<Record<AttachmentMimeType, [boolean, string]>> = {
    'image/png': [hex([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 'PNG 图片'],
    'image/jpeg': [hex([0xff, 0xd8, 0xff]), 'JPEG 图片'],
    'image/gif': [str(0, 6) === 'GIF87a' || str(0, 6) === 'GIF89a', 'GIF 图片'],
    'image/webp': [data.length >= 12 && str(0, 4) === 'RIFF' && str(8, 12) === 'WEBP', 'WebP 图片'],
    'application/pdf': [str(0, 5) === '%PDF-', 'PDF 文件'],
  };
  const rule = checks[mime];
  if (rule) return rule[0] ? null : `不是有效的 ${rule[1]}，请确认文件未损坏`;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    return '不是有效的 UTF-8 文本，请另存为 UTF-8 后重试';
  }
  return data.includes(0) ? '含二进制内容，不能用作文本附件' : null;
}

const personalMemoryCache = new LRUCache<string, { hash: string; bytes: number }>({ max: 512 });
export const personalMemoryDir = (root: string, businessId: string) => join(root, '_users', sha256Hex(businessId));
export async function writePersonalMemoryProjection(root: string, businessId: string, content: string): Promise<void> {
  const dir = personalMemoryDir(root, businessId);
  const file = join(dir, PERSONAL_MEMORY_FILENAME);
  const hash = sha256Hex(content);
  const bytes = Buffer.byteLength(content, 'utf8');
  const cached = personalMemoryCache.get(file);
  if (cached && cached.hash === hash && cached.bytes === bytes) {
    const existing = await lstatOrNull(file);
    if (
      existing &&
      !existing.isSymbolicLink() &&
      existing.isFile() &&
      existing.nlink === 1 &&
      existing.size === bytes &&
      (existing.mode & 0o777) === WORKSPACE_FILE_MODE
    )
      return;
    personalMemoryCache.delete(file);
  }
  await ensureRealDir(join(dir, '..'), WORKSPACE_DIR_MODE, 'Personal memory root');
  await ensureRealDir(dir, WORKSPACE_DIR_MODE, 'Personal memory path');
  const existing = await lstatOrNull(file);
  if (existing && (existing.isSymbolicLink() || !existing.isFile() || existing.nlink !== 1))
    throw new Error(`Personal memory file must be a regular file without links: ${file}`);
  const tempPath = join(dir, `.${PERSONAL_MEMORY_FILENAME}.${crypto.getRandomValues(new Uint8Array(8)).toHex()}.tmp`);
  await atomicWriteFile(file, content, { mode: WORKSPACE_FILE_MODE, tempPath, exclusive: true });
  personalMemoryCache.set(file, { hash, bytes });
}

export const knowledgeBlobsRoot = (d: string) => join(d, 'blobs');
export const knowledgeBlobPath = (d: string, sha: string) => join(d, 'blobs', sha.slice(0, 2), sha);
export const knowledgeDocsRoot = (d: string) => join(d, 'docs');
export const knowledgeDocumentDir = (d: string, doc: string) => join(d, 'docs', doc);
export const knowledgeVersionDir = (d: string, doc: string, ver: string) => join(d, 'docs', doc, ver);
export const knowledgeVersionMarkdownPath = (d: string, doc: string, ver: string) =>
  join(d, 'docs', doc, ver, 'markdown.md');
export const knowledgeVersionImagesDir = (d: string, doc: string, ver: string) => join(d, 'docs', doc, ver, 'images');
export const knowledgeVersionImagePath = (d: string, doc: string, ver: string, name: string) =>
  join(d, 'docs', doc, ver, 'images', name);
export async function writeKnowledgeBlob(dir: string, sha: string, data: Uint8Array): Promise<void> {
  const target = knowledgeBlobPath(dir, sha);
  await mkdir(dirname(target), { recursive: true });
  await atomicWriteFile(target, data);
}
export async function ensureKnowledgeBlob(dir: string, sha: string, data: Uint8Array): Promise<void> {
  if (!(await stat(knowledgeBlobPath(dir, sha)).catch(enoentNull))) await writeKnowledgeBlob(dir, sha, data);
}
