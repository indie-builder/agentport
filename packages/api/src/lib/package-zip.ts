import { fail, isAppError } from '@agentport/core';
import { AGENT_PACKAGE_MAX_ENTRIES, AGENT_PACKAGE_MAX_UNCOMPRESSED_BYTES } from '@agentport/shared';
import { unzip, type UnzipFileInfo, zip, type Zippable } from 'fflate';
import type { z } from 'zod';

const MAX_PATH = 512;
const UNIX_HOST = 3;

const strictUtf8 = new TextDecoder('utf-8', { fatal: true });
export const PACKAGE_PATH_SEGMENT_MESSAGE = '包内路径不能包含空段、. 或 ..';
const ZIP_CORRUPT_MESSAGE = 'ZIP 内容损坏，无法解压';

export const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
export const isObj = (v: unknown): v is Record<string, unknown> => isRec(v) && !Array.isArray(v);
export const pick = <T extends Record<string, unknown>, K extends keyof T>(o: T, ks: readonly K[]) =>
  Object.fromEntries(ks.map((k) => [k, o[k]])) as Pick<T, K>;
export const hasControlChar = (v: string) => Array.from(v).some((c) => (c.codePointAt(0) ?? 0) < 0x20);
export const isSafeSingleSegment = (n: string, max = 255) =>
  n.length > 0 && n.length <= max && n !== '.' && n !== '..' && !/[\\/]/.test(n) && !hasControlChar(n);

export function invalid(msg: string, path?: string): never {
  fail('INVALID_INPUT', msg, path === undefined ? undefined : { path });
}
export function conflict(msg: string): never {
  fail('CONFLICT', msg);
}
export function assertLimit(n: number, max: number, msg: string, code: 'INVALID_INPUT' | 'CONFLICT' = 'INVALID_INPUT') {
  if (n > max) fail(code, msg);
}
export function assertUnique<T>(items: Iterable<T>, keyOf: (x: T) => string, onDup: (x: T, k: string) => never) {
  const seen = new Set<string>();
  for (const x of items) {
    const k = keyOf(x);
    if (seen.has(k)) onDup(x, k);
    seen.add(k);
  }
  return seen;
}
export function decodeUtf8(bytes: Uint8Array, msg: string, path?: string): string {
  try {
    return strictUtf8.decode(bytes);
  } catch {
    invalid(msg, path);
  }
}
export function parseJsonStrict(text: string, msg: string, path?: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    invalid(msg, path);
  }
}
export function parseSchemaOrFail<S extends z.ZodType>(
  schema: S,
  raw: unknown,
  onErr: (i: z.core.$ZodIssue | undefined) => {
    code?: 'INVALID_INPUT' | 'CONFLICT';
    message: string;
    path?: string | undefined;
  },
): z.infer<S> {
  const p = schema.safeParse(raw);
  if (p.success) return p.data;
  const e = onErr(p.error.issues[0]);
  fail(e.code ?? 'INVALID_INPUT', e.message, e.path === undefined ? undefined : { path: e.path });
}
export function assertPackagePath(path: string): void {
  if (!path.length || path.length > MAX_PATH) invalid(`包内路径长度必须在 1-${MAX_PATH} 之间`, path);
  if (path.includes('\\')) invalid('包内路径不能包含反斜杠', path);
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) invalid('包内路径必须是相对路径', path);
  if (hasControlChar(path)) invalid('包内路径不能包含控制字符', path);
  if (
    path
      .replace(/\/$/, '')
      .split('/')
      .some((s) => !s || s === '.' || s === '..')
  )
    invalid(PACKAGE_PATH_SEGMENT_MESSAGE, path);
}

export interface ZipReadLimits {
  maxEntries: number;
  maxUncompressedBytes: number;
  maxEntryBytes?: number;
}
export interface ZipFileEntry {
  data: Buffer;
  executable: boolean;
}

const AGENT_LIMITS: ZipReadLimits = {
  maxEntries: AGENT_PACKAGE_MAX_ENTRIES,
  maxUncompressedBytes: AGENT_PACKAGE_MAX_UNCOMPRESSED_BYTES,
};
const u16 = (d: Buffer, o: number) => d.readUInt16LE(o);
const u32 = (d: Buffer, o: number) => d.readUInt32LE(o);

