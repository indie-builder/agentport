import { constants as fsConstants } from 'node:fs';
import { chmod, mkdir, open, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import * as S from '@agentport/shared';
import * as Bun from 'bun';

import { AGENT_DIR_SLUG_INVALID_MESSAGE, fail, invalidInput } from './errors.js';
import { sha256Hex } from './runtime.js';
import * as fs from './safe-fs.js';
import { WORKSPACE_DIR_MODE, WORKSPACE_FILE_MODE } from './workspace-input.js';

type ChannelId = { root: string; channelId: string; messageId: string };
export type DecodedAttachment = {
  id: string;
  filename: string;
  mimeType: S.AttachmentMimeType;
  size: number;
  sha256: string;
  extension: string;
  data: Buffer;
};
export type StagedAttachmentRecord = Omit<DecodedAttachment, 'data'>;
export type LoadedStagedAttachment = DecodedAttachment & {
  stagedFilePath: string;
  stagedMetaPath: string;
};
export type CommitAttachmentItem = DecodedAttachment & {
  stagedFilePath?: string | undefined;
  stagedMetaPath?: string | undefined;
  modified?: boolean | undefined;
};
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MiB = 1024 * 1024;
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const STAGED_META_MAX_BYTES = 16 * 1024;
const STAGED_MISSING_MESSAGE = '暂存附件不存在或已过期，请重新上传';
const enoentNull = (e: unknown) => (S.hasErrorCode(e, 'ENOENT') ? null : Promise.reject(e));
const sizeLimitMessage = (filename: string, mimeType: S.AttachmentMimeType, limit: number) => {
  const label = mimeType.startsWith('image/') ? '图片' : mimeType === 'application/pdf' ? 'PDF' : '文本文件';
  return `${filename} 超过${label} ${limit / MiB} MiB 上限，请压缩后重试或改用知识库`;
};
const unsupportedTypeMessage = (filename: string) =>
  `${filename} 的文件类型不支持；请改用知识库，或上传 txt/md/csv/tsv/json/jsonl、图片或 PDF`;
const stagingSegs = (businessId: string) => {
  if (!businessId.trim()) invalidInput('用户标识不能为空', '/businessId');
  return ['_staging', sha256Hex(businessId)];
};
export const conversationInputsDir = (i: fs.ConvId): string =>
  join(resolve(i.root), i.slug, 'conversation-inputs', i.conversationId);
const convSegs = (i: fs.ConvId) => {
  if (!S.slugSchema.safeParse(i.slug).success) invalidInput(AGENT_DIR_SLUG_INVALID_MESSAGE, '/slug');
  if (!S.segmentIdPattern.test(i.conversationId)) invalidInput('会话 id 不能用作目录名', '/conversationId');
  return [i.slug, 'conversation-inputs', i.conversationId];
};
const chanSegs = (i: ChannelId) => {
  if (!S.segmentIdPattern.test(i.channelId)) invalidInput('频道 id 不能用作目录名', '/channelId');
  if (!S.segmentIdPattern.test(i.messageId)) invalidInput('消息 id 不能用作目录名', '/messageId');
  return ['_channel-inputs', i.channelId, i.messageId];
};
const cleanName = (raw: string) => raw.replace(/[\p{Cc}/\\]/gu, '').trim();
const truncName = (v: string) => Array.from(v).slice(0, S.ATTACHMENT_LIMITS.filenameChars).join('');
export const displayAttachmentFilename = (raw: string): string => truncName(cleanName(raw));

function isCompatibleDeclaredMime(declared: string | undefined, resolved: S.AttachmentMimeType): boolean {
  const norm = declared?.split(';')[0]?.trim().toLowerCase() ?? '';
  if (!norm || norm === 'application/octet-stream' || norm === resolved) return true;
  if (norm === 'image/jpg' && resolved === 'image/jpeg') return true;
  if (norm === 'text/plain' && S.isTextAttachment(resolved)) return true;
  return norm === 'application/vnd.ms-excel' && resolved === 'text/csv';
}

export function decodeAttachmentInput(input: S.ChatAttachmentInput): DecodedAttachment {
  const safe = cleanName(input.filename);
  if (!safe) invalidInput('文件名不能为空；请重新选择文件', '/filename');
  const filename = truncName(safe);
  const mimeType = S.attachmentMimeForFilename(safe);
  if (!mimeType) invalidInput(unsupportedTypeMessage(filename), '/filename');
  const b64 = input.dataBase64;
  const data = /^[A-Za-z0-9+/]*={0,2}$/.test(b64) ? Buffer.from(b64, 'base64') : null;
  if (!data || data.toString('base64').replace(/=+$/, '') !== b64.replace(/=+$/, ''))
    invalidInput(`${filename} 的内容不是规范 base64，请重新选择文件`, '/dataBase64');
  if (!data.length) invalidInput(`${filename} 内容为空，请重新选择文件`, '/dataBase64');
  const limit = S.attachmentByteLimit(mimeType);
  if (data.length > limit) invalidInput(sizeLimitMessage(filename, mimeType, limit), '/dataBase64');
  const problem = fs.validateAttachmentMagic(mimeType, data);
  if (problem) invalidInput(`${filename} ${problem}`, '/dataBase64');
  return {
    id: crypto.randomUUID(),
    filename,
    mimeType,
    size: data.length,
    sha256: sha256Hex(data),
    extension: S.attachmentExtension(mimeType),
    data,
  };
}

async function removeExistingDir(root: string, segs: readonly string[]): Promise<void> {
  const logical = resolve(root);
  const physRoot = await realpath(logical).catch(enoentNull);
  if (!physRoot) return;
  let phys = physRoot;
  for (const s of segs) {
    phys = join(phys, s);
    const info = await fs.lstatOrNull(phys);
    if (!info || info.isSymbolicLink() || !info.isDirectory()) return;
    const actual = await realpath(phys).catch(enoentNull);
    if (!actual || !fs.isInsideRoot(physRoot, actual)) return;
  }
  await fs.rmQuiet(join(logical, ...segs));
}
async function prepareDir(root: string, segs: readonly string[], label: string): Promise<string> {
  const logical = resolve(root);
  await mkdir(logical, { recursive: true, mode: WORKSPACE_DIR_MODE });
  await fs.trustedPath(root, segs, 'attachment', label);
  const dir = join(logical, ...segs);
  await mkdir(dir, { recursive: true, mode: WORKSPACE_DIR_MODE });
  await chmod(join(logical, ...segs.slice(0, -1)), WORKSPACE_DIR_MODE);
  await chmod(dir, WORKSPACE_DIR_MODE);
  await fs.trustedPath(root, segs, 'attachment', label);
  return dir;
}
async function writeFiles(dir: string, files: ReadonlyArray<{ name: string; data: Uint8Array }>) {
  const created: string[] = [];
  try {
    for (const f of files) {
      const [dest, temp] = [join(dir, f.name), join(dir, `.tmp-${crypto.randomUUID()}`)];
      created.push(temp);
      await writeFile(temp, f.data, { flag: 'wx', mode: WORKSPACE_FILE_MODE });
      await rename(temp, dest);
      created.push(dest);
      await chmod(dest, WORKSPACE_FILE_MODE);
    }
  } catch (err) {
    for (const p of created) await rm(p, { force: true });
    throw err;
  }
}
export function assertAttachmentSetLimits(list: readonly { size: number }[]): void {
  if (list.length > S.ATTACHMENT_LIMITS.count)
    invalidInput(`每条消息最多 ${S.ATTACHMENT_LIMITS.count} 个附件`, '/attachments');
  if (list.reduce((s, a) => s + a.size, 0) > S.ATTACHMENT_LIMITS.totalBytes)
    invalidInput(
      `附件合计超过 ${S.ATTACHMENT_LIMITS.totalBytes / MiB} MiB 上限，请减少文件或压缩后重试`,
      '/attachments',
    );
}
async function writeSet(root: string, segs: readonly string[], label: string, list: readonly DecodedAttachment[]) {
  if (!list.length) return [];
  assertAttachmentSetLimits(list);
  await writeFiles(
    await prepareDir(root, segs, label),
    list.map((a) => ({ name: `${a.id}${a.extension}`, data: a.data })),
  );
  return list.map(({ id, filename, mimeType, size, sha256 }) => ({ id, filename, mimeType, size, sha256 }));
}
async function statAt(root: string, segs: readonly string[], attachment: S.MessageAttachment) {
  const parsed = S.messageAttachmentSchema.safeParse(attachment);
  if (!parsed.success) invalidInput('附件元数据非法', '/attachment');
  const { id, filename, mimeType } = parsed.data;
  const fullPath = await fs.trustedPath(
    root,
    [...segs, `${id}${S.attachmentExtension(mimeType)}`],
    'attachment',
    'attachmentId',
  );
  await fs.assertRegularFile(fullPath, 'attachment', 'attachmentId');
  return { fullPath, filename, mimeType };
}
async function readAt(root: string, segs: readonly string[], attachment: S.MessageAttachment) {
  const { fullPath, filename, mimeType } = await statAt(root, segs, attachment);
  return { data: Buffer.from(await Bun.file(fullPath).arrayBuffer()), filename, mimeType };
}

export const writeConversationAttachments = (
  i: fs.ConvId & ({ inputs: readonly S.ChatAttachmentInput[] } | { attachments: readonly DecodedAttachment[] }),
): Promise<S.MessageAttachment[]> =>
  writeSet(i.root, convSegs(i), 'conversationId', 'inputs' in i ? i.inputs.map(decodeAttachmentInput) : i.attachments);
export const statConversationAttachment = (i: fs.ConvId & { attachment: S.MessageAttachment }) =>
  statAt(i.root, convSegs(i), i.attachment);
export const readConversationAttachment = (i: fs.ConvId & { attachment: S.MessageAttachment }) =>
  readAt(i.root, convSegs(i), i.attachment);
export async function copyConversationInputs(
  i: Record<'root' | 'slug' | 'sourceConversationId' | 'targetConversationId', string> & {
    attachmentIds: readonly string[];
  },
): Promise<void> {
  const ids = [...new Set(i.attachmentIds)];
  if (!ids.length) return;
  for (const id of ids) if (!UUID_RE.test(id)) invalidInput('附件 id 非法', '/attachmentIds');
  if (i.sourceConversationId === i.targetConversationId) return;
  const srcDir = await fs.trustedPath(
    i.root,
    convSegs({ ...i, conversationId: i.sourceConversationId }),
    'attachment',
    'sourceConversationId',
  );
  const entries = await readdir(srcDir, { withFileTypes: true }).catch((e: unknown) =>
    S.hasErrorCode(e, 'ENOENT')
      ? fail('NOT_FOUND', '源会话没有可复制的附件', { path: '/sourceConversationId' })
      : Promise.reject(e),
  );
  const byId = new Map(
    entries.flatMap((e) => {
      const dot = e.isFile() ? e.name.indexOf('.') : -1;
      return dot > 0 ? [[e.name.slice(0, dot), e.name] as const] : [];
    }),
  );
  const files: Array<{ name: string; data: Uint8Array }> = [];
  for (const id of ids) {
    const name = byId.get(id);
    if (!name) fail('NOT_FOUND', `源会话缺少附件 ${id}，无法创建分支`, { path: '/attachmentIds' });
    const full = join(srcDir, name);
    await fs.assertRegularFile(full, 'attachment', 'attachmentIds', `源会话缺少附件 ${id}，无法创建分支`);
    files.push({ name, data: await Bun.file(full).bytes() });
  }
  await writeFiles(
    await prepareDir(i.root, convSegs({ ...i, conversationId: i.targetConversationId }), 'targetConversationId'),
    files,
  );
}
export async function removeConversationInputs(i: fs.ConvId): Promise<void> {
  if (S.slugSchema.safeParse(i.slug).success && S.segmentIdPattern.test(i.conversationId))
    await removeExistingDir(i.root, [i.slug, 'conversation-inputs', i.conversationId]);
}
export const writeChannelAttachments = (i: ChannelId & { inputs: readonly S.ChatAttachmentInput[] }) =>
  writeSet(i.root, chanSegs(i), 'messageId', i.inputs.map(decodeAttachmentInput));
export const statChannelAttachment = (i: ChannelId & { attachment: S.MessageAttachment }) =>
  statAt(i.root, chanSegs(i), i.attachment);
export const readChannelAttachment = (i: ChannelId & { attachment: S.MessageAttachment }) =>
  readAt(i.root, chanSegs(i), i.attachment);
export async function copyChannelAttachmentsToConversation(
  i: ChannelId & { slug: string; conversationId: string; attachments: readonly S.MessageAttachment[] },
): Promise<void> {
  if (!i.attachments.length) return;
  const segs = chanSegs(i);
  const files = await Promise.all(
    i.attachments.map(async (a) => ({
      name: `${a.id}${S.attachmentExtension(a.mimeType)}`,
      data: (await readAt(i.root, segs, a)).data,
    })),
  );
  await writeFiles(await prepareDir(i.root, convSegs(i), 'conversationId'), files);
}
export async function removeChannelInputs(i: ChannelId): Promise<void> {
  if (S.segmentIdPattern.test(i.channelId) && S.segmentIdPattern.test(i.messageId))
    await removeExistingDir(i.root, chanSegs(i));
}

async function openNoFollowWrite(path: string) {
  return open(path, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW, WORKSPACE_FILE_MODE);
}

async function readRegularNoFollow(fullPath: string, maxBytes: number, missingMsg: string, pathLabel: string) {
  const handle = await open(fullPath, fsConstants.O_RDONLY | O_NOFOLLOW).catch((err: unknown) => {
    if (S.hasErrorCode(err, 'ENOENT')) fail('NOT_FOUND', missingMsg, { path: `/${pathLabel}` });
    if (S.hasErrorCode(err, 'ELOOP')) invalidInput(fs.domainErrorMessage('attachment', 'link'), `/${pathLabel}`);
    throw err;
  });
  try {
    const info = await handle.stat();
    if (!info.isFile()) invalidInput(fs.domainErrorMessage('attachment', 'notReg'), `/${pathLabel}`);
    if (info.nlink !== 1) invalidInput(fs.domainErrorMessage('attachment', 'hardlink'), `/${pathLabel}`);
    if (info.size > maxBytes) invalidInput('附件超过单文件大小上限', `/${pathLabel}`);
    const chunks: Buffer[] = [];
    let off = 0;
    const cap = Math.min(256 * 1024, Math.max(4096, info.size + 1));
    while (off <= maxBytes) {
      const want = Math.min(cap, maxBytes + 1 - off);
      const buf = Buffer.allocUnsafe(want);
      const { bytesRead } = await handle.read(buf, 0, want, off);
      if (!bytesRead) break;
      off += bytesRead;
      if (off > maxBytes) invalidInput('附件超过单文件大小上限', `/${pathLabel}`);
      chunks.push(buf.subarray(0, bytesRead));
    }
    return {
      data: chunks.length === 1 ? (chunks[0] ?? Buffer.alloc(0)) : Buffer.concat(chunks),
      mtimeMs: info.mtimeMs,
    };
  } finally {
    await handle.close();
  }
}

export async function stageAttachmentStream(i: {
  root: string;
  businessId: string;
  filename: string;
  stream: ReadableStream<Uint8Array>;
  declaredMime?: string | undefined;
  declaredSize?: number | undefined;
}): Promise<StagedAttachmentRecord> {
  const safe = cleanName(i.filename);
  if (!safe) invalidInput('文件名不能为空；请重新选择文件', '/file');
  const filename = truncName(safe);
  const mimeType = S.attachmentMimeForFilename(safe);
  if (!mimeType) invalidInput(unsupportedTypeMessage(filename), '/file');
  if (!isCompatibleDeclaredMime(i.declaredMime, mimeType))
    invalidInput(`${filename} 的媒体类型不支持或与扩展名不匹配`, '/file');
  const limit = S.attachmentByteLimit(mimeType);
  if (i.declaredSize !== undefined && i.declaredSize > limit)
    invalidInput(sizeLimitMessage(filename, mimeType, limit), '/file');

  const dir = await prepareDir(i.root, stagingSegs(i.businessId), 'businessId');
  const id = crypto.randomUUID();
  const extension = S.attachmentExtension(mimeType);
  const tempData = join(dir, `.tmp-${crypto.randomUUID()}`);
  const destData = join(dir, `${id}${extension}`);
  const tempMeta = join(dir, `.tmp-meta-${crypto.randomUUID()}`);
  const destMeta = join(dir, `${id}.meta.json`);
  const isText = S.isTextAttachment(mimeType);
  const decoder = isText ? new TextDecoder('utf-8', { fatal: true }) : null;
  const hasher = new Bun.CryptoHasher('sha256');
  const headerBuf = Buffer.alloc(12);
  let headerLen = 0;
  let totalBytes = 0;
  let hasNullByte = false;

  const reader = i.stream.getReader();
  const handle = await openNoFollowWrite(tempData);
  let handleClosed = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > limit) invalidInput(sizeLimitMessage(filename, mimeType, limit), '/file');
      hasher.update(value);
      if (headerLen < headerBuf.length) {
        const take = Math.min(headerBuf.length - headerLen, value.byteLength);
        headerBuf.set(value.subarray(0, take), headerLen);
        headerLen += take;
      }
      if (decoder) {
        if (!hasNullByte && value.includes(0)) hasNullByte = true;
        try {
          decoder.decode(value, { stream: true });
        } catch {
          invalidInput(`${filename} 不是有效的 UTF-8 文本，请另存为 UTF-8 后重试`, '/file');
        }
      }
      let written = 0;
      while (written < value.byteLength) {
        const res = await handle.write(value, written, value.byteLength - written);
        written += res.bytesWritten;
      }
    }
    await handle.close();
    handleClosed = true;
    if (totalBytes === 0) invalidInput(`${filename} 内容为空，请重新选择文件`, '/file');
    if (decoder) {
      try {
        decoder.decode();
      } catch {
        invalidInput(`${filename} 不是有效的 UTF-8 文本，请另存为 UTF-8 后重试`, '/file');
      }
      if (hasNullByte) invalidInput(`${filename} 含二进制内容，不能用作文本附件`, '/file');
    } else {
      const problem = fs.validateAttachmentMagic(mimeType, headerBuf.subarray(0, headerLen));
      if (problem) invalidInput(`${filename} ${problem}`, '/file');
    }
    const sha256 = hasher.digest('hex');
    await rename(tempData, destData);
    await chmod(destData, WORKSPACE_FILE_MODE);
    const metaPayload = JSON.stringify({ id, filename, mimeType, size: totalBytes, sha256 });
    const metaHandle = await openNoFollowWrite(tempMeta);
    try {
      await metaHandle.writeFile(metaPayload, 'utf8');
    } finally {
      await metaHandle.close();
    }
    await rename(tempMeta, destMeta);
    await chmod(destMeta, WORKSPACE_FILE_MODE);
    return { id, filename, mimeType, size: totalBytes, sha256, extension };
  } catch (err) {
    await reader.cancel().catch(() => undefined);
    if (!handleClosed) await handle.close().catch(() => undefined);
    await Promise.all([
      rm(tempData, { force: true }),
      rm(destData, { force: true }),
      rm(tempMeta, { force: true }),
      rm(destMeta, { force: true }),
    ]).catch(() => undefined);
    throw err;
  } finally {
    reader.releaseLock();
  }
}

