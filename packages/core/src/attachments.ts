import { chmod, mkdir, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import * as S from '@agentport/shared';
import * as Bun from 'bun';

import { AGENT_DIR_SLUG_INVALID_MESSAGE, fail, invalidInput } from './errors.js';
import { sha256Hex } from './runtime.js';
import * as fs from './safe-fs.js';
import { WORKSPACE_DIR_MODE, WORKSPACE_FILE_MODE } from './workspace-input.js';

type ChannelId = { root: string; channelId: string; messageId: string };
type DecodedAttachment = {
  id: string;
  filename: string;
  mimeType: S.AttachmentMimeType;
  size: number;
  sha256: string;
  extension: string;
  data: Buffer;
};
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MiB = 1024 * 1024;
const enoentNull = (e: unknown) => (S.hasErrorCode(e, 'ENOENT') ? null : Promise.reject(e));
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

export function decodeAttachmentInput(input: S.ChatAttachmentInput): DecodedAttachment {
  const safe = cleanName(input.filename);
  if (!safe) invalidInput('文件名不能为空；请重新选择文件', '/filename');
  const filename = truncName(safe);
  const mimeType = S.attachmentMimeForFilename(safe);
  if (!mimeType)
    invalidInput(
      `${filename} 的文件类型不支持；请改用知识库，或上传 txt/md/csv/tsv/json/jsonl、图片或 PDF`,
      '/filename',
    );
  const b64 = input.dataBase64;
  const data = /^[A-Za-z0-9+/]*={0,2}$/.test(b64) ? Buffer.from(b64, 'base64') : null;
  if (!data || data.toString('base64').replace(/=+$/, '') !== b64.replace(/=+$/, ''))
    invalidInput(`${filename} 的内容不是规范 base64，请重新选择文件`, '/dataBase64');
  if (!data.length) invalidInput(`${filename} 内容为空，请重新选择文件`, '/dataBase64');
  const limit = S.attachmentByteLimit(mimeType);
  if (data.length > limit) {
    const label = mimeType.startsWith('image/') ? '图片' : mimeType === 'application/pdf' ? 'PDF' : '文本文件';
    invalidInput(`${filename} 超过${label} ${limit / MiB} MiB 上限，请压缩后重试或改用知识库`, '/dataBase64');
  }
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
async function writeSet(root: string, segs: readonly string[], label: string, list: readonly DecodedAttachment[]) {
  if (!list.length) return [];
  if (list.length > S.ATTACHMENT_LIMITS.count)
    invalidInput(`每条消息最多 ${S.ATTACHMENT_LIMITS.count} 个附件`, '/attachments');
  if (list.reduce((s, a) => s + a.size, 0) > S.ATTACHMENT_LIMITS.totalBytes)
    invalidInput(
      `附件合计超过 ${S.ATTACHMENT_LIMITS.totalBytes / MiB} MiB 上限，请减少文件或压缩后重试`,
      '/attachments',
    );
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
