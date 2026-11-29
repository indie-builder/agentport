import { fail, isAppError } from '@agentport/core';
import { AGENT_PACKAGE_MAX_ENTRIES, AGENT_PACKAGE_MAX_UNCOMPRESSED_BYTES } from '@agentport/shared';
import { zipSync } from 'fflate';

const SIGNATURE_EOCD = 0x06054b50;
const SIGNATURE_CENTRAL = 0x02014b50;
const SIGNATURE_LOCAL = 0x04034b50;
const SIGNATURE_ZIP64_LOCATOR = 0x07064b50;
const UTF8_NAME_FLAG = 0x800;
const MAX_PATH_LENGTH = 512;
/** version made by 的高字节：3 = Unix，只有这类条目带可信的文件 mode。 */
const UNIX_HOST = 3;
const UNIX_SYMLINK = 0o120000;
const UNIX_REGULAR_FILE = 0o100644;
const UNIX_EXECUTABLE_FILE = 0o100755;

const strictUtf8 = new TextDecoder('utf-8', { fatal: true });

function byteAt(data: Buffer, offset: number): number {
  return data.readUInt8(offset);
}

function u16(data: Buffer, offset: number): number {
  return byteAt(data, offset) | (byteAt(data, offset + 1) << 8);
}

function u32(data: Buffer, offset: number): number {
  return (
    (byteAt(data, offset) |
      (byteAt(data, offset + 1) << 8) |
      (byteAt(data, offset + 2) << 16) |
      (byteAt(data, offset + 3) << 24)) >>>
    0
  );
}

function hasControlCharacter(value: string): boolean {
  return [...value].some((character) => (character.codePointAt(0) ?? 0) < 0x20);
}

export function invalid(message: string, path?: string): never {
  fail('INVALID_INPUT', message, path === undefined ? undefined : { path });
}

export const PACKAGE_PATH_SEGMENT_MESSAGE = '包内路径不能包含空段、. 或 ..';
const ZIP_CORRUPT_MESSAGE = 'ZIP 内容损坏，无法解压';
const ZIP_EMPTY_MESSAGE = 'ZIP 包是空的';
const ZIP_CONTENT_TYPE_MESSAGE = '不支持的 Content-Type，请使用 application/zip';

export function assertPackagePath(path: string): void {
  if (path.length === 0 || path.length > MAX_PATH_LENGTH) {
    invalid(`包内路径长度必须在 1-${MAX_PATH_LENGTH} 之间`, path);
  }
  if (path.includes('\\')) invalid('包内路径不能包含反斜杠', path);
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) invalid('包内路径必须是相对路径', path);
  if (hasControlCharacter(path)) invalid('包内路径不能包含控制字符', path);
  const segments = path.replace(/\/$/, '').split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    invalid(PACKAGE_PATH_SEGMENT_MESSAGE, path);
  }
}

interface CentralEntry {
  name: string;
  originalSize: number;
  compressedSize: number;
  compression: number;
  localOffset: number;
  executable: boolean;
}

interface CentralDirectory {
  entries: CentralEntry[];
  centralOffset: number;
}

interface LocalEntryLayout {
  dataStart: number;
  dataEnd: number;
}

/**
 * 中央目录决定限额，解压器却可能按本地头取名字和压缩数据；两侧必须指向同一条目。
 * 只比较影响归属与数据的字段，extra/comment 允许不同。
 */
