import { readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import * as s from '@agentport/shared';
import { AGENT_DIR_SLUG_INVALID_MESSAGE, fail, invalidInput } from './errors.js';
import { sha256Hex } from './mcp-json.js';
import {
  existingSafeDirectory,
  prepareSafeDirectory,
  readRegularFile,
  removeQuietly,
  resolveTrustedPath,
  type SafeFileMessages,
  type SafePathMessages,
  writeFilesAtomic,
} from './safe-fs.js';

const INPUTS_DIR = 'conversation-inputs';
const CHANNEL_INPUTS_DIR = '_channel-inputs';
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MiB = 1024 * 1024;
type DecodedAttachment = s.MessageAttachment & { extension: string; data: Buffer };

const cleanFilename = (raw: string) =>
  Array.from(raw)
    .filter((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return ch !== '/' && ch !== '\\' && !(code <= 0x1f || (code >= 0x7f && code <= 0x9f));
    })
    .join('')
    .trim();
export const displayAttachmentFilename = (raw: string) =>
  Array.from(cleanFilename(raw)).slice(0, s.ATTACHMENT_LIMITS.filenameChars).join('');
const hasBytes = (d: Buffer, sig: readonly number[], off = 0) =>
  d.length >= off + sig.length && sig.every((byte, i) => d[off + i] === byte);
const MAGIC_CHECKS: Partial<
  Record<s.AttachmentMimeType, [test: (d: Buffer) => boolean, msg: string]>
> = {
  'image/png': [(d) => hasBytes(d, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 'PNG 图片'],
  'image/jpeg': [(d) => hasBytes(d, [0xff, 0xd8, 0xff]), 'JPEG 图片'],
  'image/gif': [(d) => /^GIF8[79]a/.test(d.subarray(0, 6).toString('latin1')), 'GIF 图片'],
  'image/webp': [
    (d) =>
      d.length >= 12 &&
      d.subarray(0, 4).toString('latin1') === 'RIFF' &&
      d.subarray(8, 12).toString('latin1') === 'WEBP',
    'WebP 图片',
  ],
  'application/pdf': [(d) => d.subarray(0, 5).toString('latin1') === '%PDF-', 'PDF 文件'],
};

function contentProblem(mimeType: s.AttachmentMimeType, data: Buffer) {
  const check = MAGIC_CHECKS[mimeType];
  if (check) return check[0](data) ? null : `不是有效的 ${check[1]}，请确认文件未损坏`;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    return '不是有效的 UTF-8 文本，请另存为 UTF-8 后重试';
  }
  return data.includes(0) ? '含二进制内容，不能用作文本附件' : null;
}

export function decodeAttachmentInput(input: s.ChatAttachmentInput): DecodedAttachment {
  const safeFilename = cleanFilename(input.filename);
  if (safeFilename.length === 0) invalidInput('文件名不能为空；请重新选择文件', '/filename');
  const filename = Array.from(safeFilename).slice(0, s.ATTACHMENT_LIMITS.filenameChars).join('');
  const mimeType = s.attachmentMimeForFilename(safeFilename);
  if (mimeType === null)
    invalidInput(
      `${filename} 的文件类型不支持；请改用知识库，或上传 txt/md/csv/tsv/json/jsonl、图片或 PDF`,
      '/filename',
    );
  const data = /^[A-Za-z0-9+/]*={0,2}$/.test(input.dataBase64)
    ? Buffer.from(input.dataBase64, 'base64')
    : null;
  // 解码再编码挡掉 Buffer 默认的宽松解析。
  if (
    data === null ||
    data.toString('base64').replace(/=+$/, '') !== input.dataBase64.replace(/=+$/, '')
  )
    invalidInput(`${filename} 的内容不是规范 base64，请重新选择文件`, '/dataBase64');
  if (data.length === 0) invalidInput(`${filename} 内容为空，请重新选择文件`, '/dataBase64');
  const limit = s.attachmentByteLimit(mimeType);
  if (data.length > limit) {
    const label = mimeType.startsWith('image/')
      ? '图片'
      : mimeType === 'application/pdf'
        ? 'PDF'
        : '文本文件';
    invalidInput(
      `${filename} 超过${label} ${limit / MiB} MiB 上限，请压缩后重试或改用知识库`,
      '/dataBase64',
    );
  }
  const problem = contentProblem(mimeType, data);
  if (problem !== null) invalidInput(`${filename} ${problem}`, '/dataBase64');
  return {
    id: crypto.randomUUID(),
    filename,
    mimeType,
    size: data.length,
    sha256: sha256Hex(data),
    extension: s.attachmentExtension(mimeType),
    data,
  };
}

const ATTACHMENT_PATH_MESSAGES: SafePathMessages = {
  missingRoot: '工作区根目录不存在',
  link: '附件路径不能经过符号链接',
  outside: '附件路径越界',
};
const ATTACHMENT_FILE_MESSAGES: SafeFileMessages = {
  missing: '附件不存在，可能已被删除',
  notRegular: '附件文件不是普通文件',
  hardlink: '附件文件不允许硬链接',
};
type ConversationInputsIdentity = { root: string; slug: string; conversationId: string };
type ChannelInputsIdentity = { root: string; channelId: string; messageId: string };

export const conversationInputsDir = (input: ConversationInputsIdentity) =>
  join(resolve(input.root), input.slug, INPUTS_DIR, input.conversationId);
const assertSegmentId = (value: string, field: string, label: string) =>
  s.segmentIdPattern.test(value) ? value : invalidInput(`${label} id 不能用作目录名`, `/${field}`);
function conversationSegments(input: ConversationInputsIdentity) {
  if (!s.slugSchema.safeParse(input.slug).success)
    invalidInput(AGENT_DIR_SLUG_INVALID_MESSAGE, '/slug');
  return [input.slug, INPUTS_DIR, assertSegmentId(input.conversationId, 'conversationId', '会话')];
}
const channelSegments = (input: ChannelInputsIdentity) => [
  CHANNEL_INPUTS_DIR,
  assertSegmentId(input.channelId, 'channelId', '频道'),
  assertSegmentId(input.messageId, 'messageId', '消息'),
];
const trustInputPath = (root: string, segments: string[], label: string) =>
  resolveTrustedPath({ root, segments, label, messages: ATTACHMENT_PATH_MESSAGES });
async function writeInputFiles(
  root: string,
  segments: string[],
  label: string,
  files: ReadonlyArray<{ name: string; data: Uint8Array }>,
) {
  const dir = await prepareSafeDirectory({
    root,
    segments,
    label,
    mode: 0o700,
    messages: ATTACHMENT_PATH_MESSAGES,
  });
  await writeFilesAtomic(dir, files);
}

async function writeAttachmentSet(
  root: string,
  segments: string[],
  label: string,
  decoded: readonly DecodedAttachment[],
): Promise<s.MessageAttachment[]> {
  if (decoded.length === 0) return [];
  if (decoded.length > s.ATTACHMENT_LIMITS.count)
    invalidInput(`每条消息最多 ${s.ATTACHMENT_LIMITS.count} 个附件`, '/attachments');
  if (decoded.reduce((sum, x) => sum + x.size, 0) > s.ATTACHMENT_LIMITS.totalBytes)
    invalidInput(
      `附件合计超过 ${s.ATTACHMENT_LIMITS.totalBytes / MiB} MiB 上限，请减少文件或压缩后重试`,
      '/attachments',
    );
  await writeInputFiles(
    root,
    segments,
    label,
    decoded.map((a) => ({ name: `${a.id}${a.extension}`, data: a.data })),
  );
  return decoded.map(({ id, filename, mimeType, size, sha256 }) => ({
    id,
    filename,
    mimeType,
    size,
    sha256,
  }));
}

async function readAttachmentAt(root: string, segments: string[], attachment: s.MessageAttachment) {
  const parsed = s.messageAttachmentSchema.safeParse(attachment);
  if (!parsed.success) invalidInput('附件元数据非法', '/attachment');
  const { id, filename, mimeType } = parsed.data;
  const full = await trustInputPath(
    root,
    [...segments, `${id}${s.attachmentExtension(mimeType)}`],
    'attachmentId',
  );
  return {
    data: await readRegularFile(full, '/attachmentId', ATTACHMENT_FILE_MESSAGES),
    filename,
    mimeType,
  };
}

export const writeConversationAttachments = (
  input: ConversationInputsIdentity &
    ({ inputs: readonly s.ChatAttachmentInput[] } | { attachments: readonly DecodedAttachment[] }),
) =>
  writeAttachmentSet(
    input.root,
    conversationSegments(input),
    'conversationId',
    'inputs' in input ? input.inputs.map(decodeAttachmentInput) : input.attachments,
  );
export const readConversationAttachment = (
  input: ConversationInputsIdentity & { attachment: s.MessageAttachment },
) => readAttachmentAt(input.root, conversationSegments(input), input.attachment);

export async function copyConversationInputs(input: {
  root: string;
  slug: string;
  sourceConversationId: string;
  targetConversationId: string;
  attachmentIds: readonly string[];
}): Promise<void> {
  const ids = [...new Set(input.attachmentIds)];
  if (ids.length === 0) return;
  for (const id of ids) if (!uuidPattern.test(id)) invalidInput('附件 id 非法', '/attachmentIds');
  if (input.sourceConversationId === input.targetConversationId) return;
  const sourceDir = await trustInputPath(
    input.root,
    conversationSegments({
      root: input.root,
      slug: input.slug,
      conversationId: input.sourceConversationId,
    }),
    'sourceConversationId',
  );
  const entries = await readdir(sourceDir, { withFileTypes: true }).catch((e: unknown) =>
    s.hasErrorCode(e, 'ENOENT')
      ? fail('NOT_FOUND', '源会话没有可复制的附件', { path: '/sourceConversationId' })
      : Promise.reject(e),
  );
  const byId = new Map<string, string>();
  for (const entry of entries) {
    const dot = entry.isFile() ? entry.name.indexOf('.') : -1;
    if (dot > 0) byId.set(entry.name.slice(0, dot), entry.name);
  }
  const files = await Promise.all(
    ids.map(async (id) => {
      const name = byId.get(id);
      if (name === undefined)
        fail('NOT_FOUND', `源会话缺少附件 ${id}，无法创建分支`, { path: '/attachmentIds' });
      return {
        name,
        data: await readRegularFile(
          join(sourceDir, name),
          '/attachmentIds',
          ATTACHMENT_FILE_MESSAGES,
        ),
      };
    }),
  );
  await writeInputFiles(
    input.root,
    conversationSegments({
      root: input.root,
      slug: input.slug,
      conversationId: input.targetConversationId,
    }),
    'targetConversationId',
    files,
  );
}

export async function removeConversationInputs(input: ConversationInputsIdentity): Promise<void> {
  if (!s.slugSchema.safeParse(input.slug).success || !s.segmentIdPattern.test(input.conversationId))
    return;
  const dir = await existingSafeDirectory(input.root, [
    input.slug,
    INPUTS_DIR,
    input.conversationId,
  ]);
  if (dir !== null) await removeQuietly(dir);
}

export const writeChannelAttachments = (
  input: ChannelInputsIdentity & { inputs: readonly s.ChatAttachmentInput[] },
) =>
  writeAttachmentSet(
    input.root,
    channelSegments(input),
    'messageId',
    input.inputs.map(decodeAttachmentInput),
  );
export const readChannelAttachment = (
  input: ChannelInputsIdentity & { attachment: s.MessageAttachment },
) => readAttachmentAt(input.root, channelSegments(input), input.attachment);

export async function copyChannelAttachmentsToConversation(
  input: ChannelInputsIdentity & {
    slug: string;
    conversationId: string;
    attachments: readonly s.MessageAttachment[];
  },
): Promise<void> {
  if (input.attachments.length === 0) return;
  const segments = channelSegments(input);
  const files = await Promise.all(
    input.attachments.map(async (att) => ({
      name: `${att.id}${s.attachmentExtension(att.mimeType)}`,
      data: (await readAttachmentAt(input.root, segments, att)).data,
    })),
  );
  await writeInputFiles(
    input.root,
    conversationSegments({
      root: input.root,
      slug: input.slug,
      conversationId: input.conversationId,
    }),
    'conversationId',
    files,
  );
}

export async function removeChannelInputs(input: ChannelInputsIdentity): Promise<void> {
  if (!s.segmentIdPattern.test(input.channelId) || !s.segmentIdPattern.test(input.messageId))
    return;
  const dir = await existingSafeDirectory(input.root, channelSegments(input));
  if (dir !== null) await removeQuietly(dir);
}
