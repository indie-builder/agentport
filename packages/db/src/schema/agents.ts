import * as S from '@agentport/shared';
import { eq, isNotNull, sql } from 'drizzle-orm';
import { type AnyPgColumn, index, integer, jsonb, pgTable, primaryKey, text } from 'drizzle-orm/pg-core';

import * as H from './helpers.js';
import { runtimeEnvironments, servers } from './platform.js';

const { boolDef, boolDefs, createdAtCol, enumDef, fk, fkNull, idPk, idx, inCheck, intDef, intReq } = H;
const { jsonArr, jsonCol, jsonObj, jsonReq, jsonStrArrCheck, nTxts, num, numDef, ownerCols, ownerColsReq } = H;
const { timestamps, tsCols, txt, txtDef, txtDefs, txts, uidx } = H;

export const skills = pgTable(
  'skills',
  {
    id: idPk(),
    ...txts('slug name'),
    ...txtDefs('description body'),
    ...nTxts('license compatibility sourceId reviewedBy reviewNote'),
    metadata: jsonObj('metadata'),
    ...ownerCols(),
    status: enumDef('status', S.skillStatusSchema, 'published'),
    ...tsCols('submittedAt reviewedAt'),
    ...timestamps(),
  },
  (t) => [
    uidx('skills_slug_idx', t.slug),
    uidx('skills_source_id_idx', t.sourceId),
    idx('skills_status_updated_idx', [t.status, t.updatedAt]),
    inCheck('skills_status_check', t.status, S.skillStatusSchema),
  ],
);

export const skillFiles = pgTable(
  'skill_files',
  {
    id: idPk(),
    skillId: fk('skill_id', () => skills.id),
    path: txt('path'),
    content: txtDef('content'),
    ...createdAtCol(),
  },
  (t) => [uidx('skill_files_skill_path_idx', [t.skillId, t.path])],
);

export const plugins = pgTable(
  'plugins',
  {
    id: idPk(),
    ...txts('slug runtimeName name'),
    ...txtDefs('description version'),
    manifest: jsonObj('manifest'),
    sourceId: text('source_id'),
    ...ownerCols(),
    ...timestamps(),
  },
  (t) => [
    uidx('plugins_slug_idx', t.slug),
    uidx('plugins_runtime_name_idx', t.runtimeName),
    uidx('plugins_source_id_idx', t.sourceId),
  ],
);

export const pluginFiles = pgTable(
  'plugin_files',
  {
    id: idPk(),
    pluginId: fk('plugin_id', () => plugins.id),
    path: txt('path'),
    content: txtDef('content'),
    executable: boolDef('executable'),
    ...createdAtCol(),
  },
  (t) => [uidx('plugin_files_plugin_path_idx', [t.pluginId, t.path])],
);

export const agents = pgTable(
  'agents',
  {
    id: idPk(),
    ...txts('slug name model createdBy'),
    ...ownerColsReq(),
    role: enumDef('role', S.AGENT_ROLES, '通用助手'),
    ...txtDefs('description systemPromptMd'),
    allowedTools: jsonArr('allowed_tools'),
    disallowedTools: jsonArr('disallowed_tools'),
    permissionMode: enumDef('permission_mode', S.permissionModeSchema, 'default'),
    uiFormat: enumDef('ui_format', S.uiFormatSchema, 'markdown'),
    effort: text('effort').$type<NonNullable<S.AgentInput['effort']>>(),
    enabled: boolDef('enabled', true),
    visibility: enumDef('visibility', S.agentVisibilitySchema, 'private'),
    tags: jsonArr('tags'),
    ...tsCols('archivedAt deletedAt publishedAt'),
    publishedVersion: integer('published_version'),
    maxTurns: intDef('max_turns', 20),
    maxBudgetUsd: numDef('max_budget_usd', 10, 4, '2'),
    monthlyBudgetUsd: num('monthly_budget_usd', 10, 4),
    budgetAlertRatio: numDef('budget_alert_ratio', 4, 3, '0.800'),
    timeoutMs: intDef('timeout_ms', 600_000),
    ...boolDefs('isDefault hooksEnabled'),
    parentId: fkNull('parent_id', (): AnyPgColumn => agents.id, 'restrict'),
    runtimeEnvironmentId: fkNull('runtime_environment_id', (): AnyPgColumn => runtimeEnvironments.id, 'restrict'),
    memoryPolicy: jsonb('memory_policy').$type<S.MemoryPolicy>().notNull().default(S.DEFAULT_MEMORY_POLICY),
    hooksConfig: jsonCol<Record<string, unknown>>('hooks_config'),
    ...timestamps(),
  },
  (t) => [
    uidx('agents_slug_idx', t.slug),
    uidx('agents_single_default_idx', t.isDefault, sql`${t.isDefault} = true`),
    idx('agents_owner_idx', t.ownerBusinessId),
    idx('agents_created_by_idx', t.createdBy),
    index('agents_tags_gin_idx').using('gin', t.tags.op('jsonb_path_ops')),
    idx('agents_parent_idx', t.parentId),
    idx('agents_runtime_environment_idx', t.runtimeEnvironmentId, isNotNull(t.runtimeEnvironmentId)),
    idx('agents_visibility_idx', t.visibility),
    idx('agents_archived_idx', t.archivedAt, isNotNull(t.archivedAt)),
    inCheck('agents_role_check', t.role, S.AGENT_ROLES),
    inCheck('agents_visibility_check', t.visibility, S.agentVisibilitySchema),
    jsonStrArrCheck('agents_tags_check', t.tags),
    inCheck('agents_permission_mode_check', t.permissionMode, S.permissionModeSchema),
    inCheck('agents_ui_format_check', t.uiFormat, S.uiFormatSchema),
    jsonStrArrCheck('agents_allowed_tools_check', t.allowedTools),
  ],
);