function assertLocalEntry(
  data: Buffer,
  entry: {
    name: string;
    nameBytes: Buffer;
    flags: number;
    compression: number;
    compressedSize: number;
    originalSize: number;
    localOffset: number;
  },
  centralOffset: number,
): LocalEntryLayout {
  const { name, localOffset } = entry;
  if (localOffset + 30 > centralOffset || u32(data, localOffset) !== SIGNATURE_LOCAL) {
    invalid(`ZIP 条目「${name}」的本地文件头损坏`, name);
  }
  const nameStart = localOffset + 30;
  const nameEnd = nameStart + u16(data, localOffset + 26);
  const dataStart = nameEnd + u16(data, localOffset + 28);
  if (nameEnd > centralOffset || dataStart > centralOffset) {
    invalid(`ZIP 条目「${name}」的本地文件头损坏`, name);
  }
  if (!entry.nameBytes.equals(data.subarray(nameStart, nameEnd))) {
    invalid(`ZIP 条目「${name}」的本地文件名与中央目录不一致`, name);
  }
  if (u16(data, localOffset + 6) !== entry.flags) {
    invalid(`ZIP 条目「${name}」的本地文件头标志与中央目录不一致`, name);
  }
  if (u16(data, localOffset + 8) !== entry.compression) {
    invalid(`ZIP 条目「${name}」的本地文件头压缩方式与中央目录不一致`, name);
  }
  // bit 3 表示大小写在数据描述符里，本地头的 0 是合法值；其余必须与中央目录一致。
  const usesDescriptor = (entry.flags & 0x8) !== 0;
  const localCompressedSize = u32(data, localOffset + 18);
  const localOriginalSize = u32(data, localOffset + 22);
  if (
    (localCompressedSize !== entry.compressedSize &&
      !(usesDescriptor && localCompressedSize === 0)) ||
    (localOriginalSize !== entry.originalSize && !(usesDescriptor && localOriginalSize === 0))
  ) {
    invalid(`ZIP 条目「${name}」的本地文件头大小与中央目录不一致`, name);
  }
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > centralOffset) {
    invalid(`ZIP 条目「${name}」的压缩数据越界`, name);
  }
  return { dataStart, dataEnd };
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

async function assertEmptyDirectory(
  data: Buffer,
  entry: { name: string; originalSize: number; compressedSize: number; compression: number },
  layout: LocalEntryLayout,
): Promise<void> {
  if (entry.originalSize !== 0) {
    invalid(`ZIP 目录「${entry.name}」不能包含文件数据`, entry.name);
  }
  if (entry.compression === 0) {
    if (entry.compressedSize !== 0) {
      invalid(`ZIP 目录「${entry.name}」不能包含文件数据`, entry.name);
    }
    return;
  }
  let empty = false;
  try {
    // 上限 1 字节：真实空目录（fflate 会写 2 字节的 deflate 空流）解出 0 字节，带内容则失败。
    empty =
      (await inflateRawCapped(data.subarray(layout.dataStart, layout.dataEnd), 1)).length === 0;
  } catch {}
  if (!empty) invalid(`ZIP 目录「${entry.name}」不能包含文件数据`, entry.name);
}

export interface ZipReadLimits {
  maxEntries: number;
  maxUncompressedBytes: number;
  maxEntryBytes?: number;
}

const AGENT_PACKAGE_LIMITS: ZipReadLimits = {
  maxEntries: AGENT_PACKAGE_MAX_ENTRIES,
  maxUncompressedBytes: AGENT_PACKAGE_MAX_UNCOMPRESSED_BYTES,
};

/**
 * 候选 EOCD 必须与中央目录严丝合缝：条目从 offset 连续排到 offset+size，终点正好是本记录。
 * 注释里的伪记录（空记录或伪造条目数/偏移）因此被跳过，结构错误仍由后面的正式校验报出。
 */
function isEocdCandidate(data: Buffer, offset: number): boolean {
  const entriesOnDisk = u16(data, offset + 8);
  const entries = u16(data, offset + 10);
  const start = u32(data, offset + 16);
  const directoryEnd = start + u32(data, offset + 12);
  if (entries === 0 || entries !== entriesOnDisk || directoryEnd !== offset) return false;
  let cursor = start;
  for (let index = 0; index < entries; index += 1) {
    if (cursor + 46 > directoryEnd || u32(data, cursor) !== SIGNATURE_CENTRAL) return false;
    cursor += 46 + u16(data, cursor + 28) + u16(data, cursor + 30) + u16(data, cursor + 32);
  }
  return cursor === directoryEnd;
}

