import { readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  ATTACHMENT_LIMITS,
  type AttachmentMimeType,
  attachmentExtension,
  type ChatAttachmentInput,
  hasErrorCode,
  type MessageAttachment,
  messageAttachmentSchema,
  segmentIdPattern,
  slugSchema,
} from '@agentport/shared';
import {
  type DecodedConversationAttachment,
  decodeAttachmentInput,
  displayAttachmentFilename,
} from './attachments-codec.js';
import { AGENT_DIR_SLUG_INVALID_MESSAGE } from './domain-messages.js';
import { fail } from './errors.js';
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

export { decodeAttachmentInput, displayAttachmentFilename };

const INPUTS_DIR = 'conversation-inputs';
const CHANNEL_INPUTS_DIR = '_channel-inputs';
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MiB = 1024 * 1024;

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

interface ConversationInputsIdentity {
  root: string;
  slug: string;
  conversationId: string;
}

interface ChannelInputsIdentity {
  root: string;
  channelId: string;
  messageId: string;
}

export const conversationInputsDir = (input: ConversationInputsIdentity): string =>
  join(resolve(input.root), input.slug, INPUTS_DIR, input.conversationId);

function assertSegmentId(value: string, field: string, label: string): string {
  if (!segmentIdPattern.test(value))
    fail('INVALID_INPUT', `${label} id 不能用作目录名`, { path: `/${field}` });
  return value;
}

function conversationSegments(input: ConversationInputsIdentity): string[] {
  if (!slugSchema.safeParse(input.slug).success)
    fail('INVALID_INPUT', AGENT_DIR_SLUG_INVALID_MESSAGE, { path: '/slug' });
  return [input.slug, INPUTS_DIR, assertSegmentId(input.conversationId, 'conversationId', '会话')];
}

function channelSegments(input: ChannelInputsIdentity): string[] {
  return [
    CHANNEL_INPUTS_DIR,
    assertSegmentId(input.channelId, 'channelId', '频道'),
    assertSegmentId(input.messageId, 'messageId', '消息'),
  ];
}

const trustInputPath = (root: string, segments: string[], label: string) =>
  resolveTrustedPath({ root, segments, label, messages: ATTACHMENT_PATH_MESSAGES });

