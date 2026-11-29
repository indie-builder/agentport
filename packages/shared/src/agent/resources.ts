import { z } from 'zod';
import { slugSchema } from '../params.js';
import {
  entityMeta,
  jsonRecord,
  noNewlineStr,
  nonNegInt,
  nullStr,
  relativePathSchema,
  reqStr,
} from '../schema-helpers.js';
import { utf8Bytes } from '../utf8.js';
import { displayNameSchema } from './core.js';

export const skillInputSchema = z.object({
  slug: slugSchema,
  name: displayNameSchema,
  description: reqStr.max(500),
  body: z.string().default(''),
  license: z.string().max(200).optional(),
  compatibility: z.string().max(200).optional(),
  metadata: jsonRecord.optional(),
});
export type SkillInput = z.infer<typeof skillInputSchema>;

export const skillStatusSchema = z.enum(['draft', 'pending', 'published', 'rejected']);

export const skillSchema = skillInputSchema.extend({
  ...entityMeta,
  sourceId: nullStr,
  status: skillStatusSchema.default('published'),
  submittedAt: nullStr.default(null),
  reviewedAt: nullStr.default(null),
  reviewedBy: nullStr.default(null),
  reviewNote: nullStr.default(null),
});
export type Skill = z.infer<typeof skillSchema>;

export const AGENT_WORKFLOW_CONTENT_MAX = 131_072;
const AGENT_WORKFLOW_NAME_MAX = 200;
const AGENT_WORKFLOW_DESCRIPTION_MAX = 2_000;

const agentEntityMeta = { ...entityMeta, agentId: z.string() };

export const agentWorkflowInputSchema = z.object({
  slug: slugSchema,
  name: noNewlineStr(AGENT_WORKFLOW_NAME_MAX),
  description: z.string().max(AGENT_WORKFLOW_DESCRIPTION_MAX).default(''),
  content: reqStr.max(AGENT_WORKFLOW_CONTENT_MAX),
});

export const agentWorkflowSchema = agentWorkflowInputSchema.extend(agentEntityMeta);
export type AgentWorkflow = z.infer<typeof agentWorkflowSchema>;

export const AGENT_HOOK_CONTENT_MAX = 200_000;
const AGENT_HOOKS_CONFIG_MAX = 65_536;
export const AGENT_HOOK_FILE_LIMIT = 50;

export const agentHookFilePathSchema = relativePathSchema(
  200,
  '路径必须是相对路径，且不能包含 .、.. 或空路径段',
);

export const agentHooksConfigSchema = z
  .record(reqStr.max(100), z.unknown())
  .nullable()
  .default(null)
  .refine(
    (config) => config === null || utf8Bytes(JSON.stringify(config)) <= AGENT_HOOKS_CONFIG_MAX,
    `hooks 配置不能超过 ${AGENT_HOOKS_CONFIG_MAX} 字节`,
  );

export const agentHookFileInputSchema = z.strictObject({
  path: agentHookFilePathSchema,
  content: z.string().max(AGENT_HOOK_CONTENT_MAX).default(''),
  executable: z.boolean().default(false),
});

export const agentHookFileSchema = agentHookFileInputSchema.extend(agentEntityMeta);
export type AgentHookFile = z.infer<typeof agentHookFileSchema>;

export const agentHooksSettingsInputSchema = z.strictObject({
  enabled: z.boolean(),
  config: agentHooksConfigSchema,
});

export const agentHooksSchema = z.object({
  enabled: z.boolean(),
  config: jsonRecord.nullable(),
  files: z.array(agentHookFileSchema),
});
export type AgentHooks = z.infer<typeof agentHooksSchema>;

export interface SkillResourcePathConflict {
  path: string;
  conflictingPath: string;
}

export function findSkillResourcePathConflict(
  paths: readonly string[],
): SkillResourcePathConflict | undefined {
  const seen = new Map<string, string>([['skill.md', 'SKILL.md']]);
  for (const path of paths) {
    const folded = path.toLowerCase();
    for (const [existing, original] of seen) {
      if (
        folded === existing ||
        folded.startsWith(`${existing}/`) ||
        existing.startsWith(`${folded}/`)
      ) {
        return { path, conflictingPath: original };
      }
    }
    seen.set(folded, path);
  }
  return undefined;
}

export const skillFileInputSchema = z.object({
  path: agentHookFilePathSchema.refine(
    (path) => findSkillResourcePathConflict([path]) === undefined,
    '资源路径不能占用 SKILL.md',
  ),
  content: z.string().max(200_000).default(''),
});

export const skillFileSchema = skillFileInputSchema.extend({
  id: z.string(),
  createdAt: z.string(),
});
export type SkillFile = z.infer<typeof skillFileSchema>;

export const ruleInputSchema = z.object({
  slug: slugSchema,
  content: z.string().max(100_000).default(''),
  globs: z.string().max(1000).default(''),
});

export const ruleSchema = ruleInputSchema.extend(agentEntityMeta);
export type Rule = z.infer<typeof ruleSchema>;

export const outputStyleInputSchema = z.object({
  slug: slugSchema,
  description: z.string().max(500).default(''),
  keepCodingInstructions: z.boolean().default(false),
  body: z.string().max(50_000).default(''),
});

export const outputStyleSchema = outputStyleInputSchema.extend({
  ...agentEntityMeta,
  isSelected: z.boolean(),
});
export type OutputStyle = z.infer<typeof outputStyleSchema>;

export const skillWithAgentCountSchema = skillSchema.extend({ agentCount: nonNegInt });
export type SkillWithAgentCount = z.infer<typeof skillWithAgentCountSchema>;

export const marketViewSchema = z.enum(['all-time', 'trending', 'hot']);
export type MarketView = z.infer<typeof marketViewSchema>;

export const marketSkillSchema = z.object({
  id: reqStr,
  source: reqStr,
  slug: reqStr,
  name: reqStr,
  installs: nonNegInt,
});
export type MarketSkill = z.infer<typeof marketSkillSchema>;

export const marketInstallInputSchema = z.object({
  id: z
    .string()
    .regex(
      /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/[A-Za-z0-9][A-Za-z0-9._-]*$/,
      '市场技能 id 必须是 owner/repo/skill',
    ),
});
export type MarketInstallInput = z.infer<typeof marketInstallInputSchema>;

const slugContentList = z.array(z.object({ slug: z.string(), content: z.string() })).default([]);
const execFileList = z
  .array(z.object({ path: z.string(), content: z.string(), executable: z.boolean() }))
  .default([]);

export const workspaceFilesSchema = z.object({
  mcpJson: z.string(),
  claudeMd: z.string(),
  agentMd: z.string(),
  skills: z
    .array(
      z.object({
        slug: z.string(),
        content: z.string(),
        files: z.array(z.object({ path: z.string(), content: z.string() })).default([]),
      }),
    )
    .default([]),
  subAgents: slugContentList,
  workflows: slugContentList,
  rules: slugContentList,
  outputStyles: slugContentList,
  hookFiles: execFileList,
  selectedOutputStyle: nullStr.default(null),
  plugins: z.array(z.object({ slug: z.string(), files: execFileList })).default([]),
  settingsJson: z.string(),
});
export type WorkspaceFiles = z.infer<typeof workspaceFilesSchema>;