export async function readStagedAttachment(i: {
  root: string;
  businessId: string;
  attachmentId: string;
  maxAgeMs?: number | undefined;
  nowMs?: number | undefined;
}): Promise<LoadedStagedAttachment> {
  if (!UUID_RE.test(i.attachmentId)) invalidInput('附件 id 非法', '/attachmentIds');
  const segs = stagingSegs(i.businessId);
  const metaPath = await fs.trustedPath(
    i.root,
    [...segs, `${i.attachmentId}.meta.json`],
    'attachment',
    'attachmentIds',
  );
  const metaFile = await readRegularNoFollow(metaPath, STAGED_META_MAX_BYTES, STAGED_MISSING_MESSAGE, 'attachmentIds');
  const parsedJson: unknown = (() => {
    try {
      return JSON.parse(metaFile.data.toString('utf8'));
    } catch {
      return null;
    }
  })();
  const parsed = S.messageAttachmentSchema.safeParse(parsedJson);
  if (!parsed.success || parsed.data.id !== i.attachmentId)
    fail('NOT_FOUND', STAGED_MISSING_MESSAGE, { path: '/attachmentIds' });
  const meta = parsed.data;
  const extension = S.attachmentExtension(meta.mimeType);
  const dataPath = await fs.trustedPath(i.root, [...segs, `${meta.id}${extension}`], 'attachment', 'attachmentIds');
  const maxAgeMs = i.maxAgeMs ?? S.STAGED_ATTACHMENT_TTL_MS;
  const nowMs = i.nowMs ?? Date.now();
  if (nowMs - metaFile.mtimeMs > maxAgeMs) {
    await Promise.all([rm(metaPath, { force: true }), rm(dataPath, { force: true })]).catch(() => undefined);
    fail('NOT_FOUND', STAGED_MISSING_MESSAGE, { path: '/attachmentIds' });
  }
  const limit = S.attachmentByteLimit(meta.mimeType);
  if (meta.size > limit) invalidInput(sizeLimitMessage(meta.filename, meta.mimeType, limit), '/attachmentIds');
  const dataFile = await readRegularNoFollow(dataPath, limit, STAGED_MISSING_MESSAGE, 'attachmentIds');
  if (dataFile.data.length !== meta.size || sha256Hex(dataFile.data) !== meta.sha256)
    fail('NOT_FOUND', STAGED_MISSING_MESSAGE, { path: '/attachmentIds' });
  return {
    id: meta.id,
    filename: meta.filename,
    mimeType: meta.mimeType,
    size: dataFile.data.length,
    sha256: meta.sha256,
    extension,
    data: dataFile.data,
    stagedFilePath: dataPath,
    stagedMetaPath: metaPath,
  };
}

