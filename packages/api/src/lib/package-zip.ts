import { fail, isAppError } from '@agentport/core';
import { AGENT_PACKAGE_MAX_ENTRIES, AGENT_PACKAGE_MAX_UNCOMPRESSED_BYTES } from '@agentport/shared';
import { zipSync } from 'fflate';

const [SIG_EOCD, SIG_CENTRAL, SIG_LOCAL, SIG_ZIP64_LOC] = [
  0x06054b50, 0x02014b50, 0x04034b50, 0x07064b50,
];
const MAX_PATH_LENGTH = 512;
const strictUtf8 = new TextDecoder('utf-8', { fatal: true });
const encoder = new TextEncoder();

export const invalid: (message: string, path?: string) => never = (message, path) =>
  fail('INVALID_INPUT', message, path === undefined ? undefined : { path });
const badEntry: (name: string, msg: string) => never = (name, msg) =>
  invalid(`ZIP 条目「${name}」${msg}`, name);

export const PACKAGE_PATH_SEGMENT_MESSAGE = '包内路径不能包含空段、. 或 ..';
const ZIP_CORRUPT_MESSAGE = 'ZIP 内容损坏，无法解压';

export function assertPackagePath(path: string): void {
  if (!path.length || path.length > MAX_PATH_LENGTH)
    invalid(`包内路径长度必须在 1-${MAX_PATH_LENGTH} 之间`, path);
  if (path.includes('\\')) invalid('包内路径不能包含反斜杠', path);
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) invalid('包内路径必须是相对路径', path);
  if ([...path].some((ch) => (ch.codePointAt(0) ?? 0) < 0x20))
    invalid('包内路径不能包含控制字符', path);
  if (
    path
      .replace(/\/$/, '')
      .split('/')
      .some((s) => s === '' || s === '.' || s === '..')
  ) {
    invalid(PACKAGE_PATH_SEGMENT_MESSAGE, path);
  }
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
export interface ZipArchiveReadOptions extends ZipReadLimits {
  maxArchiveBytes?: number | undefined;
}
export interface ZipArchiveWriteEntry {
  path: string;
  data: string | Uint8Array;
  executable?: boolean | undefined;
}
export interface ZipArchiveWriteLimits {
  maxEntries?: number | undefined;
  maxEntryBytes?: number | undefined;
  maxUncompressedBytes?: number | undefined;
  maxArchiveBytes?: number | undefined;
  verify?: boolean | undefined;
}

const AGENT_PACKAGE_LIMITS: ZipReadLimits = {
  maxEntries: AGENT_PACKAGE_MAX_ENTRIES,
  maxUncompressedBytes: AGENT_PACKAGE_MAX_UNCOMPRESSED_BYTES,
};

interface CentralEntry {
  name: string;
  originalSize: number;
  compressedSize: number;
  compression: number;
  dataStart: number;
  dataEnd: number;
  executable: boolean;
}

async function inflateRawCapped(data: Uint8Array, maxBytes: number): Promise<Uint8Array> {
  const output = new Uint8Array(maxBytes);
  const blobBytes =
    data.buffer instanceof ArrayBuffer
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data);
  const reader = new Blob([blobBytes])
    .stream()
    .pipeThrough(new DecompressionStream('deflate-raw'))
    .getReader();
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (total + value.byteLength > maxBytes) {
        throw Object.assign(new Error('inflated size exceeds limit'), {
          code: 'ERR_BUFFER_TOO_LARGE',
        });
      }
      output.set(value, total);
      total += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return output.subarray(0, total);
}

function isEocdCandidate(data: Buffer, offset: number): boolean {
  const entriesOnDisk = data.readUInt16LE(offset + 8);
  const entries = data.readUInt16LE(offset + 10);
  const start = data.readUInt32LE(offset + 16);
  const directoryEnd = start + data.readUInt32LE(offset + 12);
  if (!entries || entries !== entriesOnDisk || directoryEnd !== offset) return false;
  let cursor = start;
  for (let i = 0; i < entries; i += 1) {
    if (cursor + 46 > directoryEnd || data.readUInt32LE(cursor) !== SIG_CENTRAL) return false;
    cursor +=
      46 +
      data.readUInt16LE(cursor + 28) +
      data.readUInt16LE(cursor + 30) +
      data.readUInt16LE(cursor + 32);
  }
  return cursor === directoryEnd;
}

