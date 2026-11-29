import { z } from 'zod';
import { cronSchema } from '../ops.js';
import { reqStr, trimmedStr } from '../schema-helpers.js';

export const knowledgeSourceTypeSchema = z.enum([
  'upload',
  'url',
  'feishu_wiki',
  'feishu_drive',
  'gitlab',
  'github',
  'feed',
  'manual',
  'lark_wiki',
  'lark_drive',
  'notion',
  'confluence',
  'yuque',
  'dingtalk',
  'ima',
  'seafile',
  'nextcloud',
]);
export type KnowledgeSourceType = z.infer<typeof knowledgeSourceTypeSchema>;

export const knowledgeSourceConfigTypeSchema = knowledgeSourceTypeSchema.exclude([
  'upload',
  'url',
  'manual',
]);
export type KnowledgeSourceConfigType = z.infer<typeof knowledgeSourceConfigTypeSchema>;

export const knowledgeSourceStatusSchema = z.enum(['active', 'paused', 'auth_error', 'disabled']);
export type KnowledgeSourceStatus = z.infer<typeof knowledgeSourceStatusSchema>;

export const knowledgeSourceRangeExternalIdMax = {
  lark_wiki: 128,
  lark_drive: 128,
  notion: 36,
  confluence: 32,
  yuque: 16,
  dingtalk: 128,
  ima: 128,
  seafile: 36,
  nextcloud: 255,
} as const satisfies Partial<Record<KnowledgeSourceType, number>>;

export const knowledgeSourceProbeCheckSchema = z.object({
  rangeId: z.string(),
  ok: z.boolean(),
  code: z.string().optional(),
  message: z.string().optional(),
});

export const knowledgeSourceProbeResultSchema = z.object({
  ok: z.boolean(),
  checks: z.array(knowledgeSourceProbeCheckSchema),
});
export type KnowledgeSourceProbeResult = z.infer<typeof knowledgeSourceProbeResultSchema>;

export const knowledgeSourceRangeKindSchema = z.enum([
  'wiki_space',
  'wiki_node',
  'drive_folder',
  'gitlab_project',
  'github_repo',
  'feed',
  'notion_page',
  'notion_database',
  'notion_data_source',
  'confluence_space',
  'confluence_page',
  'yuque_repo',
  'dingtalk_workspace',
  'dingtalk_node',
  'ima_kb',
  'seafile_repo',
  'nextcloud_path',
]);
export type KnowledgeSourceRangeKind = z.infer<typeof knowledgeSourceRangeKindSchema>;

export const knowledgeSourceRangeInputSchema = z.object({
  kind: knowledgeSourceRangeKindSchema,
  externalId: reqStr,
  ref: z.string().nullable().default(null),
  paths: z.array(z.string()).default([]),
  enabled: z.boolean().default(true),
});

const sourceBase = {
  name: trimmedStr(120),
  syncCron: cronSchema.nullable().default(null),
  ranges: z.array(knowledgeSourceRangeInputSchema).min(1),
};
const syncOptions = { syncDeletions: z.boolean().default(false) };
const syncConfig = <Shape extends z.ZodRawShape>(shape: Shape) =>
  z.object({ ...shape, ...syncOptions });
const secret = <const Key extends string>(key: Key) =>
  z.object({ [key]: reqStr } as { [K in Key]: typeof reqStr });
const sourceVariant = <const T extends string, C extends z.ZodType, S extends z.ZodType>(
  type: T,
  config: C,
  secrets: S,
) => z.object({ ...sourceBase, type: z.literal(type), config, secrets });

const feishuConfig = syncConfig({ appId: reqStr, baseUrl: z.string().url().optional() });
const larkConfig = syncConfig({ appId: reqStr });
const fixedOriginConfig = syncConfig({});

const confluenceConfig = z.discriminatedUnion('authMode', [
  syncConfig({
    authMode: z.literal('cloud_basic'),
    baseUrl: z.string().url(),
    email: z.string().email(),
  }),
  syncConfig({
    authMode: z.literal('cloud_scoped'),
    baseUrl: z.string().url(),
    email: z.string().email(),
    cloudId: reqStr,
  }),
  syncConfig({ authMode: z.literal('dc_pat'), baseUrl: z.string().url() }),
]);

export const knowledgeSourceInputSchema = z.discriminatedUnion('type', [
  sourceVariant('feishu_wiki', feishuConfig, secret('appSecret')),
  sourceVariant('feishu_drive', feishuConfig, secret('appSecret')),
  sourceVariant(
    'gitlab',
    syncConfig({ baseUrl: z.string().url(), projectId: reqStr, ref: reqStr }),
    secret('token'),
  ),
  sourceVariant(
    'github',
    syncConfig({
      baseUrl: z.string().url().optional(),
      projectId: z.string().trim().min(1),
      ref: reqStr.optional(),
    }),
    secret('token'),
  ),
  sourceVariant('feed', syncConfig({ url: z.string().url().optional() }), z.object({})),
  sourceVariant('lark_wiki', larkConfig, secret('appSecret')),
  sourceVariant('lark_drive', larkConfig, secret('appSecret')),
  sourceVariant('notion', fixedOriginConfig, secret('apiKey')),
  sourceVariant('confluence', confluenceConfig, z.union([secret('apiToken'), secret('pat')])),
  sourceVariant('yuque', fixedOriginConfig, secret('apiToken')),
  sourceVariant(
    'dingtalk',
    syncConfig({ clientId: reqStr, operatorUnionId: reqStr }),
    secret('clientSecret'),
  ),
  sourceVariant('ima', syncConfig({ clientId: reqStr }), secret('apiKey')),
  sourceVariant('seafile', syncConfig({ baseUrl: z.string().url() }), secret('apiToken')),
  sourceVariant(
    'nextcloud',
    syncConfig({ baseUrl: z.string().url(), username: reqStr }),
    secret('appPassword'),
  ),
]);
export type KnowledgeSourceInput = z.infer<typeof knowledgeSourceInputSchema>;
