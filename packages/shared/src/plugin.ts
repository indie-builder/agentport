import { z } from 'zod';
import * as h from './schema-helpers.js';

const { obj: o, str: s, bool: b, reqStr: rs, arr: a, lit, slugSchema } = h;
export const PLUGIN_ZIP_MAX_BYTES = 4_194_304;
export const PLUGIN_FILE_MAX_CODE_UNITS = 200_000;

export const pluginFilePathSchema = rs
  .max(300)
  .regex(
    /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._\-/]+$/,
    '路径必须是相对路径，且不能包含 .. 或绝对路径',
  )
  .refine(
    (path) => path.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..'),
    '插件路径不能包含空段、. 或 ..',
  );
export const pluginFileInputSchema = o({
  path: pluginFilePathSchema,
  content: s.max(PLUGIN_FILE_MAX_CODE_UNITS).default(''),
  executable: b.default(false),
});
export type PluginFileInput = z.infer<typeof pluginFileInputSchema>;
export const pluginCapabilitiesSchema = o({
  skills: h.strList.default([]),
  agents: h.strList.default([]),
  hasHooks: b.default(false),
  mcpServers: h.strList.default([]),
});
export const pluginInputSchema = o({
  slug: slugSchema,
  runtimeName: slugSchema.optional(),
  name: rs.max(128),
  description: s.max(500).default(''),
  version: s.max(64).default(''),
  capabilities: pluginCapabilitiesSchema.default({
    skills: [],
    agents: [],
    hasHooks: false,
    mcpServers: [],
  }),
  files: a(pluginFileInputSchema).default([]),
});
export type PluginInput = z.infer<typeof pluginInputSchema>;
export const pluginSchema = pluginInputSchema.extend({
  ...h.entityMeta,
  runtimeName: s,
  sourceId: h.nullStr,
});
export type Plugin = z.infer<typeof pluginSchema>;
export const pluginWithAgentCountSchema = pluginSchema.extend({ agentCount: h.nonNegInt });
export type PluginWithAgentCount = z.infer<typeof pluginWithAgentCountSchema>;

export const NATIVE_PLUGINS_QUEUE = 'native-plugins';
export const NATIVE_PLUGIN_TIMEOUT_MS = 120_000;
export const NATIVE_PLUGIN_WAIT_TIMEOUT_MS = NATIVE_PLUGIN_TIMEOUT_MS + 30_000;

const pluginNamePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const githubRepoPattern = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/;
function hasWhitespaceOrControl(value: string): boolean {
  for (const ch of value) {
    const c = ch.codePointAt(0) ?? 0;
    if (c <= 0x20 || c === 0x7f || c === 0xfeff || /\s/.test(ch)) return true;
  }
  return false;
}

export const nativePluginMarketplaceSchema = rs
  .max(500)
  .refine((v) => !hasWhitespaceOrControl(v), '市场来源不能包含空白或控制字符')
  .refine((v) => !v.startsWith('-'), '市场来源不能以 - 开头')
  .refine((v) => {
    if (githubRepoPattern.test(v)) return true;
    if (!/^https:\/\//i.test(v)) return false;
    const url = h.parseUrl(v);
    return url !== null && url.hostname !== '' && !h.hasEmbeddedCredentials(url);
  }, '市场来源只接受 GitHub owner/repo 或 https URL');
export const nativePluginNameSchema = rs
  .max(64)
  .regex(pluginNamePattern, '插件名只允许小写字母、数字和 -');
export const nativePluginIdSchema = s
  .min(3)
  .max(200)
  .regex(
    /^[a-z0-9]+(?:-[a-z0-9]+)*@[A-Za-z0-9][A-Za-z0-9._-]*$/,
    '插件标识必须形如 name@marketplace',
  );
export const nativeInstalledPluginSchema = o({
  pluginId: nativePluginIdSchema,
  version: s.max(64).default(''),
});
export type NativeInstalledPlugin = z.infer<typeof nativeInstalledPluginSchema>;
export const nativePluginActionSchema = z.discriminatedUnion('action', [
  o({ action: lit('list') }),
  o({
    action: lit('install'),
    marketplace: nativePluginMarketplaceSchema,
    plugin: nativePluginNameSchema,
  }),
  o({ action: lit('read'), pluginId: nativePluginIdSchema }),
]);
export type NativePluginAction = z.infer<typeof nativePluginActionSchema>;

const nativePluginFilesSchema = a(pluginFileInputSchema)
  .max(h.AGENT_PACKAGE_MAX_ENTRIES, `插件文件数超过 ${h.AGENT_PACKAGE_MAX_ENTRIES} 个`)
  .superRefine((files, ctx) => {
    const total = files.reduce((sum, file) => sum + h.utf8Bytes(file.content), 0);
    if (total > h.AGENT_PACKAGE_MAX_UNCOMPRESSED_BYTES)
      ctx.addIssue({
        code: 'custom',
        message: `插件文件总大小超过 ${h.AGENT_PACKAGE_MAX_UNCOMPRESSED_BYTES} 字节`,
      });
  });
export const nativePluginOutputSchema = z.union([
  o({ ok: lit(true), installed: a(nativeInstalledPluginSchema) }),
  o({ ok: lit(true), plugin: nativeInstalledPluginSchema, files: nativePluginFilesSchema }),
  o({ ok: lit(false), error: rs }),
]);
export type NativePluginOutput = z.infer<typeof nativePluginOutputSchema>;
export const nativePluginInstallInputSchema = o({
  marketplace: nativePluginMarketplaceSchema,
  plugin: nativePluginNameSchema,
  slug: slugSchema.optional(),
});
export type NativePluginInstallInput = z.infer<typeof nativePluginInstallInputSchema>;
export const nativePluginImportInputSchema = o({
  pluginId: nativePluginIdSchema,
  slug: slugSchema.optional(),
});
export type NativePluginImportInput = z.infer<typeof nativePluginImportInputSchema>;
