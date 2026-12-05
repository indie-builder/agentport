import type { Agent, AgentDefinition, AgentInput, MemoryPolicy } from '@agentport/shared';
import {
  agentVisibilitySchema,
  DEFAULT_MEMORY_POLICY,
  permissionModeSchema,
  skillStatusSchema,
  uiFormatSchema,
} from '@agentport/shared';
import { eq, isNotNull, sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  boolean,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import {
  createdAtCol,
  enumCol,
  fk,
  fkNull,
  idPk,
  inCheck,
  jsonArr,
  jsonObj,
  ownerCols,
  timestamps,
  ts,
} from './helpers.js';
import { runtimeEnvironments, servers } from './platform.js';

export const skills = pgTable(
  'skills',
  {
    id: idPk(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    body: text('body').notNull().default(''),
    license: text('license'),
    compatibility: text('compatibility'),
    metadata: jsonObj('metadata'),
    sourceId: text('source_id'),
    ...ownerCols(),
    status: enumCol('status', skillStatusSchema.options).notNull().default('published'),
    submittedAt: ts('submitted_at'),
    reviewedAt: ts('reviewed_at'),
    reviewedBy: text('reviewed_by'),
    reviewNote: text('review_note'),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex('skills_slug_idx').on(t.slug),
    uniqueIndex('skills_source_id_idx').on(t.sourceId),
    index('skills_status_updated_idx').on(t.status, t.updatedAt),
    inCheck('skills_status_check', t.status, skillStatusSchema.options),
  ],
);

export const skillFiles = pgTable(
  'skill_files',
  {
    id: idPk(),
    skillId: fk('skill_id', () => skills.id),
    path: text('path').notNull(),
    content: text('content').notNull().default(''),
    ...createdAtCol(),
  },
  (t) => [
    uniqueIndex('skill_files_skill_path_idx').on(t.skillId, t.path),
    index('skill_files_skill_idx').on(t.skillId),
  ],
);

export const plugins = pgTable(
  'plugins',
  {
    id: idPk(),
    slug: text('slug').notNull(),
    runtimeName: text('runtime_name').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    version: text('version').notNull().default(''),
    manifest: jsonObj('manifest'),
    sourceId: text('source_id'),
    ...ownerCols(),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex('plugins_slug_idx').on(t.slug),
    uniqueIndex('plugins_runtime_name_idx').on(t.runtimeName),
    uniqueIndex('plugins_source_id_idx').on(t.sourceId),
  ],
);

export const pluginFiles = pgTable(
  'plugin_files',
  {
    id: idPk(),
    pluginId: fk('plugin_id', () => plugins.id),
    path: text('path').notNull(),
    content: text('content').notNull().default(''),
    executable: boolean('executable').notNull().default(false),
    ...createdAtCol(),
  },
  (t) => [
    uniqueIndex('plugin_files_plugin_path_idx').on(t.pluginId, t.path),
    index('plugin_files_plugin_idx').on(t.pluginId),
  ],
);

export const agents = pgTable(
  'agents',
  {
    id: idPk(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    role: text('role').notNull().default('通用助手'),
    model: text('model').notNull(),
    description: text('description').notNull().default(''),
    systemPromptMd: text('system_prompt_md').notNull().default(''),
    allowedTools: jsonArr('allowed_tools'),
    disallowedTools: jsonArr('disallowed_tools'),
    permissionMode: enumCol('permission_mode', permissionModeSchema.options)
      .notNull()
      .default('default'),
    uiFormat: enumCol('ui_format', uiFormatSchema.options).notNull().default('markdown'),
    effort: text('effort').$type<NonNullable<AgentInput['effort']>>(),
    enabled: boolean('enabled').notNull().default(true),
    visibility: enumCol('visibility', agentVisibilitySchema.options).notNull().default('private'),
    tags: jsonArr('tags'),
    archivedAt: ts('archived_at'),
    deletedAt: ts('deleted_at'),
    publishedVersion: integer('published_version'),
    publishedAt: ts('published_at'),
    maxTurns: integer('max_turns').notNull().default(20),
    maxBudgetUsd: numeric('max_budget_usd', { precision: 10, scale: 4 }).notNull().default('2'),
    monthlyBudgetUsd: numeric('monthly_budget_usd', { precision: 10, scale: 4 }),
    budgetAlertRatio: numeric('budget_alert_ratio', { precision: 4, scale: 3 })
      .notNull()
      .default('0.800'),
    timeoutMs: integer('timeout_ms').notNull().default(600_000),
    createdBy: text('created_by').notNull(),
    ownerBusinessId: text('owner_business_id').notNull(),
    isDefault: boolean('is_default').notNull().default(false),
    parentId: fkNull('parent_id', (): AnyPgColumn => agents.id, 'restrict'),
    runtimeEnvironmentId: fkNull(
      'runtime_environment_id',
      (): AnyPgColumn => runtimeEnvironments.id,
      'restrict',
    ),
    memoryPolicy: jsonb('memory_policy')
      .$type<MemoryPolicy>()
      .notNull()
      .default(DEFAULT_MEMORY_POLICY),
    hooksEnabled: boolean('hooks_enabled').notNull().default(false),
    hooksConfig: jsonb('hooks_config').$type<Record<string, unknown>>(),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex('agents_slug_idx').on(t.slug),
    uniqueIndex('agents_single_default_idx').on(t.isDefault).where(sql`${t.isDefault} = true`),
    index('agents_owner_idx').on(t.ownerBusinessId),
    index('agents_parent_idx').on(t.parentId),
    index('agents_runtime_environment_idx')
      .on(t.runtimeEnvironmentId)
      .where(isNotNull(t.runtimeEnvironmentId)),
    index('agents_visibility_idx').on(t.visibility),
    index('agents_archived_idx').on(t.archivedAt).where(isNotNull(t.archivedAt)),
    inCheck('agents_visibility_check', t.visibility, agentVisibilitySchema.options),
    check(
      'agents_tags_check',
      sql`jsonb_typeof(${t.tags}) = 'array' and not jsonb_path_exists(${t.tags}, '$[*] ? (@.type() != "string")')`,
    ),
    inCheck('agents_permission_mode_check', t.permissionMode, permissionModeSchema.options),
    inCheck('agents_ui_format_check', t.uiFormat, uiFormatSchema.options),
    check(
      'agents_allowed_tools_check',
      sql`jsonb_typeof(${t.allowedTools}) = 'array' and not jsonb_path_exists(${t.allowedTools}, '$[*] ? (@.type() != "string")')`,
    ),
  ],
);

export const agentFavorites = pgTable(
  'agent_favorites',
  {
    businessId: text('business_id').notNull(),
    agentId: fk('agent_id', () => agents.id),
    ...createdAtCol(),
  },
  (t) => [
    primaryKey({ columns: [t.businessId, t.agentId] }),
    index('agent_favorites_business_idx').on(t.businessId),
  ],
);

export const agentSkills = pgTable(
  'agent_skills',
  { agentId: fk('agent_id', () => agents.id), skillId: fk('skill_id', () => skills.id) },
  (t) => [
    uniqueIndex('agent_skills_pk').on(t.agentId, t.skillId),
    index('agent_skills_skill_idx').on(t.skillId),
  ],
);

export const agentPlugins = pgTable(
  'agent_plugins',
  {
    agentId: fk('agent_id', () => agents.id),
    pluginId: fk('plugin_id', () => plugins.id),
    allowHooks: boolean('allow_hooks').notNull().default(false),
    allowMcp: boolean('allow_mcp').notNull().default(false),
  },
  (t) => [
    uniqueIndex('agent_plugins_pk').on(t.agentId, t.pluginId),
    index('agent_plugins_plugin_idx').on(t.pluginId),
  ],
);

export const agentRules = pgTable(
  'agent_rules',
  {
    id: idPk(),
    agentId: fk('agent_id', () => agents.id),
    slug: text('slug').notNull(),
    content: text('content').notNull().default(''),
    globs: text('globs').notNull().default(''),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex('agent_rules_agent_slug_idx').on(t.agentId, t.slug),
    index('agent_rules_agent_idx').on(t.agentId),
  ],
);

export const agentOutputStyles = pgTable(
  'agent_output_styles',
  {
    id: idPk(),
    agentId: fk('agent_id', () => agents.id),
    slug: text('slug').notNull(),
    description: text('description').notNull().default(''),
    keepCodingInstructions: boolean('keep_coding_instructions').notNull().default(false),
    body: text('body').notNull().default(''),
    isSelected: boolean('is_selected').notNull().default(false),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex('agent_output_styles_agent_slug_idx').on(t.agentId, t.slug),
    uniqueIndex('agent_output_styles_selected_idx').on(t.agentId).where(eq(t.isSelected, true)),
  ],
);

export const agentWorkflows = pgTable(
  'agent_workflows',
  {
    id: idPk(),
    agentId: fk('agent_id', () => agents.id),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    content: text('content').notNull(),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex('agent_workflows_agent_slug_idx').on(t.agentId, t.slug),
    index('agent_workflows_agent_idx').on(t.agentId),
  ],
);

export const agentHookFiles = pgTable(
  'agent_hook_files',
  {
    id: idPk(),
    agentId: fk('agent_id', () => agents.id),
    path: text('path').notNull(),
    content: text('content').notNull().default(''),
    executable: boolean('executable').notNull().default(false),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex('agent_hook_files_agent_path_idx').on(t.agentId, t.path),
    index('agent_hook_files_agent_idx').on(t.agentId),
  ],
);

export const agentServers = pgTable(
  'agent_servers',
  { agentId: fk('agent_id', () => agents.id), serverId: fk('server_id', () => servers.id) },
  (t) => [
    uniqueIndex('agent_servers_pk').on(t.agentId, t.serverId),
    index('agent_servers_server_idx').on(t.serverId),
  ],
);

export const agentVersions = pgTable(
  'agent_versions',
  {
    id: idPk(),
    agentId: fk('agent_id', () => agents.id),
    version: integer('version').notNull(),
    snapshot: jsonb('snapshot').$type<Agent>().notNull(),
    definition: jsonb('definition').$type<AgentDefinition>(),
    note: text('note'),
    ...createdAtCol(),
  },
  (t) => [uniqueIndex('agent_versions_agent_version_idx').on(t.agentId, t.version)],
);