async function readCentralDirectory(
  data: Buffer,
  limits: ZipReadLimits = AGENT_PACKAGE_LIMITS,
): Promise<CentralEntry[]> {
  if (data.length < 22) invalid('不是有效的 ZIP 包');
  let [eocd, fallback] = [-1, -1];
  const floor = Math.max(0, data.length - 65_557);
  for (let o = data.length - 22; o >= floor; o -= 1) {
    if (data.readUInt32LE(o) !== SIG_EOCD || data.readUInt16LE(o + 20) !== data.length - o - 22)
      continue;
    fallback = o;
    if (isEocdCandidate(data, o)) {
      eocd = o;
      break;
    }
  }
  if (eocd === -1) {
    if (fallback === -1) invalid('不是有效的 ZIP 包（缺少中央目录）');
    eocd = fallback;
  }
  const [disk, directoryDisk, entriesOnDisk, entries, size, offset] = [
    data.readUInt16LE(eocd + 4),
    data.readUInt16LE(eocd + 6),
    data.readUInt16LE(eocd + 8),
    data.readUInt16LE(eocd + 10),
    data.readUInt32LE(eocd + 12),
    data.readUInt32LE(eocd + 16),
  ];
  if (
    entries === 0xffff ||
    entriesOnDisk === 0xffff ||
    size === 0xffffffff ||
    offset === 0xffffffff ||
    (eocd >= 20 && data.readUInt32LE(eocd - 20) === SIG_ZIP64_LOC)
  ) {
    invalid('不支持 ZIP64 格式，请用普通 ZIP 重新打包');
  }
  if (disk !== 0 || directoryDisk !== 0) invalid('不支持分卷 ZIP，请用普通 ZIP 重新打包');
  if (entriesOnDisk !== entries) invalid('ZIP 条目数不一致，包可能被截断或损坏');
  if (entries === 0) invalid('ZIP 包是空的');
  if (entries > limits.maxEntries) invalid(`ZIP 包内文件数超过 ${limits.maxEntries} 个`);
  const directoryEnd = offset + size;
  if (directoryEnd > eocd) invalid('ZIP 中央目录越界，包可能被截断');

  const files: CentralEntry[] = [];
  const ranges: Array<{ start: number; end: number; name: string }> = [];
  const names = new Set<string>();
  let total = 0;
  let cursor = offset;
  for (let i = 0; i < entries; i += 1) {
    if (cursor + 46 > directoryEnd || data.readUInt32LE(cursor) !== SIG_CENTRAL)
      invalid('ZIP 中央目录损坏，无法读取条目');
    const [
      madeBy,
      flags,
      compression,
      compressedSize,
      originalSize,
      nameLen,
      extraLen,
      commentLen,
      extAttrs,
      localOffset,
    ] = [
      data.readUInt16LE(cursor + 4),
      data.readUInt16LE(cursor + 8),
      data.readUInt16LE(cursor + 10),
      data.readUInt32LE(cursor + 20),
      data.readUInt32LE(cursor + 24),
      data.readUInt16LE(cursor + 28),
      data.readUInt16LE(cursor + 30),
      data.readUInt16LE(cursor + 32),
      data.readUInt32LE(cursor + 38),
      data.readUInt32LE(cursor + 42),
    ];
    const next = cursor + 46 + nameLen + extraLen + commentLen;
    if (next > directoryEnd) invalid('ZIP 中央目录条目越界');
    const nameBytes = data.subarray(cursor + 46, cursor + 46 + nameLen);
    cursor = next;
    let name: string;
    if ((flags & 0x800) !== 0) {
      try {
        name = strictUtf8.decode(nameBytes);
      } catch {
        invalid('ZIP 条目名不是有效的 UTF-8');
      }
    } else {
      // bit 11 未设置时 fflate 按 Latin-1 解码；这里保持一致。
      name = nameBytes.toString('latin1');
    }
    if ((flags & 0x1) !== 0) invalid('不支持加密的 ZIP 条目', name);
    if (compression !== 0 && compression !== 8)
      invalid('只支持 store / deflate 压缩的 ZIP 条目', name);
    assertPackagePath(name);
    const unixMode = madeBy >> 8 === 3 ? extAttrs >>> 16 : 0;
    if ((unixMode & 0o170000) === 0o120000) invalid('ZIP 包不能包含符号链接', name);

    if (localOffset + 30 > offset || data.readUInt32LE(localOffset) !== SIG_LOCAL)
      badEntry(name, '的本地文件头损坏');
    const nameStart = localOffset + 30;
    const nameEnd = nameStart + data.readUInt16LE(localOffset + 26);
    const dataStart = nameEnd + data.readUInt16LE(localOffset + 28);
    if (nameEnd > offset || dataStart > offset) badEntry(name, '的本地文件头损坏');
    if (!nameBytes.equals(data.subarray(nameStart, nameEnd)))
      badEntry(name, '的本地文件名与中央目录不一致');
    if (data.readUInt16LE(localOffset + 6) !== flags)
      badEntry(name, '的本地文件头标志与中央目录不一致');
    if (data.readUInt16LE(localOffset + 8) !== compression)
      badEntry(name, '的本地文件头压缩方式与中央目录不一致');
    const usesDescriptor = (flags & 0x8) !== 0;
    const localComp = data.readUInt32LE(localOffset + 18);
    const localOrig = data.readUInt32LE(localOffset + 22);
    if (
      (localComp !== compressedSize && !(usesDescriptor && localComp === 0)) ||
      (localOrig !== originalSize && !(usesDescriptor && localOrig === 0))
    ) {
      badEntry(name, '的本地文件头大小与中央目录不一致');
    }
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > offset) badEntry(name, '的压缩数据越界');
    ranges.push({ start: localOffset, end: dataEnd, name });

    if (name.endsWith('/')) {
      if (originalSize !== 0 || (compression === 0 && compressedSize !== 0))
        invalid(`ZIP 目录「${name}」不能包含文件数据`, name);
      if (compression !== 0) {
        let empty = false;
        try {
          empty = (await inflateRawCapped(data.subarray(dataStart, dataEnd), 1)).length === 0;
        } catch {}
        if (!empty) invalid(`ZIP 目录「${name}」不能包含文件数据`, name);
      }
      continue;
    }
    if (names.has(name)) invalid(`ZIP 包内文件「${name}」重复`, name);
    names.add(name);
    const declared = Math.max(originalSize, compressedSize);
    if (limits.maxEntryBytes !== undefined && declared > limits.maxEntryBytes)
      badEntry(name, `超过 ${limits.maxEntryBytes} 字节`);
    total += declared;
    if (total > limits.maxUncompressedBytes)
      invalid(`ZIP 解压后总大小超过 ${limits.maxUncompressedBytes} 字节`);
    files.push({
      name,
      originalSize,
      compressedSize,
      compression,
      dataStart,
      dataEnd,
      executable: (unixMode & 0o111) !== 0,
    });
  }
  if (cursor !== directoryEnd) invalid('ZIP 中央目录大小与条目不一致');
  ranges.sort((a, b) => a.start - b.start);
  for (let i = 1; i < ranges.length; i += 1) {
    const [prev, curr] = [ranges[i - 1], ranges[i]];
    if (prev && curr && curr.start < prev.end)
      invalid(`ZIP 条目「${curr.name}」与「${prev.name}」的数据区域重叠`, curr.name);
  }
  return files;
}