async function readCentralDirectory(
  data: Buffer,
  limits: ZipReadLimits = AGENT_PACKAGE_LIMITS,
): Promise<CentralDirectory> {
  if (data.length < 22) invalid('不是有效的 ZIP 包');

  let eocd = -1;
  let fallback = -1;
  const floor = Math.max(0, data.length - 65_557);
  for (let offset = data.length - 22; offset >= floor; offset -= 1) {
    if (
      u32(data, offset) !== SIGNATURE_EOCD ||
      u16(data, offset + 20) !== data.length - offset - 22
    ) {
      continue;
    }
    fallback = offset;
    if (isEocdCandidate(data, offset)) {
      eocd = offset;
      break;
    }
  }
  if (eocd === -1) {
    if (fallback === -1) invalid('不是有效的 ZIP 包（缺少中央目录）');
    eocd = fallback;
  }

  const disk = u16(data, eocd + 4);
  const directoryDisk = u16(data, eocd + 6);
  // 本盘条目数与总条目数必须一致，否则按任一字段迭代都会漏检或多检。
  const entriesOnDisk = u16(data, eocd + 8);
  const entries = u16(data, eocd + 10);
  const size = u32(data, eocd + 12);
  const offset = u32(data, eocd + 16);
  // ZIP64 的条目数/偏移会写成 0xffff/0xffffffff；本次不引入额外解析，明确拒绝。
  if (
    entries === 0xffff ||
    entriesOnDisk === 0xffff ||
    size === 0xffffffff ||
    offset === 0xffffffff ||
    (eocd >= 20 && u32(data, eocd - 20) === SIGNATURE_ZIP64_LOCATOR)
  ) {
    invalid('不支持 ZIP64 格式，请用普通 ZIP 重新打包');
  }
  if (disk !== 0 || directoryDisk !== 0) {
    invalid('不支持分卷 ZIP，请用普通 ZIP 重新打包');
  }
  if (entriesOnDisk !== entries) {
    invalid('ZIP 条目数不一致，包可能被截断或损坏');
  }
  if (entries === 0) invalid(ZIP_EMPTY_MESSAGE);
  if (entries > limits.maxEntries) {
    invalid(`ZIP 包内文件数超过 ${limits.maxEntries} 个`);
  }
  const directoryEnd = offset + size;
  if (directoryEnd > eocd) invalid('ZIP 中央目录越界，包可能被截断');

  const result: CentralEntry[] = [];
  const parsed: Array<{
    name: string;
    nameBytes: Buffer;
    flags: number;
    compression: number;
    compressedSize: number;
    originalSize: number;
    localOffset: number;
    directory: boolean;
  }> = [];
  let cursor = offset;
  for (let index = 0; index < entries; index += 1) {
    if (cursor + 46 > directoryEnd || u32(data, cursor) !== SIGNATURE_CENTRAL) {
      invalid('ZIP 中央目录损坏，无法读取条目');
    }
    const madeBy = u16(data, cursor + 4);
    const flags = u16(data, cursor + 8);
    const compression = u16(data, cursor + 10);
    const compressedSize = u32(data, cursor + 20);
    const originalSize = u32(data, cursor + 24);
    const nameLength = u16(data, cursor + 28);
    const extraLength = u16(data, cursor + 30);
    const commentLength = u16(data, cursor + 32);
    const externalAttributes = u32(data, cursor + 38);
    const localOffset = u32(data, cursor + 42);
    const next = cursor + 46 + nameLength + extraLength + commentLength;
    if (next > directoryEnd) invalid('ZIP 中央目录条目越界');
    const nameBytes = data.subarray(cursor + 46, cursor + 46 + nameLength);
    cursor = next;

    let name: string;
    if ((flags & UTF8_NAME_FLAG) !== 0) {
      try {
        name = strictUtf8.decode(nameBytes);
      } catch {
        invalid('ZIP 条目名不是有效的 UTF-8');
      }
    } else {
      // bit 11 未设置时 fflate 按 Latin-1 解码；这里必须用同一套规则，否则路径对不上。
      name = nameBytes.toString('latin1');
    }
    if ((flags & 0x1) !== 0) invalid('不支持加密的 ZIP 条目', name);
    if (compression !== 0 && compression !== 8) {
      invalid('只支持 store / deflate 压缩的 ZIP 条目', name);
    }
    assertPackagePath(name);
    // 非 Unix 条目没有可信 mode，按不可执行处理；symlink 的文件类型位是 0o120000。
    const unixMode = madeBy >> 8 === UNIX_HOST ? externalAttributes >>> 16 : 0;
    if ((unixMode & 0o170000) === UNIX_SYMLINK) {
      invalid('ZIP 包不能包含符号链接', name);
    }
    const directory = name.endsWith('/');
    parsed.push({
      name,
      nameBytes,
      flags,
      compression,
      compressedSize,
      originalSize,
      localOffset,
      directory,
    });
    if (directory) continue;
    result.push({
      name,
      originalSize,
      compressedSize,
      compression,
      localOffset,
      executable: (unixMode & 0o111) !== 0,
    });
  }
  if (cursor !== directoryEnd) invalid('ZIP 中央目录大小与条目不一致');

  const names = new Set<string>();
  let total = 0;
  for (const entry of result) {
    if (names.has(entry.name)) invalid(`ZIP 包内文件「${entry.name}」重复`, entry.name);
    names.add(entry.name);
    const declared = Math.max(entry.originalSize, entry.compressedSize);
    if (limits.maxEntryBytes !== undefined && declared > limits.maxEntryBytes) {
      invalid(`ZIP 条目「${entry.name}」超过 ${limits.maxEntryBytes} 字节`, entry.name);
    }
    total += declared;
    if (total > limits.maxUncompressedBytes) {
      invalid(`ZIP 解压后总大小超过 ${limits.maxUncompressedBytes} 字节`);
    }
  }

  const ranges: Array<{ start: number; end: number; name: string }> = [];
  for (const entry of parsed) {
    const layout = assertLocalEntry(data, entry, offset);
    ranges.push({ start: entry.localOffset, end: layout.dataEnd, name: entry.name });
    if (entry.directory) await assertEmptyDirectory(data, entry, layout);
  }
  ranges.sort((left, right) => left.start - right.start);
  for (let index = 1; index < ranges.length; index += 1) {
    const previous = ranges[index - 1];
    const current = ranges[index];
    if (previous !== undefined && current !== undefined && current.start < previous.end) {
      invalid(`ZIP 条目「${current.name}」与「${previous.name}」的数据区域重叠`, current.name);
    }
  }
  return { entries: result, centralOffset: offset };
}

