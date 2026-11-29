import { z } from 'zod';
import { cursorPageSchema } from './pagination.js';
import { terminalRunStatusSchema } from './run-state.js';
import { nonNegInt, reqStr, sha256Schema } from './schema-helpers.js';

export const outputStatusSchema = terminalRunStatusSchema;
export type OutputStatus = z.infer<typeof outputStatusSchema>;

export const segmentIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export const outputOwnerIdSchema = z.string().regex(segmentIdPattern, '产出目录名非法');

export const outputPathSchema = reqStr
  .max(1024)
  .refine(
    (path) =>
      !path.startsWith('/') &&
      !path.includes('\\') &&
      !path.includes('\0') &&
      path.split('/').every((part) => part !== '' && part !== '.' && part !== '..'),
    { message: '产出路径必须是安全的相对路径' },
  );

export const outputRefSchema = z.strictObject({ runId: reqStr, path: outputPathSchema });
export type OutputRef = z.infer<typeof outputRefSchema>;

export const outputShareSchema = z.object({
  id: z.string(),
  runId: z.string(),
  path: outputPathSchema,
  sha256: sha256Schema,
  createdAt: z.string(),
  revokedAt: z.string().nullable(),
  urlPath: z.string(),
});
export type OutputShare = z.infer<typeof outputShareSchema>;

export const publicOutputShareSchema = z.object({
  file: z.object({
    name: z.string(),
    size: nonNegInt,
    mediaType: z.string(),
    sha256: sha256Schema,
    createdAt: z.string(),
  }),
});
export type PublicOutputShare = z.infer<typeof publicOutputShareSchema>;

export const outputFileSchema = z.object({
  runId: reqStr,
  path: outputPathSchema,
  size: nonNegInt,
  sha256: sha256Schema,
  mediaType: reqStr,
  createdAt: reqStr,
  status: outputStatusSchema,
  userMessageId: reqStr,
  afterMessageId: reqStr,
});
export type OutputFile = z.infer<typeof outputFileSchema>;

export const outputListSchema = cursorPageSchema(outputFileSchema);
export type OutputList = z.infer<typeof outputListSchema>;

export const outputContentSchema = z.object({ file: outputFileSchema, content: z.string() });
export type OutputContent = z.infer<typeof outputContentSchema>;

export const outputManifestFileSchema = z.object({
  path: outputPathSchema,
  size: nonNegInt,
  sha256: sha256Schema,
  mediaType: reqStr,
  changed: z.boolean(),
});

export const outputManifestSchema = z.object({
  version: z.literal(1),
  runId: reqStr,
  createdAt: reqStr,
  status: outputStatusSchema,
  userMessageId: reqStr,
  afterMessageId: reqStr,
  files: z.array(outputManifestFileSchema),
});
export type OutputManifest = z.infer<typeof outputManifestSchema>;