function buildZipBuffer(
  entries: ReadonlyArray<ZipArchiveWriteEntry> | Record<string, string | Uint8Array>,
  limits: Pick<
    ZipArchiveWriteLimits,
    'maxEntries' | 'maxEntryBytes' | 'maxUncompressedBytes' | 'maxArchiveBytes'
  > = {},
): Buffer {
  const list = Array.isArray(entries)
    ? entries
    : Object.entries(entries).map(([path, data]) => ({ path, data }));
  if (limits.maxEntries !== undefined && list.length > limits.maxEntries) {
    fail('CONFLICT', `ZIP 包条目数超过 ${limits.maxEntries} 个，无法导出`);
  }
  const rawEntries: Record<string, [Uint8Array, { os: number; attrs: number }]> =
    Object.create(null);
  let total = 0;
  for (const entry of list) {
    assertPackagePath(entry.path);
    const bytes = typeof entry.data === 'string' ? encoder.encode(entry.data) : entry.data;
    if (limits.maxEntryBytes !== undefined && bytes.byteLength > limits.maxEntryBytes) {
      fail('CONFLICT', `ZIP 条目「${entry.path}」超过 ${limits.maxEntryBytes} 字节，无法导出`);
    }
    total += bytes.byteLength;
    if (limits.maxUncompressedBytes !== undefined && total > limits.maxUncompressedBytes) {
      fail('CONFLICT', `ZIP 解压后总大小超过 ${limits.maxUncompressedBytes} 字节，无法导出`);
    }
    const mode = entry.executable === true ? 0o100755 : 0o100644;
    rawEntries[entry.path] = [bytes, { os: 3, attrs: (mode << 16) >>> 0 }];
  }
  const body = Buffer.from(zipSync(rawEntries, { level: 6 }));
  if (limits.maxArchiveBytes !== undefined && body.byteLength > limits.maxArchiveBytes) {
    fail('CONFLICT', `ZIP 包压缩后超过 ${limits.maxArchiveBytes} 字节，无法导出`);
  }
  return body;
}