function precheckCentral(d: Buffer, limits: ZipReadLimits = AGENT_LIMITS) {
  if (d.length < 22) invalid('不是有效的 ZIP 包');
  let eocd = -1;
  for (let o = d.length - 22; o >= Math.max(0, d.length - 65_557); o -= 1) {
    if (u32(d, o) !== 0x06054b50 || u16(d, o + 20) !== d.length - o - 22) continue;
    eocd = o;
    if (u32(d, o + 16) + u32(d, o + 12) === o) break;
  }
  if (eocd === -1) invalid('不是有效的 ZIP 包（缺少中央目录）');
  const [onDisk, count, size, off] = [u16(d, eocd + 8), u16(d, eocd + 10), u32(d, eocd + 12), u32(d, eocd + 16)];
  const z64 = count === 0xffff || onDisk === 0xffff || size === 0xffffffff || off === 0xffffffff;
  if (z64 || (eocd >= 20 && u32(d, eocd - 20) === 0x07064b50)) invalid('不支持 ZIP64 格式，请用普通 ZIP 重新打包');
  if (u16(d, eocd + 4) || u16(d, eocd + 6)) invalid('不支持分卷 ZIP，请用普通 ZIP 重新打包');
  if (onDisk !== count) invalid('ZIP 条目数不一致，包可能被截断或损坏');
  if (!count) invalid('ZIP 包是空的');
  assertLimit(count, limits.maxEntries, `ZIP 包内文件数超过 ${limits.maxEntries} 个`);
  const dirEnd = off + size;
  if (dirEnd > eocd) invalid('ZIP 中央目录越界，包可能被截断');

  const meta = new Map<string, { oSize: number; crc: number; exec: boolean }>();
  let [c, total] = [off, 0];
  for (let i = 0; i < count; i += 1) {
    if (c + 46 > dirEnd || u32(d, c) !== 0x02014b50) invalid('ZIP 中央目录损坏，无法读取条目');
    const [flags, comp, crc, cSize, oSize, nLen] = [
      u16(d, c + 8),
      u16(d, c + 10),
      u32(d, c + 16),
      u32(d, c + 20),
      u32(d, c + 24),
      u16(d, c + 28),
    ];
    const mode = u16(d, c + 4) >> 8 === UNIX_HOST ? u32(d, c + 38) >>> 16 : 0;
    const next = c + 46 + nLen + u16(d, c + 30) + u16(d, c + 32);
    if (next > dirEnd) invalid('ZIP 中央目录条目越界');
    const nameBytes = d.subarray(c + 46, c + 46 + nLen);
    c = next;
    const name = flags & 0x800 ? decodeUtf8(nameBytes, 'ZIP 条目名不是有效的 UTF-8') : nameBytes.toString('latin1');
    if (flags & 0x1) invalid('不支持加密的 ZIP 条目', name);
    if (comp !== 0 && comp !== 8) invalid('只支持 store / deflate 压缩的 ZIP 条目', name);
    assertPackagePath(name);
    if ((mode & 0o170000) === 0o120000) invalid('ZIP 包不能包含符号链接', name);
    if (name.endsWith('/')) {
      if (oSize || (comp === 0 ? cSize : crc)) invalid(`ZIP 目录「${name}」不能包含文件数据`, name);
      continue;
    }
    if (meta.has(name)) invalid(`ZIP 包内文件「${name}」重复`, name);
    const decl = Math.max(oSize, cSize);
    if (limits.maxEntryBytes !== undefined)
      assertLimit(decl, limits.maxEntryBytes, `ZIP 条目「${name}」超过 ${limits.maxEntryBytes} 字节`);
    total += decl;
    assertLimit(total, limits.maxUncompressedBytes, `ZIP 解压后总大小超过 ${limits.maxUncompressedBytes} 字节`);
    meta.set(name, { oSize, crc, exec: (mode & 0o111) !== 0 });
  }
  if (c !== dirEnd) invalid('ZIP 中央目录大小与条目不一致');
  return { eocd, meta };
}

const toZeroCopyBuffer = (u8: Uint8Array): Buffer => Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength);

export function zipEntriesAsync(entries: Zippable, level: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 = 6): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    zip(entries, { level }, (err, data) => {
      if (err) reject(err);
      else resolve(toZeroCopyBuffer(data));
    });
  });
}

function unzipEntriesAsync(
  data: Uint8Array,
  filter: (file: UnzipFileInfo) => boolean,
): Promise<Record<string, Uint8Array>> {
  return new Promise((resolve, reject) => {
    unzip(data, { filter }, (err, files) => {
      if (err) reject(err);
      else resolve(files);
    });
  });
}

export async function encodePackageEntries(
  files: ReadonlyArray<{ path: string; content: string; executable: boolean }>,
): Promise<Buffer> {
  const entries = Object.create(null) as Zippable;
  const enc = new TextEncoder();
  for (const f of files) {
    assertPackagePath(f.path);
    entries[f.path] = [
      enc.encode(f.content),
      { os: UNIX_HOST, attrs: ((f.executable ? 0o100755 : 0o100644) << 16) >>> 0 },
    ];
  }
  return zipEntriesAsync(entries);
}

export const encodePackage = (files: Record<string, string>): Promise<Buffer> =>
  encodePackageEntries(Object.entries(files).map(([path, content]) => ({ path, content, executable: false })));

