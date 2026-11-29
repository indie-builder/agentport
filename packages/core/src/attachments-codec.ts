import {
  ATTACHMENT_LIMITS,
  type AttachmentMimeType,
  attachmentByteLimit,
  attachmentExtension,
  attachmentMimeForFilename,
  type ChatAttachmentInput,
} from '@agentport/shared';
import { fail } from './errors.js';
import { sha256Hex } from './hash.js';

const MiB = 1024 * 1024;

export interface DecodedConversationAttachment {
  id: string;
  filename: string;
  mimeType: AttachmentMimeType;
  size: number;
  sha256: string;
  extension: string;
  data: Buffer;
}

function cleanFilename(raw: string): string {
  return Array.from(raw)
    .filter((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return ch !== '/' && ch !== '\\' && !(code <= 0x1f || (code >= 0x7f && code <= 0x9f));
    })
    .join('')
    .trim();
}

export const displayAttachmentFilename = (raw: string): string =>
  Array.from(cleanFilename(raw)).slice(0, ATTACHMENT_LIMITS.filenameChars).join('');

const hasPrefix = (data: Buffer, sig: readonly number[]) =>
  data.length >= sig.length && sig.every((byte, i) => data[i] === byte);

const MAGIC_CHECKS: Partial<
  Record<AttachmentMimeType, { test: (d: Buffer) => boolean; msg: string }>
> = {
  'image/png': {
    test: (d) => hasPrefix(d, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    msg: '不是有效的 PNG 图片，请确认文件未损坏',
  },
  'image/jpeg': {
    test: (d) => hasPrefix(d, [0xff, 0xd8, 0xff]),
    msg: '不是有效的 JPEG 图片，请确认文件未损坏',
  },
  'image/gif': {
    test: (d) => /^GIF8[79]a/.test(d.subarray(0, 6).toString('latin1')),
    msg: '不是有效的 GIF 图片，请确认文件未损坏',
  },
  'image/webp': {
    test: (d) =>
      d.length >= 12 &&
      d.subarray(0, 4).toString('latin1') === 'RIFF' &&
      d.subarray(8, 12).toString('latin1') === 'WEBP',
    msg: '不是有效的 WebP 图片，请确认文件未损坏',
  },
  'application/pdf': {
    test: (d) => d.subarray(0, 5).toString('latin1') === '%PDF-',
    msg: '不是有效的 PDF 文件，请确认文件未损坏',
  },
};

function contentProblem(mimeType: AttachmentMimeType, data: Buffer): string | null {
  const check = MAGIC_CHECKS[mimeType];
  if (check) return check.test(data) ? null : check.msg;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    return '不是有效的 UTF-8 文本，请另存为 UTF-8 后重试';
  }
  return data.includes(0) ? '含二进制内容，不能用作文本附件' : null;
}

export function decodeAttachmentInput(input: ChatAttachmentInput): DecodedConversationAttachment {
  const safeFilename = cleanFilename(input.filename);
  if (safeFilename.length === 0)
    fail('INVALID_INPUT', '文件名不能为空；请重新选择文件', { path: '/filename' });
  const filename = Array.from(safeFilename).slice(0, ATTACHMENT_LIMITS.filenameChars).join('');
  const mimeType = attachmentMimeForFilename(safeFilename);
  if (mimeType === null) {
    fail(
      'INVALID_INPUT',
      `${filename} 的文件类型不支持；请改用知识库，或上传 txt/md/csv/tsv/json/jsonl、图片或 PDF`,
      { path: '/filename' },
    );
  }
  const data = /^[A-Za-z0-9+/]*={0,2}$/.test(input.dataBase64)
    ? Buffer.from(input.dataBase64, 'base64')
    : null;
  // 解码再编码能挡掉 Buffer 默认的宽松解析（缺位、掺字符都会在这里不一致）。
  if (
    data === null ||
    data.toString('base64').replace(/=+$/, '') !== input.dataBase64.replace(/=+$/, '')
  ) {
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
  const problem = contentProblem(mimeType, data);
  if (problem !== null) fail('INVALID_INPUT', `${filename} ${problem}`, { path: '/dataBase64' });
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
