import { z } from 'zod';
import * as h from './schema-helpers.js';

const { cursorPageSchema, terminalRunStatusSchema } = h;

const {
  obj: o,
  strictObj: so,
  str: s,
  bool: b,
  int: i,
  reqStr: rs,
  nonNegInt: nn,
  posInt: pi,
  arr: a,
  en,
  sha256Schema,
  rsf,
  sf,
  nsf,
} = h;
const KiB = 1024;
const MiB = 1024 * KiB;
export const ATTACHMENT_LIMITS = {
  count: 5,
  totalBytes: 10 * MiB,
  textBytes: 1 * MiB,
  imageBytes: 5 * MiB,
  pdfBytes: 10 * MiB,
  filenameChars: 120,
  messageBytes: 64 * KiB,
  bodyBytes: 16 * MiB,
} as const;

const mimeA = ['text/plain', 'text/markdown', 'text/csv', 'text/tab-separated-values'] as const;
const mimeB = ['application/json', 'application/x-ndjson', 'image/png', 'image/jpeg'] as const;
const mimeC = ['image/gif', 'image/webp', 'application/pdf'] as const;
export const attachmentMimeTypeSchema = en([...mimeA, ...mimeB, ...mimeC]);
export type AttachmentMimeType = z.infer<typeof attachmentMimeTypeSchema>;

const MIME_TABLE =
  'txt=text/plain md=text/markdown csv=text/csv tsv=text/tab-separated-values ' +
  'json=application/json jsonl=application/x-ndjson png=image/png jpg=image/jpeg ' +
  'jpeg=image/jpeg gif=image/gif webp=image/webp pdf=application/pdf';
const EXTENSION_MIME = new Map<string, AttachmentMimeType>();
const MIME_EXTENSION = {} as Record<AttachmentMimeType, string>;
for (const entry of MIME_TABLE.split(' ')) {
  const [ext = '', mime = ''] = entry.split('=');
  EXTENSION_MIME.set(ext, mime as AttachmentMimeType);
  if (ext !== 'jpeg') MIME_EXTENSION[mime as AttachmentMimeType] = `.${ext}`;
}

export function attachmentMimeForFilename(filename: string) {
  const base = filename.slice(Math.max(filename.lastIndexOf('/'), filename.lastIndexOf('\\')) + 1);
  const dot = base.lastIndexOf('.');
  return dot <= 0 || dot === base.length - 1
    ? null
    : (EXTENSION_MIME.get(base.slice(dot + 1).toLowerCase()) ?? null);
}
export const attachmentExtension = (mime: AttachmentMimeType) => MIME_EXTENSION[mime];
export const isTextAttachment = (m: AttachmentMimeType) =>
  m.startsWith('text/') || m === 'application/json' || m === 'application/x-ndjson';
export const attachmentByteLimit = (m: AttachmentMimeType) =>
  m.startsWith('image/')
    ? ATTACHMENT_LIMITS.imageBytes
    : m === 'application/pdf'
      ? ATTACHMENT_LIMITS.pdfBytes
      : ATTACHMENT_LIMITS.textBytes;

export const chatAttachmentInputSchema = so({
  filename: s.min(1, '附件文件名不能为空'),
  dataBase64: s.min(1, '附件内容不能为空'),
});
export type ChatAttachmentInput = z.infer<typeof chatAttachmentInputSchema>;
export const chatAttachmentInputsSchema = a(chatAttachmentInputSchema).max(
  ATTACHMENT_LIMITS.count,
  `每条消息最多 ${ATTACHMENT_LIMITS.count} 个附件`,
);
export const messageAttachmentSchema = o({
  id: z.uuid('附件 id 必须是 UUID'),
  filename: rs,
  mimeType: attachmentMimeTypeSchema,
  size: pi,
  sha256: s.regex(/^[a-f0-9]{64}$/, '附件 sha256 非法'),
});
export type MessageAttachment = z.infer<typeof messageAttachmentSchema>;

export function messageAttachments(content: unknown): MessageAttachment[] {
  const candidate = Array.isArray(content) ? content[0] : content;
  if (typeof candidate !== 'object' || candidate === null || !('attachments' in candidate))
    return [];
  const parsed = a(messageAttachmentSchema).safeParse(candidate.attachments);
  return parsed.success ? parsed.data : [];
}