async function readEntryData(
  data: Buffer,
  entry: CentralEntry,
  centralOffset: number,
): Promise<Uint8Array> {
  const { localOffset } = entry;
  if (localOffset + 30 > centralOffset || u32(data, localOffset) !== SIGNATURE_LOCAL) {
    invalid(`ZIP 条目「${entry.name}」的本地文件头损坏`, entry.name);
  }
  const start = localOffset + 30 + u16(data, localOffset + 26) + u16(data, localOffset + 28);
  const end = start + entry.compressedSize;
  if (end > centralOffset) {
    invalid(`ZIP 条目「${entry.name}」的压缩数据越界`, entry.name);
  }
  const compressed = data.subarray(start, end);
  if (entry.compression === 0) return compressed;
  try {
    // 声明值同时作为输出上限：低报会抛 ERR_BUFFER_TOO_LARGE，而不是静默截断。
    return await inflateRawCapped(compressed, Math.max(entry.originalSize, 1));
  } catch (error) {
    if ((error as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') {
      invalid(`ZIP 条目「${entry.name}」实际大小与中央目录不符`, entry.name);
    }
    invalid(ZIP_CORRUPT_MESSAGE);
  }
}

/** Unix 文件 mode 写进 external attributes 的高 16 位，并声明来源为 Unix。 */
function unixAttributes(executable: boolean): { os: number; attrs: number } {
  return {
    os: UNIX_HOST,
    attrs: ((executable ? UNIX_EXECUTABLE_FILE : UNIX_REGULAR_FILE) << 16) >>> 0,
  };
}

function encodePackageEntries(
  files: ReadonlyArray<{ path: string; content: string; executable: boolean }>,
): Buffer {
  const entries: Record<string, [Uint8Array, { os: number; attrs: number }]> = {};
  const encoder = new TextEncoder();
  for (const file of files) {
    assertPackagePath(file.path);
    entries[file.path] = [encoder.encode(file.content), unixAttributes(file.executable)];
  }
  return Buffer.from(zipSync(entries, { level: 6 }));
}

export function encodePackage(files: Record<string, string>): Buffer {
  return encodePackageEntries(
    Object.entries(files).map(([path, content]) => ({ path, content, executable: false })),
  );
}

async function inspectZipEntries(
  data: Buffer,
  limits: ZipReadLimits = AGENT_PACKAGE_LIMITS,
): Promise<
  Array<{ name: string; originalSize: number; compressedSize: number; executable: boolean }>
> {
  return (await readCentralDirectory(data, limits)).entries.map(
    ({ name, originalSize, compressedSize, executable }) => ({
      name,
      originalSize,
      compressedSize,
      executable,
    }),
  );
}

export interface ZipFileEntry {
  data: Buffer;
  executable: boolean;
}

export async function decodeZipEntries(
  data: Buffer,
  limits: ZipReadLimits = AGENT_PACKAGE_LIMITS,
): Promise<Map<string, ZipFileEntry>> {
  const { entries, centralOffset } = await readCentralDirectory(data, limits);
  const files = new Map<string, ZipFileEntry>();
  let total = 0;
  for (const entry of entries) {
    const bytes = await readEntryData(data, entry, centralOffset);
    if (bytes.length !== entry.originalSize) {
      invalid(`ZIP 条目「${entry.name}」实际大小与中央目录不符`, entry.name);
    }
    total += bytes.length;
    if (total > limits.maxUncompressedBytes) {
      invalid(`ZIP 解压后总大小超过 ${limits.maxUncompressedBytes} 字节`);
    }
    files.set(entry.name, { data: Buffer.from(bytes), executable: entry.executable });
  }
  return files;
}

async function decodePackageEntries(
  data: Buffer,
): Promise<Map<string, { content: string; executable: boolean }>> {
  const files = new Map<string, { content: string; executable: boolean }>();
  for (const [path, entry] of await decodeZipEntries(data)) {
    try {
      files.set(path, { content: strictUtf8.decode(entry.data), executable: entry.executable });
    } catch {
      invalid(`「${path}」不是 UTF-8 文本；包内只支持文本资源`, path);
    }
  }
  return files;
}

export async function decodePackage(data: Buffer): Promise<Map<string, string>> {
  return new Map(
    [...(await decodePackageEntries(data))].map(([path, entry]) => [path, entry.content]),
  );
}

export function assertZipContentType(request: Request): void {
  if (
    request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/zip'
  ) {
    fail('UNSUPPORTED_MEDIA_TYPE', ZIP_CONTENT_TYPE_MESSAGE);
  }
}

export interface ZipArchiveReadOptions extends ZipReadLimits {
  maxArchiveBytes?: number | undefined;
}

export async function readZipArchive(
  bytes: Uint8Array,
  limits: ZipArchiveReadOptions = AGENT_PACKAGE_LIMITS,
): Promise<Map<string, ZipFileEntry>> {
  const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (data.length === 0) invalid(ZIP_EMPTY_MESSAGE);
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

function normalizeWriteEntries(
  entries: ReadonlyArray<ZipArchiveWriteEntry> | Record<string, string | Uint8Array>,
): ZipArchiveWriteEntry[] {
  return Array.isArray(entries)
    ? [...entries]
    : Object.entries(entries).map(([path, data]) => ({ path, data }));
}

export function assertZipCapacity(
  entries: ReadonlyArray<ZipArchiveWriteEntry> | Record<string, string | Uint8Array>,
  limits: Pick<ZipArchiveWriteLimits, 'maxEntries' | 'maxEntryBytes' | 'maxUncompressedBytes'> = {},
): void {
  const list = normalizeWriteEntries(entries);
  if (limits.maxEntries !== undefined && list.length > limits.maxEntries) {
    fail('CONFLICT', `ZIP 包条目数超过 ${limits.maxEntries} 个，无法导出`);
  }
  let total = 0;
  for (const entry of list) {
    const size =
      typeof entry.data === 'string'
        ? Buffer.byteLength(entry.data, 'utf8')
        : entry.data.byteLength;
    if (limits.maxEntryBytes !== undefined && size > limits.maxEntryBytes) {
      fail('CONFLICT', `ZIP 条目「${entry.path}」超过 ${limits.maxEntryBytes} 字节，无法导出`);
    }
    total += size;
    if (limits.maxUncompressedBytes !== undefined && total > limits.maxUncompressedBytes) {
      fail('CONFLICT', `ZIP 解压后总大小超过 ${limits.maxUncompressedBytes} 字节，无法导出`);
    }
  }
}

export async function encodeZipArchive(
  entries: ReadonlyArray<ZipArchiveWriteEntry> | Record<string, string | Uint8Array>,
  limits: ZipArchiveWriteLimits = {},
): Promise<Buffer> {
  const list = normalizeWriteEntries(entries);
  assertZipCapacity(list, limits);
  const encoder = new TextEncoder();
  const rawEntries: Record<string, [Uint8Array, { os: number; attrs: number }]> =
    Object.create(null);
  for (const entry of list) {
    assertPackagePath(entry.path);
    const bytes = typeof entry.data === 'string' ? encoder.encode(entry.data) : entry.data;
    rawEntries[entry.path] = [bytes, unixAttributes(entry.executable === true)];
  }
  const body = Buffer.from(zipSync(rawEntries, { level: 6 }));
  if (limits.maxArchiveBytes !== undefined && body.byteLength > limits.maxArchiveBytes) {
    fail('CONFLICT', `ZIP 包压缩后超过 ${limits.maxArchiveBytes} 字节，无法导出`);
  }
  if (limits.verify) {
    try {
      await inspectZipEntries(body, {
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
