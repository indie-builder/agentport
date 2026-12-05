import { chmod, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import {
  ATTACHMENT_LIMITS,
  type AttachmentMimeType,
  attachmentByteLimit,
  attachmentExtension,
  attachmentMimeForFilename,
  type ChatAttachmentInput,
  hasErrorCode,
  type MessageAttachment,
  messageAttachmentSchema,
  segmentIdPattern,
  slugSchema,
} from '@agentport/shared';
import * as Bun from 'bun';
import { AGENT_DIR_SLUG_INVALID_MESSAGE, fail } from './errors.js';
import { sha256Hex } from './runtime.js';
import {
  assertRegularFile,
  type ConvId,
  lstatOrNull,
  trustedPath,
  validateAttachmentMagic,
} from './safe-fs.js';

type ChannelId = { root: string; channelId: string; messageId: string };
type DecodedAttachment = {
  id: string;
  filename: string;
  mimeType: AttachmentMimeType;
  size: number;
  sha256: string;
  extension: string;
  data: Buffer;
};
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MiB = 1024 * 1024;

export const conversationInputsDir = (i: ConvId): string =>
  join(resolve(i.root), i.slug, 'conversation-inputs', i.conversationId);

const convSegs = (i: ConvId) => {
  if (!slugSchema.safeParse(i.slug).success) {
    fail('INVALID_INPUT', AGENT_DIR_SLUG_INVALID_MESSAGE, { path: '/slug' });
  }
  if (!segmentIdPattern.test(i.conversationId)) {
    fail('INVALID_INPUT', '会话 id 不能用作目录名', { path: '/conversationId' });
  }
  return [i.slug, 'conversation-inputs', i.conversationId];
};

const chanSegs = (i: ChannelId) => {
  if (!segmentIdPattern.test(i.channelId))
    fail('INVALID_INPUT', '频道 id 不能用作目录名', { path: '/channelId' });
  if (!segmentIdPattern.test(i.messageId))
    fail('INVALID_INPUT', '消息 id 不能用作目录名', { path: '/messageId' });
  return ['_channel-inputs', i.channelId, i.messageId];
};

const cleanName = (raw: string) =>
  Array.from(raw)
    .filter((ch) => {
      const c = ch.codePointAt(0) ?? 0;
      return ch !== '/' && ch !== '\\' && !(c <= 0x1f || (c >= 0x7f && c <= 0x9f));
    })
    .join('')
    .trim();
const truncName = (v: string) => Array.from(v).slice(0, ATTACHMENT_LIMITS.filenameChars).join('');
export const displayAttachmentFilename = (raw: string): string => truncName(cleanName(raw));

export function decodeAttachmentInput(input: ChatAttachmentInput): DecodedAttachment {
  const safe = cleanName(input.filename);
  if (!safe) fail('INVALID_INPUT', '文件名不能为空；请重新选择文件', { path: '/filename' });
  const filename = truncName(safe);
  const mimeType = attachmentMimeForFilename(safe);
  if (!mimeType) {
    fail(
      'INVALID_INPUT',
      `${filename} 的文件类型不支持；请改用知识库，或上传 txt/md/csv/tsv/json/jsonl、图片或 PDF`,
      { path: '/filename' },
    );
  }
  const b64 = input.dataBase64;
  const data = /^[A-Za-z0-9+/]*={0,2}$/.test(b64) ? Buffer.from(b64, 'base64') : null;
  if (!data || data.toString('base64').replace(/=+$/, '') !== b64.replace(/=+$/, '')) {
    fail('INVALID_INPUT', `${filename} 的内容不是规范 base64，请重新选择文件`, {
      path: '/dataBase64',
    });
  }
  if (data.length === 0)
    fail('INVALID_INPUT', `${filename} 内容为空，请重新选择文件`, { path: '/dataBase64' });
  const limit = attachmentByteLimit(mimeType);
  if (data.length > limit) {
    const label = mimeType.startsWith('image/')
      ? '图片'
      : mimeType === 'application/pdf'
        ? 'PDF'
        : '文本文件';
    fail(
      'INVALID_INPUT',
      `${filename} 超过${label} ${limit / MiB} MiB 上限，请压缩后重试或改用知识库`,
      {
        path: '/dataBase64',
      },
    );
  }
  const problem = validateAttachmentMagic(mimeType, data);
  if (problem) fail('INVALID_INPUT', `${filename} ${problem}`, { path: '/dataBase64' });
  return {
    id: crypto.randomUUID(),
    filename,
    mimeType,
    size: data.length,
    sha256: sha256Hex(data),
    extension: attachmentExtension(mimeType),
    data,
  };
}

async function existingDir(root: string, segs: readonly string[]): Promise<string | null> {
  const logical = resolve(root);
  const physRoot = await realpath(logical).catch((e: unknown) =>
    hasErrorCode(e, 'ENOENT') ? null : Promise.reject(e),
  );
  if (!physRoot) return null;
  let phys = physRoot;
  for (const s of segs) {
    phys = join(phys, s);
    const info = await lstatOrNull(phys);
    if (!info || info.isSymbolicLink() || !info.isDirectory()) return null;
    const actual = await realpath(phys).catch((e: unknown) =>
      hasErrorCode(e, 'ENOENT') ? null : Promise.reject(e),
    );
    if (!actual || (actual !== physRoot && !actual.startsWith(`${physRoot}${sep}`))) return null;
  }
  return join(logical, ...segs);
}

async function prepareDir(root: string, segs: readonly string[], label: string): Promise<string> {
  await mkdir(resolve(root), { recursive: true, mode: 0o700 });
  await trustedPath(root, segs, 'attachment', label);
  const dir = join(resolve(root), ...segs);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(join(resolve(root), ...segs.slice(0, -1)), 0o700);
  await chmod(dir, 0o700);
  await trustedPath(root, segs, 'attachment', label);
  return dir;
}

async function writeFiles(dir: string, files: ReadonlyArray<{ name: string; data: Uint8Array }>) {
  const written: string[] = [];
  const temps: string[] = [];
  try {
    for (const f of files) {
      const dest = join(dir, f.name);
      const temp = join(dir, `.tmp-${crypto.randomUUID()}`);
      temps.push(temp);
      await writeFile(temp, f.data, { flag: 'wx', mode: 0o600 });
      await rename(temp, dest);
      written.push(dest);
      await chmod(dest, 0o600);
    }
  } catch (err) {
    for (const p of [...temps, ...written]) await rm(p, { force: true });
    throw err;
  }
}

async function writeSet(
  root: string,
  segs: readonly string[],
  label: string,
  list: readonly DecodedAttachment[],
) {
  if (list.length === 0) return [];
  if (list.length > ATTACHMENT_LIMITS.count) {
    fail('INVALID_INPUT', `每条消息最多 ${ATTACHMENT_LIMITS.count} 个附件`, {
      path: '/attachments',
    });
  }
  if (list.reduce((s, a) => s + a.size, 0) > ATTACHMENT_LIMITS.totalBytes) {
    fail(
      'INVALID_INPUT',
      `附件合计超过 ${ATTACHMENT_LIMITS.totalBytes / MiB} MiB 上限，请减少文件或压缩后重试`,
      { path: '/attachments' },
    );
  }
  const dir = await prepareDir(root, segs, label);
  await writeFiles(
    dir,
    list.map((a) => ({ name: `${a.id}${a.extension}`, data: a.data })),
  );
  return list.map(({ id, filename, mimeType, size, sha256 }) => ({
    id,
    filename,
    mimeType,
    size,
    sha256,
  }));
}

async function readAt(root: string, segs: readonly string[], attachment: MessageAttachment) {
  const parsed = messageAttachmentSchema.safeParse(attachment);
  if (!parsed.success) fail('INVALID_INPUT', '附件元数据非法', { path: '/attachment' });
  const { id, filename, mimeType } = parsed.data;
  const full = await trustedPath(
    root,
    [...segs, `${id}${attachmentExtension(mimeType)}`],
    'attachment',
    'attachmentId',
  );
  await assertRegularFile(full, 'attachment', 'attachmentId');
  return { data: await readFile(full), filename, mimeType };
}

export const writeConversationAttachments = (
  i: ConvId &
    ({ inputs: readonly ChatAttachmentInput[] } | { attachments: readonly DecodedAttachment[] }),
): Promise<MessageAttachment[]> =>
  writeSet(
    i.root,
    convSegs(i),
    'conversationId',
    'inputs' in i ? i.inputs.map(decodeAttachmentInput) : i.attachments,
  );

export const readConversationAttachment = (i: ConvId & { attachment: MessageAttachment }) =>
  readAt(i.root, convSegs(i), i.attachment);

export async function copyConversationInputs(i: {
  root: string;
  slug: string;
  sourceConversationId: string;
  targetConversationId: string;
  attachmentIds: readonly string[];
}): Promise<void> {
  const ids = [...new Set(i.attachmentIds)];
  if (ids.length === 0) return;
  for (const id of ids)
    if (!UUID_RE.test(id)) fail('INVALID_INPUT', '附件 id 非法', { path: '/attachmentIds' });
  if (i.sourceConversationId === i.targetConversationId) return;
  const srcDir = await trustedPath(
    i.root,
    convSegs({ root: i.root, slug: i.slug, conversationId: i.sourceConversationId }),
    'attachment',
    'sourceConversationId',
  );
  const entries = await readdir(srcDir, { withFileTypes: true }).catch((e: unknown) =>
    hasErrorCode(e, 'ENOENT')
      ? fail('NOT_FOUND', '源会话没有可复制的附件', { path: '/sourceConversationId' })
      : Promise.reject(e),
  );
  const byId = new Map<string, string>();
  for (const e of entries) {
    const dot = e.isFile() ? e.name.indexOf('.') : -1;
    if (dot > 0) byId.set(e.name.slice(0, dot), e.name);
  }
  const files: Array<{ name: string; data: Uint8Array }> = [];
  for (const id of ids) {
    const name = byId.get(id);
    if (!name) fail('NOT_FOUND', `源会话缺少附件 ${id}，无法创建分支`, { path: '/attachmentIds' });
    const full = join(srcDir, name);
    await assertRegularFile(
      full,
      'attachment',
      'attachmentIds',
      `源会话缺少附件 ${id}，无法创建分支`,
    );
    files.push({ name, data: await Bun.file(full).bytes() });
  }
  const dir = await prepareDir(
    i.root,
    convSegs({ root: i.root, slug: i.slug, conversationId: i.targetConversationId }),
    'targetConversationId',
  );
  await writeFiles(dir, files);
}

export async function removeConversationInputs(i: ConvId): Promise<void> {
  if (!slugSchema.safeParse(i.slug).success || !segmentIdPattern.test(i.conversationId)) return;
  const dir = await existingDir(i.root, [i.slug, 'conversation-inputs', i.conversationId]);
  if (dir) await rm(dir, { recursive: true, force: true });
}

export const writeChannelAttachments = (
  i: ChannelId & { inputs: readonly ChatAttachmentInput[] },
) => writeSet(i.root, chanSegs(i), 'messageId', i.inputs.map(decodeAttachmentInput));

export const readChannelAttachment = (i: ChannelId & { attachment: MessageAttachment }) =>
  readAt(i.root, chanSegs(i), i.attachment);

export async function copyChannelAttachmentsToConversation(
  i: ChannelId & {
    slug: string;
    conversationId: string;
    attachments: readonly MessageAttachment[];
  },
): Promise<void> {
  if (i.attachments.length === 0) return;
  const segs = chanSegs(i);
  const files = await Promise.all(
    i.attachments.map(async (a) => ({
      name: `${a.id}${attachmentExtension(a.mimeType)}`,
      data: (await readAt(i.root, segs, a)).data,
    })),
  );
  const dir = await prepareDir(
    i.root,
    convSegs({ root: i.root, slug: i.slug, conversationId: i.conversationId }),
    'conversationId',
  );
  await writeFiles(dir, files);
}

export async function removeChannelInputs(i: ChannelId): Promise<void> {
  if (!segmentIdPattern.test(i.channelId) || !segmentIdPattern.test(i.messageId)) return;
  const dir = await existingDir(i.root, chanSegs(i));
  if (dir) await rm(dir, { recursive: true, force: true });
}
