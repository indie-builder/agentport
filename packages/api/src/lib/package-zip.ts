import { fail, isAppError } from '@agentport/core';
import { AGENT_PACKAGE_MAX_ENTRIES, AGENT_PACKAGE_MAX_UNCOMPRESSED_BYTES } from '@agentport/shared';
import { type Zippable, zipSync } from 'fflate';
import type { z } from 'zod';

const MAX_PATH = 512;
const UNIX_HOST = 3;

export const strictUtf8 = new TextDecoder('utf-8', { fatal: true });
export const PACKAGE_PATH_SEGMENT_MESSAGE = '包内路径不能包含空段、. 或 ..';
export const ZIP_CORRUPT_MESSAGE = 'ZIP 内容损坏，无法解压';

export const hasControlChar = (v: string) => [...v].some((c) => (c.codePointAt(0) ?? 0) < 0x20);
export const isSafeSingleSegment = (n: string, max = 255) =>
  n.length > 0 &&
  n.length <= max &&
  n !== '.' &&
  n !== '..' &&
  !n.includes('/') &&
  !n.includes('\\') &&
  !hasControlChar(n);

export function invalid(msg: string, path?: string): never {
  fail('INVALID_INPUT', msg, path === undefined ? undefined : { path });
}
export function assertLimit(
  n: number,
  max: number,
  msg: string,
  code: 'INVALID_INPUT' | 'CONFLICT' = 'INVALID_INPUT',
) {
  if (n > max) fail(code, msg);
}
export function assertUnique<T>(
  items: Iterable<T>,
  keyOf: (x: T) => string,
  onDup: (x: T, k: string) => never,
) {
  const seen = new Set<string>();
  for (const x of items) {
    const k = keyOf(x);
    if (seen.has(k)) onDup(x, k);
    seen.add(k);
  }
  return seen;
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
  if (!p.success) {
    const e = onErr(p.error.issues[0]);
    fail(e.code ?? 'INVALID_INPUT', e.message, e.path === undefined ? undefined : { path: e.path });
  }
  return p.data;
}
export function assertPackagePath(path: string): void {
  if (!path.length || path.length > MAX_PATH)
    invalid(`包内路径长度必须在 1-${MAX_PATH} 之间`, path);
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
type Header = {
  name: string;
  nameBytes: Buffer;
  flags: number;
  comp: number;
  cSize: number;
  oSize: number;
  off: number;
  dStart: number;
  dEnd: number;
  dir: boolean;
  exec: boolean;
};

const AGENT_LIMITS: ZipReadLimits = {
  maxEntries: AGENT_PACKAGE_MAX_ENTRIES,
  maxUncompressedBytes: AGENT_PACKAGE_MAX_UNCOMPRESSED_BYTES,
};
const u16 = (d: Buffer, o: number) => d.readUInt16LE(o);
const u32 = (d: Buffer, o: number) => d.readUInt32LE(o);

function assertLocal(d: Buffer, e: Header, cOff: number) {
  const { name, off } = e;
  const p = `ZIP 条目「${name}」的`;
  if (off + 30 > cOff || u32(d, off) !== 0x04034b50) invalid(`${p}本地文件头损坏`, name);
  const nStart = off + 30;
  const nEnd = nStart + u16(d, off + 26);
  const dStart = nEnd + u16(d, off + 28);
  if (nEnd > cOff || dStart > cOff) invalid(`${p}本地文件头损坏`, name);
  if (!e.nameBytes.equals(d.subarray(nStart, nEnd)))
    invalid(`${p}本地文件名与中央目录不一致`, name);
  if (u16(d, off + 6) !== e.flags) invalid(`${p}本地文件头标志与中央目录不一致`, name);
  if (u16(d, off + 8) !== e.comp) invalid(`${p}本地文件头压缩方式与中央目录不一致`, name);
  const desc = (e.flags & 0x8) !== 0;
  const [lc, lo] = [u32(d, off + 18), u32(d, off + 22)];
  if ((lc !== e.cSize && !(desc && lc === 0)) || (lo !== e.oSize && !(desc && lo === 0)))
    invalid(`${p}本地文件头大小与中央目录不一致`, name);
  const dEnd = dStart + e.cSize;
  if (dEnd > cOff) invalid(`${p}压缩数据越界`, name);
  e.dStart = dStart;
  e.dEnd = dEnd;
}

async function inflateRawCapped(data: Uint8Array, max: number): Promise<Uint8Array> {
  const out = new Uint8Array(max);
  const bytes =
    data.buffer instanceof ArrayBuffer
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data);
  const reader = new Blob([bytes])
    .stream()
    .pipeThrough(new DecompressionStream('deflate-raw'))
    .getReader();
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (total + value.byteLength > max)
        throw Object.assign(new Error('inflated size exceeds limit'), {
          code: 'ERR_BUFFER_TOO_LARGE',
        });
      out.set(value, total);
      total += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return out.subarray(0, total);
}