export const outputStatusSchema = terminalRunStatusSchema;
export type OutputStatus = z.infer<typeof outputStatusSchema>;
export const segmentIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
export const outputOwnerIdSchema = s.regex(segmentIdPattern, '产出目录名非法');
export const outputPathSchema = rs
  .max(1024)
  .refine(
    (p) =>
      !p.startsWith('/') &&
      !p.includes('\\') &&
      !p.includes('\0') &&
      p.split('/').every((x) => x !== '' && x !== '.' && x !== '..'),
    { message: '产出路径必须是安全的相对路径' },
  );

export const outputRefSchema = so({ runId: rs, path: outputPathSchema });
export type OutputRef = z.infer<typeof outputRefSchema>;
export const outputShareSchema = o({
  ...sf('id runId createdAt urlPath'),
  path: outputPathSchema,
  sha256: sha256Schema,
  revokedAt: s.nullable(),
});
export type OutputShare = z.infer<typeof outputShareSchema>;
export const publicOutputShareSchema = o({
  file: o({ ...sf('name mediaType createdAt'), size: nn, sha256: sha256Schema }),
});
export type PublicOutputShare = z.infer<typeof publicOutputShareSchema>;

export const outputFileSchema = o({
  ...rsf('runId mediaType createdAt userMessageId afterMessageId'),
  path: outputPathSchema,
  size: nn,
  sha256: sha256Schema,
  status: outputStatusSchema,
});
export type OutputFile = z.infer<typeof outputFileSchema>;
export const outputListSchema = cursorPageSchema(outputFileSchema);
export type OutputList = z.infer<typeof outputListSchema>;
export const outputContentSchema = o({ file: outputFileSchema, content: s });
export type OutputContent = z.infer<typeof outputContentSchema>;
export const outputManifestFileSchema = o({
  path: outputPathSchema,
  size: nn,
  sha256: sha256Schema,
  mediaType: rs,
  changed: b,
});
export const outputManifestSchema = o({
  version: h.lit(1),
  ...rsf('runId createdAt userMessageId afterMessageId'),
  status: outputStatusSchema,
  files: a(outputManifestFileSchema),
});
export type OutputManifest = z.infer<typeof outputManifestSchema>;

export const runFeedbackDecisionSchema = en(['accepted', 'rejected']);
export type RunFeedbackDecision = z.infer<typeof runFeedbackDecisionSchema>;
export const runFeedbackSchema = o({
  ...sf('id conversationId runId comment reason createdBy'),
  ...nsf('messageId outputSha256 evalCaseId'),
  outputPath: outputPathSchema.nullable(),
  decision: runFeedbackDecisionSchema,
  rating: i.min(1).max(5).nullable(),
  createdAt: h.isoTimestamp,
});
export type RunFeedback = z.infer<typeof runFeedbackSchema>;
export const runFeedbackListSchema = o({ items: a(runFeedbackSchema) });
export type RunFeedbackList = z.infer<typeof runFeedbackListSchema>;

const fbText = (label: string) =>
  z
    .string({ error: `${label}必须是文本` })
    .trim()
    .max(2000, `${label}不能超过 2000 个字符`)
    .default('');
export const submitRunFeedbackSchema = so({
  decision: runFeedbackDecisionSchema,
  rating: z
    .number({ error: '评分必须是数字' })
    .int('评分必须是整数')
    .min(1, '评分须在 1 到 5 之间')
    .max(5, '评分须在 1 到 5 之间')
    .nullable()
    .optional(),
  comment: fbText('评价'),
  reason: fbText('拒绝原因'),
  messageId: z
    .string({ error: '消息 ID 必须是文本' })
    .min(1, '消息 ID 不能为空')
    .max(200, '消息 ID 不能超过 200 个字符')
    .nullable()
    .optional(),
  outputPath: outputPathSchema.nullable().optional(),
})
  .refine((v) => v.decision !== 'rejected' || v.reason.length > 0, {
    message: '拒绝成果时必须填写原因',
    path: ['reason'],
  })
  .refine((v) => !(v.messageId != null && v.outputPath != null), {
    message: '消息锚点与成果路径不能同时指定',
    path: ['outputPath'],
  });
export type SubmitRunFeedback = z.infer<typeof submitRunFeedbackSchema>;