async function writeInputFiles(
  root: string,
  segments: string[],
  label: string,
  files: ReadonlyArray<{ name: string; data: Uint8Array }>,
): Promise<void> {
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
  decoded: readonly DecodedConversationAttachment[],
): Promise<MessageAttachment[]> {
  if (decoded.length === 0) return [];
  if (decoded.length > ATTACHMENT_LIMITS.count) {
    fail('INVALID_INPUT', `每条消息最多 ${ATTACHMENT_LIMITS.count} 个附件`, {
      path: '/attachments',
    });
  }
  const totalBytes = decoded.reduce((sum, attachment) => sum + attachment.size, 0);
  if (totalBytes > ATTACHMENT_LIMITS.totalBytes) {
    fail(
      'INVALID_INPUT',
      `附件合计超过 ${ATTACHMENT_LIMITS.totalBytes / MiB} MiB 上限，请减少文件或压缩后重试`,
      {
        path: '/attachments',
      },
    );
  }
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

async function readAttachmentAt(
  root: string,
  segments: string[],
  attachment: MessageAttachment,
): Promise<{ data: Buffer; filename: string; mimeType: AttachmentMimeType }> {
  const parsed = messageAttachmentSchema.safeParse(attachment);
  if (!parsed.success) fail('INVALID_INPUT', '附件元数据非法', { path: '/attachment' });
  const { id, filename, mimeType } = parsed.data;
  const full = await trustInputPath(
    root,
    [...segments, `${id}${attachmentExtension(mimeType)}`],
    'attachmentId',
  );
  return {
    data: await readRegularFile(full, '/attachmentId', ATTACHMENT_FILE_MESSAGES),
    filename,
    mimeType,
  };
}

export async function writeConversationAttachments(
  input: ConversationInputsIdentity &
    (
      | { inputs: readonly ChatAttachmentInput[] }
      | { attachments: readonly DecodedConversationAttachment[] }
    ),
): Promise<MessageAttachment[]> {
  return writeAttachmentSet(
    input.root,
    conversationSegments(input),
    'conversationId',
    'inputs' in input ? input.inputs.map(decodeAttachmentInput) : input.attachments,
  );
}

export async function readConversationAttachment(
  input: ConversationInputsIdentity & { attachment: MessageAttachment },
): Promise<{ data: Buffer; filename: string; mimeType: AttachmentMimeType }> {
  return readAttachmentAt(input.root, conversationSegments(input), input.attachment);
}

export async function copyConversationInputs(input: {
  root: string;
  slug: string;
  sourceConversationId: string;
  targetConversationId: string;
  attachmentIds: readonly string[];
}): Promise<void> {
  const ids = [...new Set(input.attachmentIds)];
  if (ids.length === 0) return;
  for (const id of ids)
    if (!uuidPattern.test(id)) fail('INVALID_INPUT', '附件 id 非法', { path: '/attachmentIds' });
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
  const entries = await readdir(sourceDir, { withFileTypes: true }).catch((error: unknown) => {
    if (hasErrorCode(error, 'ENOENT'))
      fail('NOT_FOUND', '源会话没有可复制的附件', { path: '/sourceConversationId' });
    throw error;
  });
  const byId = new Map<string, string>();
  for (const entry of entries) {
    const dot = entry.isFile() ? entry.name.indexOf('.') : -1;
    if (dot > 0) byId.set(entry.name.slice(0, dot), entry.name);
  }

  const files: Array<{ name: string; data: Uint8Array }> = [];
  for (const id of ids) {
    const name = byId.get(id);
    if (name === undefined)
      fail('NOT_FOUND', `源会话缺少附件 ${id}，无法创建分支`, { path: '/attachmentIds' });
    files.push({
      name,
      data: await readRegularFile(
        join(sourceDir, name),
        '/attachmentIds',
        ATTACHMENT_FILE_MESSAGES,
      ),
    });
  }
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
  if (!slugSchema.safeParse(input.slug).success || !segmentIdPattern.test(input.conversationId))
    return;
  const dir = await existingSafeDirectory(input.root, [
    input.slug,
    INPUTS_DIR,
    input.conversationId,
  ]);
  if (dir !== null) await removeQuietly(dir);
}

export async function writeChannelAttachments(
  input: ChannelInputsIdentity & { inputs: readonly ChatAttachmentInput[] },
): Promise<MessageAttachment[]> {
  return writeAttachmentSet(
    input.root,
    channelSegments(input),
    'messageId',
    input.inputs.map(decodeAttachmentInput),
  );
}

export async function readChannelAttachment(
  input: ChannelInputsIdentity & { attachment: MessageAttachment },
): Promise<{ data: Buffer; filename: string; mimeType: AttachmentMimeType }> {
  return readAttachmentAt(input.root, channelSegments(input), input.attachment);
}

export async function copyChannelAttachmentsToConversation(
  input: ChannelInputsIdentity & {
    slug: string;
    conversationId: string;
    attachments: readonly MessageAttachment[];
  },
): Promise<void> {
  if (input.attachments.length === 0) return;
  const segments = channelSegments(input);
  const files: Array<{ name: string; data: Buffer }> = [];
  for (const attachment of input.attachments) {
    const file = await readAttachmentAt(input.root, segments, attachment);
    files.push({
      name: `${attachment.id}${attachmentExtension(attachment.mimeType)}`,
      data: file.data,
    });
  }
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
  if (!segmentIdPattern.test(input.channelId) || !segmentIdPattern.test(input.messageId)) return;
  const dir = await existingSafeDirectory(input.root, channelSegments(input));
  if (dir !== null) await removeQuietly(dir);
}