export async function decodeZipEntries(
  data: Buffer,
  limits: ZipReadLimits = AGENT_LIMITS,
): Promise<Map<string, ZipFileEntry>> {
  const { eocd, meta } = precheckCentral(data, limits);
  let raw: Record<string, Uint8Array>;
  try {
    raw = await unzipEntriesAsync(data.subarray(0, eocd + 22), (f) => meta.has(f.name));
  } catch {
    invalid(ZIP_CORRUPT_MESSAGE);
  }
  const files = new Map<string, ZipFileEntry>();
  let total = 0;
  for (const [name, m] of meta) {
    const bytes = raw[name];
    if (!bytes || Bun.hash.crc32(bytes) >>> 0 !== m.crc) invalid(ZIP_CORRUPT_MESSAGE, name);
    if (bytes.length !== m.oSize) invalid(`ZIP 条目「${name}」实际大小与中央目录不符`, name);
    total += bytes.length;
    assertLimit(total, limits.maxUncompressedBytes, `ZIP 解压后总大小超过 ${limits.maxUncompressedBytes} 字节`);
    files.set(name, { data: toZeroCopyBuffer(bytes), executable: m.exec });
  }
  return files;
}

async function decodePackageEntries(data: Buffer) {
  const files = new Map<string, { content: string; executable: boolean }>();
  for (const [path, e] of await decodeZipEntries(data))
    files.set(path, {
      content: decodeUtf8(e.data, `「${path}」不是 UTF-8 文本；包内只支持文本资源`, path),
      executable: e.executable,
    });
  return files;
}

export async function packTextZipVerified(
  files: ReadonlyArray<{ path: string; content: string; executable: boolean }>,
  opts: { maxBytes: number; overMsg: string; verifyPrefix: string; limits?: ZipReadLimits },
): Promise<Buffer> {
  const lim = opts.limits ?? AGENT_LIMITS;
  const entries = Object.create(null) as Zippable;
  const enc = new TextEncoder();
  const seen = new Set<string>();
  let total = 0;
  try {
    if (files.length === 0) invalid('ZIP 包是空的');
    assertLimit(files.length, lim.maxEntries, `ZIP 包内文件数超过 ${lim.maxEntries} 个`);
    for (const f of files) {
      assertPackagePath(f.path);
      if (f.path.endsWith('/')) invalid(`ZIP 目录「${f.path}」不能包含文件数据`, f.path);
      if (seen.has(f.path)) invalid(`ZIP 包内文件「${f.path}」重复`, f.path);
      seen.add(f.path);
      const encoded = enc.encode(f.content);
      if (lim.maxEntryBytes !== undefined)
        assertLimit(encoded.byteLength, lim.maxEntryBytes, `ZIP 条目「${f.path}」超过 ${lim.maxEntryBytes} 字节`);
      total += encoded.byteLength;
      assertLimit(total, lim.maxUncompressedBytes, `ZIP 解压后总大小超过 ${lim.maxUncompressedBytes} 字节`);
      entries[f.path] = [encoded, { os: UNIX_HOST, attrs: ((f.executable ? 0o100755 : 0o100644) << 16) >>> 0 }];
    }
  } catch (err) {
    if (!isAppError(err)) throw err;
    fail('CONFLICT', `${opts.verifyPrefix}${err.message}`, { cause: err });
  }
  const body = await zipEntriesAsync(entries);
  assertLimit(body.byteLength, opts.maxBytes, opts.overMsg, 'CONFLICT');
  return body;
}

export async function packBinaryZipVerified(
  entries: Record<string, Uint8Array>,
  opts: { maxBytes: number; limits: ZipReadLimits; label: string; splitHint: string; verifyPrefix: string },
): Promise<Buffer> {
  const { limits: lim, label, splitHint } = opts;
  const list = Object.entries(entries);
  assertLimit(list.length, lim.maxEntries, `${label}条目数超过 ${lim.maxEntries} 个，无法导出`, 'CONFLICT');
  let total = 0;
  for (const [p, b] of list) {
    try {
      assertPackagePath(p);
      if (p.endsWith('/')) invalid(`ZIP 目录「${p}」不能包含文件数据`, p);
    } catch (err) {
      if (!isAppError(err)) throw err;
      fail('CONFLICT', `${opts.verifyPrefix}${err.message}`, { cause: err });
    }
    if (lim.maxEntryBytes !== undefined)
      assertLimit(
        b.length,
        lim.maxEntryBytes,
        `${label}条目「${p}」超过 ${lim.maxEntryBytes} 字节，无法导出`,
        'CONFLICT',
      );
    total += b.length;
    assertLimit(
      total,
      lim.maxUncompressedBytes,
      `${label}解压后总大小超过 ${lim.maxUncompressedBytes} 字节，${splitHint}`,
      'CONFLICT',
    );
  }
  const overMsg = `${label}压缩后超过 ${opts.maxBytes} 字节，${splitHint}`;
  const body = await zipEntriesAsync(entries);
  assertLimit(body.byteLength, opts.maxBytes, overMsg, 'CONFLICT');
  if (list.length === 0) fail('CONFLICT', `${opts.verifyPrefix}ZIP 包是空的`);
  return body;
}

export async function readZipUpload(req: Request, fallback: string) {
  if (req.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/zip')
    fail('UNSUPPORTED_MEDIA_TYPE', '不支持的 Content-Type，请使用 application/zip');
  try {
    return await decodePackageEntries(Buffer.from(await req.arrayBuffer()));
  } catch (err) {
    if (isAppError(err)) throw err;
    fail('INVALID_INPUT', err instanceof Error ? err.message : fallback);
  }
}