function isEocd(d: Buffer, off: number) {
  const [n, start] = [u16(d, off + 10), u32(d, off + 16)];
  const end = start + u32(d, off + 12);
  if (!n || n !== u16(d, off + 8) || end !== off) return false;
  let c = start;
  for (let i = 0; i < n; i += 1) {
    if (c + 46 > end || u32(d, c) !== 0x02014b50) return false;
    c += 46 + u16(d, c + 28) + u16(d, c + 30) + u16(d, c + 32);
  }
  return c === end;
}

async function readCentral(d: Buffer, limits: ZipReadLimits = AGENT_LIMITS) {
  if (d.length < 22) invalid('不是有效的 ZIP 包');
  let [eocd, fb] = [-1, -1];
  for (let o = d.length - 22; o >= Math.max(0, d.length - 65_557); o -= 1) {
    if (u32(d, o) !== 0x06054b50 || u16(d, o + 20) !== d.length - o - 22) continue;
    fb = o;
    if (isEocd(d, o)) {
      eocd = o;
      break;
    }
  }
  if (eocd === -1) {
    if (fb === -1) invalid('不是有效的 ZIP 包（缺少中央目录）');
    eocd = fb;
  }
  const [onDisk, count, size, off] = [
    u16(d, eocd + 8),
    u16(d, eocd + 10),
    u32(d, eocd + 12),
    u32(d, eocd + 16),
  ];
  if (
    count === 0xffff ||
    onDisk === 0xffff ||
    size === 0xffffffff ||
    off === 0xffffffff ||
    (eocd >= 20 && u32(d, eocd - 20) === 0x07064b50)
  )
    invalid('不支持 ZIP64 格式，请用普通 ZIP 重新打包');
  if (u16(d, eocd + 4) || u16(d, eocd + 6)) invalid('不支持分卷 ZIP，请用普通 ZIP 重新打包');
  if (onDisk !== count) invalid('ZIP 条目数不一致，包可能被截断或损坏');
  if (!count) invalid('ZIP 包是空的');
  assertLimit(count, limits.maxEntries, `ZIP 包内文件数超过 ${limits.maxEntries} 个`);
  const dirEnd = off + size;
  if (dirEnd > eocd) invalid('ZIP 中央目录越界，包可能被截断');

  const parsed: Header[] = [];
  let c = off;
  for (let i = 0; i < count; i += 1) {
    if (c + 46 > dirEnd || u32(d, c) !== 0x02014b50) invalid('ZIP 中央目录损坏，无法读取条目');
    const [madeBy, flags, comp, cSize, oSize, nLen] = [
      u16(d, c + 4),
      u16(d, c + 8),
      u16(d, c + 10),
      u32(d, c + 20),
      u32(d, c + 24),
      u16(d, c + 28),
    ];
    const next = c + 46 + nLen + u16(d, c + 30) + u16(d, c + 32);
    if (next > dirEnd) invalid('ZIP 中央目录条目越界');
    const nameBytes = d.subarray(c + 46, c + 46 + nLen);
    const [ext, lOff] = [u32(d, c + 38), u32(d, c + 42)];
    c = next;

    let name: string;
    if ((flags & 0x800) !== 0) {
      try {
        name = strictUtf8.decode(nameBytes);
      } catch {
        invalid('ZIP 条目名不是有效的 UTF-8');
      }
    } else name = nameBytes.toString('latin1');
    if (flags & 0x1) invalid('不支持加密的 ZIP 条目', name);
    if (comp !== 0 && comp !== 8) invalid('只支持 store / deflate 压缩的 ZIP 条目', name);
    assertPackagePath(name);
    const mode = madeBy >> 8 === UNIX_HOST ? ext >>> 16 : 0;
    if ((mode & 0o170000) === 0o120000) invalid('ZIP 包不能包含符号链接', name);
    parsed.push({
      name,
      nameBytes,
      flags,
      comp,
      cSize,
      oSize,
      off: lOff,
      dStart: 0,
      dEnd: 0,
      dir: name.endsWith('/'),
      exec: (mode & 0o111) !== 0,
    });
  }
  if (c !== dirEnd) invalid('ZIP 中央目录大小与条目不一致');

  const files = parsed.filter((e) => !e.dir);
  assertUnique(
    files,
    (e) => e.name,
    (e) => invalid(`ZIP 包内文件「${e.name}」重复`, e.name),
  );
  let total = 0;
  for (const e of files) {
    const decl = Math.max(e.oSize, e.cSize);
    if (limits.maxEntryBytes !== undefined && decl > limits.maxEntryBytes)
      invalid(`ZIP 条目「${e.name}」超过 ${limits.maxEntryBytes} 字节`, e.name);
    total += decl;
    if (total > limits.maxUncompressedBytes)
      invalid(`ZIP 解压后总大小超过 ${limits.maxUncompressedBytes} 字节`);
  }

  const ranges: Array<{ s: number; e: number; n: string }> = [];
  for (const e of parsed) {
    assertLocal(d, e, off);
    ranges.push({ s: e.off, e: e.dEnd, n: e.name });
    if (e.dir) {
      const badDir = (): never => invalid(`ZIP 目录「${e.name}」不能包含文件数据`, e.name);
      if (e.oSize) badDir();
      if (e.comp === 0) {
        if (e.cSize) badDir();
      } else {
        let empty = false;
        try {
          empty = (await inflateRawCapped(d.subarray(e.dStart, e.dEnd), 1)).length === 0;
        } catch {}
        if (!empty) badDir();
      }
    }
  }
  ranges.sort((a, b) => a.s - b.s);
  for (let i = 1; i < ranges.length; i += 1) {
    const [prev, curr] = [ranges[i - 1], ranges[i]];
    if (prev && curr && curr.s < prev.e)
      invalid(`ZIP 条目「${curr.n}」与「${prev.n}」的数据区域重叠`, curr.n);
  }
  return files;
}

