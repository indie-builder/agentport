import { z } from 'zod';
import { slugSchema } from './params.js';
import { entityMeta, nonNegInt, reqStr } from './schema-helpers.js';

export const PLUGIN_ZIP_MAX_BYTES = 4_194_304;
export const PLUGIN_FILE_MAX_CODE_UNITS = 200_000;

export const pluginFilePathSchema = reqStr
  .max(300)
  .regex(
    /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._\-/]+$/,
    '路径必须是相对路径，且不能包含 .. 或绝对路径',
  )
  .refine(
    (path) =>
      path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..'),
    '插件路径不能包含空段、. 或 ..',
  );

export const pluginFileInputSchema = z.object({
  path: pluginFilePathSchema,
  content: z.string().max(PLUGIN_FILE_MAX_CODE_UNITS).default(''),
  executable: z.boolean().default(false),
});
export type PluginFileInput = z.infer<typeof pluginFileInputSchema>;

export const pluginCapabilitiesSchema = z.object({
  skills: z.array(z.string()).default([]),
  agents: z.array(z.string()).default([]),
  hasHooks: z.boolean().default(false),
  mcpServers: z.array(z.string()).default([]),
});

export const pluginInputSchema = z.object({
  slug: slugSchema,
  runtimeName: slugSchema.optional(),
  name: reqStr.max(128),
  description: z.string().max(500).default(''),
  version: z.string().max(64).default(''),
  capabilities: pluginCapabilitiesSchema.default({
    skills: [],
    agents: [],
    hasHooks: false,
    mcpServers: [],
  }),
  files: z.array(pluginFileInputSchema).default([]),
});
export type PluginInput = z.infer<typeof pluginInputSchema>;

export const pluginSchema = pluginInputSchema.extend({
  ...entityMeta,
  runtimeName: z.string(),
  sourceId: z.string().nullable(),
});
export type Plugin = z.infer<typeof pluginSchema>;

export const pluginWithAgentCountSchema = pluginSchema.extend({ agentCount: nonNegInt });
export type PluginWithAgentCount = z.infer<typeof pluginWithAgentCountSchema>;