export async function commitConversationAttachments(
  i: fs.ConvId & { attachments: readonly CommitAttachmentItem[] },
): Promise<S.MessageAttachment[]> {
  const list = i.attachments;
  if (!list.length) return [];
  assertAttachmentSetLimits(list);
  const dir = await prepareDir(i.root, convSegs(i), 'conversationId');
  const createdDest: string[] = [];
  const moved: Array<{ from: string; to: string }> = [];
  const toCleanupAfter: string[] = [];
  try {
    for (const a of list) {
      const dest = join(dir, `${a.id}${a.extension}`);
      if (a.stagedFilePath && !a.modified) {
        try {
          await rename(a.stagedFilePath, dest);
          moved.push({ from: a.stagedFilePath, to: dest });
        } catch (err) {
          if (!S.hasErrorCode(err, 'EXDEV')) throw err;
          const temp = join(dir, `.tmp-${crypto.randomUUID()}`);
          createdDest.push(temp);
          await writeFile(temp, a.data, { flag: 'wx', mode: WORKSPACE_FILE_MODE });
          await rename(temp, dest);
          createdDest.push(dest);
          toCleanupAfter.push(a.stagedFilePath);
        }
        await chmod(dest, WORKSPACE_FILE_MODE);
      } else {
        const temp = join(dir, `.tmp-${crypto.randomUUID()}`);
        createdDest.push(temp);
        await writeFile(temp, a.data, { flag: 'wx', mode: WORKSPACE_FILE_MODE });
        await rename(temp, dest);
        createdDest.push(dest);
        await chmod(dest, WORKSPACE_FILE_MODE);
        if (a.stagedFilePath) toCleanupAfter.push(a.stagedFilePath);
      }
      if (a.stagedMetaPath) toCleanupAfter.push(a.stagedMetaPath);
    }
  } catch (err) {
    for (const m of moved.reverse()) await rename(m.to, m.from).catch(() => rm(m.to, { force: true }));
    for (const p of createdDest) await rm(p, { force: true }).catch(() => undefined);
    throw err;
  }
  if (toCleanupAfter.length > 0)
    await Promise.all(toCleanupAfter.map((p) => rm(p, { force: true }).catch(() => undefined)));
  return list.map(({ id, filename, mimeType, size, sha256 }) => ({ id, filename, mimeType, size, sha256 }));
}

