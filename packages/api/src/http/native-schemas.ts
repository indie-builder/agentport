import { auditItemSchema, auditQuerySchema } from '@agentport/contract/audit';
import {
  agentSchema,
  displayNameSchema,
  PLUGIN_ZIP_MAX_BYTES,
  pluginSchema,
  runDetailSchema,
  runListItemSchema,
  runStatusSchema,
  runTriggerSchema,
  slugSchema,
} from '@agentport/shared';
import { z } from 'zod';

export { PLUGIN_ZIP_MAX_BYTES };

export const agentImportQuerySchema = z
  .object({
    slug: slugSchema.optional(),
    name: displayNameSchema.optional(),
    runtimeEnvironmentId: z.string().min(1).optional(),
  })
  .strict();

export const auditExportQuerySchema = auditQuerySchema.extend({
  limit: z.coerce.number().int().positive().max(1000).default(1000),
  format: z.enum(['json', 'ndjson']).default('json'),
  afterSeq: z.coerce.number().int().nonnegative().optional(),
});

export const pluginImportQuerySchema = z.object({ slug: slugSchema }).strict();

export const runExportQuerySchema = z.object({
  agentId: z.string().min(1).optional(),
  status: runStatusSchema.optional(),
  trigger: runTriggerSchema.optional(),
  since: z.iso.datetime().optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(1000),
});

const auditItem = auditItemSchema.extend({ detail: z.unknown().nullable() });
const exportedAt = z.iso.datetime();
const count = z.number().int().nonnegative();
const strings = z.array(z.string());

export const auditExportSchema = z.object({
  format: z.literal('agentport/audit@1'),
  exportedAt,
  items: z.array(auditItem),
});

export const auditExportLineSchema = z.object({
  ...auditItem.shape,
  chainSeq: z.number().int(),
  prevHash: z.string().nullable(),
  hash: z.string().nullable(),
});

export const kbPackageImportSchema = z.object({
  baseId: z.string(),
  serverId: z.string(),
  counts: z.object({
    folders: count,
    tags: count,
    documents: count,
    versions: count,
    chunks: count,
    wikiPages: count,
  }),
});

export const runExportDocSchema = z.object({
  format: z.literal('agentport/runs@1'),
  exportedAt,
  items: z.array(runListItemSchema),
});

export const runTrajectorySchema = z.object({
  format: z.literal('agentport/run-trajectory@1'),
  exportedAt,
  ...runDetailSchema.shape,
});

export const pluginZipImportSchema = z.object({ plugin: pluginSchema, warnings: strings });

export const agentZipImportSchema = z.object({
  agent: agentSchema,
  createdServers: strings,
  reusedServers: strings,
  createdSkills: strings,
  createdSubAgents: strings,
  warnings: strings,
});