export const encodePackage = (files: Record<string, string>): Buffer => buildZipBuffer(files);

export async function decodeZipEntries(
  data: Buffer,
  limits: ZipReadLimits = AGENT_PACKAGE_LIMITS,
): Promise<Map<string, ZipFileEntry>> {
  const entries = await readCentralDirectory(data, limits);
  const files = new Map<string, ZipFileEntry>();
  let total = 0;
  for (const entry of entries) {
    const raw = data.subarray(entry.dataStart, entry.dataEnd);
    let bytes: Uint8Array;
    if (entry.compression === 0) bytes = raw;
    else {
      try {
        bytes = await inflateRawCapped(raw, Math.max(entry.originalSize, 1));
      } catch (err) {
        if ((err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE')
          badEntry(entry.name, '实际大小与中央目录不符');
        invalid(ZIP_CORRUPT_MESSAGE);
      }
    }
    if (bytes.length !== entry.originalSize) badEntry(entry.name, '实际大小与中央目录不符');
    total += bytes.length;
    if (total > limits.maxUncompressedBytes)
      invalid(`ZIP 解压后总大小超过 ${limits.maxUncompressedBytes} 字节`);
    files.set(entry.name, { data: Buffer.from(bytes), executable: entry.executable });
  }
  return files;
}

export function assertZipContentType(request: Request): void {
  if (
    request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/zip'
  ) {
    fail('UNSUPPORTED_MEDIA_TYPE', '不支持的 Content-Type，请使用 application/zip');
  }
}

export async function readZipArchive(
  bytes: Uint8Array,
  limits: ZipArchiveReadOptions = AGENT_PACKAGE_LIMITS,
): Promise<Map<string, ZipFileEntry>> {
  const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (data.length === 0) invalid('ZIP 包是空的');
  if (limits.maxArchiveBytes !== undefined && data.length > limits.maxArchiveBytes) {
    fail('PAYLOAD_TOO_LARGE', `ZIP 包超过 ${limits.maxArchiveBytes} 字节`);
  }
  try {
    return await decodeZipEntries(data, limits);
  } catch (error) {
    if (isAppError(error)) throw error;
    invalid(ZIP_CORRUPT_MESSAGE);
  }
}

export async function encodeZipArchive(
  entries: ReadonlyArray<ZipArchiveWriteEntry> | Record<string, string | Uint8Array>,
  limits: ZipArchiveWriteLimits = {},
): Promise<Buffer> {
  const body = buildZipBuffer(entries, limits);
  if (limits.verify) {
    try {
      await readCentralDirectory(body, {
        maxEntries: limits.maxEntries ?? AGENT_PACKAGE_MAX_ENTRIES,
        maxUncompressedBytes: limits.maxUncompressedBytes ?? AGENT_PACKAGE_MAX_UNCOMPRESSED_BYTES,
        ...(limits.maxEntryBytes === undefined ? {} : { maxEntryBytes: limits.maxEntryBytes }),
      });
    } catch (error) {
      if (!isAppError(error)) throw error;
      fail('CONFLICT', `导出的 ZIP 包不符合导入约束：${error.message}`, { cause: error });
    }
  }
  return body;
}