export function encodePackageEntries(
  files: ReadonlyArray<{ path: string; content: string; executable: boolean }>,
): Buffer {
  const entries: Zippable = {};
  const enc = new TextEncoder();
  for (const f of files) {
    assertPackagePath(f.path);
    entries[f.path] = [
      enc.encode(f.content),
      { os: UNIX_HOST, attrs: ((f.executable ? 0o100755 : 0o100644) << 16) >>> 0 },
    ];
  }
  return Buffer.from(zipSync(entries, { level: 6 }));
}

export const encodePackage = (files: Record<string, string>) =>
  encodePackageEntries(
    Object.entries(files).map(([path, content]) => ({ path, content, executable: false })),
  );

export async function decodeZipEntries(
  data: Buffer,
  limits: ZipReadLimits = AGENT_LIMITS,
): Promise<Map<string, ZipFileEntry>> {
  const entries = await readCentral(data, limits);
  const files = new Map<string, ZipFileEntry>();
  let total = 0;
  for (const e of entries) {
    const raw = data.subarray(e.dStart, e.dEnd);
    let bytes: Uint8Array;
    if (e.comp === 0) bytes = raw;
    else {
      try {
        bytes = await inflateRawCapped(raw, Math.max(e.oSize, 1));
      } catch (err) {
        if ((err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE')
          invalid(`ZIP 条目「${e.name}」实际大小与中央目录不符`, e.name);
        invalid(ZIP_CORRUPT_MESSAGE);
      }
    }
    if (bytes.length !== e.oSize) invalid(`ZIP 条目「${e.name}」实际大小与中央目录不符`, e.name);
    total += bytes.length;
    if (total > limits.maxUncompressedBytes)
      invalid(`ZIP 解压后总大小超过 ${limits.maxUncompressedBytes} 字节`);
    files.set(e.name, { data: Buffer.from(bytes), executable: e.exec });
  }
  return files;
}

async function decodePackageEntries(data: Buffer) {
  const files = new Map<string, { content: string; executable: boolean }>();
  for (const [path, e] of await decodeZipEntries(data)) {
    try {
      files.set(path, { content: strictUtf8.decode(e.data), executable: e.executable });
    } catch {
      invalid(`「${path}」不是 UTF-8 文本；包内只支持文本资源`, path);
    }
  }
  return files;
}

export async function packZipVerified(
  body: Buffer,
  opts: {
    maxBytes: number;
    overMsg: string;
    verifyPrefix: string;
    limits?: ZipReadLimits;
    decodeText?: boolean;
  },
) {
  assertLimit(body.byteLength, opts.maxBytes, opts.overMsg, 'CONFLICT');
  try {
    if (opts.decodeText) await decodePackageEntries(body);
    else await readCentral(body, opts.limits);
  } catch (err) {
    if (!isAppError(err)) throw err;
    fail('CONFLICT', `${opts.verifyPrefix}${err.message}`, { cause: err });
  }
  return body;
}

export async function packBinaryZipVerified(
  entries: Record<string, Uint8Array>,
  opts: {
    maxBytes: number;
    limits: ZipReadLimits;
    label: string;
    splitHint: string;
    verifyPrefix: string;
  },
) {
  const paths = Object.keys(entries);
  assertLimit(
    paths.length,
    opts.limits.maxEntries,
    `${opts.label}条目数超过 ${opts.limits.maxEntries} 个，无法导出`,
    'CONFLICT',
  );
  let total = 0;
  for (const p of paths) {
    const sz = entries[p]?.length ?? 0;
    if (opts.limits.maxEntryBytes !== undefined && sz > opts.limits.maxEntryBytes)
      fail('CONFLICT', `${opts.label}条目「${p}」超过 ${opts.limits.maxEntryBytes} 字节，无法导出`);
    total += sz;
    if (total > opts.limits.maxUncompressedBytes)
      fail(
        'CONFLICT',
        `${opts.label}解压后总大小超过 ${opts.limits.maxUncompressedBytes} 字节，${opts.splitHint}`,
      );
  }
  return packZipVerified(Buffer.from(zipSync(entries, { level: 6 })), {
    maxBytes: opts.maxBytes,
    overMsg: `${opts.label}压缩后超过 ${opts.maxBytes} 字节，${opts.splitHint}`,
    verifyPrefix: opts.verifyPrefix,
    limits: opts.limits,
  });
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