export const agentFavorites = pgTable(
  'agent_favorites',
  { businessId: txt('business_id'), agentId: fk('agent_id', () => agents.id), ...createdAtCol() },
  (t) => [primaryKey({ columns: [t.businessId, t.agentId] })],
);

export const agentSkills = pgTable(
  'agent_skills',
  { agentId: fk('agent_id', () => agents.id), skillId: fk('skill_id', () => skills.id) },
  (t) => [uidx('agent_skills_pk', [t.agentId, t.skillId]), idx('agent_skills_skill_idx', t.skillId)],
);

export const agentPlugins = pgTable(
  'agent_plugins',
  {
    agentId: fk('agent_id', () => agents.id),
    pluginId: fk('plugin_id', () => plugins.id),
    ...boolDefs('allowHooks allowMcp'),
  },
  (t) => [uidx('agent_plugins_pk', [t.agentId, t.pluginId]), idx('agent_plugins_plugin_idx', t.pluginId)],
);

export const agentRules = pgTable(
  'agent_rules',
  {
    id: idPk(),
    agentId: fk('agent_id', () => agents.id),
    slug: txt('slug'),
    ...txtDefs('content globs'),
    ...timestamps(),
  },
  (t) => [uidx('agent_rules_agent_slug_idx', [t.agentId, t.slug])],
);

export const agentOutputStyles = pgTable(
  'agent_output_styles',
  {
    id: idPk(),
    agentId: fk('agent_id', () => agents.id),
    slug: txt('slug'),
    ...txtDefs('description body'),
    ...boolDefs('keepCodingInstructions isSelected'),
    ...timestamps(),
  },
  (t) => [
    uidx('agent_output_styles_agent_slug_idx', [t.agentId, t.slug]),
    uidx('agent_output_styles_selected_idx', t.agentId, eq(t.isSelected, true)),
  ],
);

export const agentWorkflows = pgTable(
  'agent_workflows',
  {
    id: idPk(),
    agentId: fk('agent_id', () => agents.id),
    ...txts('slug name content'),
    description: txtDef('description'),
    ...timestamps(),
  },
  (t) => [uidx('agent_workflows_agent_slug_idx', [t.agentId, t.slug])],
);

export const agentHookFiles = pgTable(
  'agent_hook_files',
  {
    id: idPk(),
    agentId: fk('agent_id', () => agents.id),
    path: txt('path'),
    content: txtDef('content'),
    executable: boolDef('executable'),
    ...timestamps(),
  },
  (t) => [uidx('agent_hook_files_agent_path_idx', [t.agentId, t.path])],
);

export const agentServers = pgTable(
  'agent_servers',
  { agentId: fk('agent_id', () => agents.id), serverId: fk('server_id', () => servers.id) },
  (t) => [uidx('agent_servers_pk', [t.agentId, t.serverId]), idx('agent_servers_server_idx', t.serverId)],
);

export const agentVersions = pgTable(
  'agent_versions',
  {
    id: idPk(),
    agentId: fk('agent_id', () => agents.id),
    version: intReq('version'),
    definition: jsonReq<S.AgentDefinition>('definition'),
    note: text('note'),
    ...createdAtCol(),
  },
  (t) => [uidx('agent_versions_agent_version_idx', [t.agentId, t.version])],
);