async function sweepDirExpiredFiles(dir: string, cutoffMs: number): Promise<number> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(enoentNull);
  if (!entries) return 0;
  let removed = 0;
  for (const entry of entries) {
    const full = join(dir, entry.name);
    const info = await fs.lstatOrNull(full);
    if (!info || info.isSymbolicLink() || !info.isFile()) continue;
    if (info.mtimeMs < cutoffMs) {
      await rm(full, { force: true }).catch(() => undefined);
      removed += 1;
    }
  }
  return removed;
}

export async function cleanupExpiredStagedAttachments(i: {
  root: string;
  businessId?: string | undefined;
  maxAgeMs?: number | undefined;
  nowMs?: number | undefined;
}): Promise<number> {
  const maxAgeMs = i.maxAgeMs ?? S.STAGED_ATTACHMENT_TTL_MS;
  const cutoffMs = (i.nowMs ?? Date.now()) - maxAgeMs;
  if (i.businessId !== undefined) {
    const dir = await fs.trustedPath(i.root, stagingSegs(i.businessId), 'attachment', 'businessId').catch(() => null);
    return dir ? sweepDirExpiredFiles(dir, cutoffMs) : 0;
  }
  const base = await fs.trustedPath(i.root, ['_staging'], 'attachment', 'staging').catch(() => null);
  if (!base) return 0;
  const users = await readdir(base, { withFileTypes: true }).catch(enoentNull);
  if (!users) return 0;
  let removed = 0;
  for (const u of users) {
    const uDir = join(base, u.name);
    const info = await fs.lstatOrNull(uDir);
    if (!info || info.isSymbolicLink() || !info.isDirectory()) continue;
    removed += await sweepDirExpiredFiles(uDir, cutoffMs);
  }
  return removed;
}
