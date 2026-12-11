import type { ResolvedRuntimeEnvironment } from '@agentport/shared';
import {
  apiToolApprovalModeSchema,
  apiToolParamsInSchema,
  dataDomainDatasourceSchema,
  dataDomainEnrichmentStatusSchema,
  dataDomainQueryApprovalModeSchema,
  dataDomainQueryApprovalStatusSchema,
  dataDomainQueryLogStatusSchema,
  dataDomainVersionStatusSchema,
  DEFAULT_RUNTIME_DOCKERFILE,
  modelProviderProtocolSchema,
  providerErrorKindSchema,
  runtimeEnvironmentVersionStatusSchema,
  serverKindSchema,
} from '@agentport/shared';
import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  unique,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

import {
  createdAtCol,
  enumCol,
  fk,
  idPk,
  inCheck,
  jsonArr,
  nullInCheck,
  ownerCols,
  sqlList,
  timestamps,
  ts,
  tsNow,
} from './helpers.js';

export const servers = pgTable(
  'servers',
  {
    id: idPk(),
    name: text('name').notNull(),
    kind: enumCol('kind', serverKindSchema.options).notNull(),
    description: text('description').notNull().default(''),
    config: jsonb('config').$type<Record<string, unknown>>().notNull(),
    secretsEncrypted: text('secrets_encrypted'),
    ...ownerCols(),
    lastTestedAt: ts('last_tested_at'),
    lastTestOk: boolean('last_test_ok'),
    lastToolCount: integer('last_tool_count'),
    lastTestRuntimeEnvironment: jsonb('last_test_runtime_environment').$type<ResolvedRuntimeEnvironment>(),
    ...timestamps(),
  },
  (t) => [uniqueIndex('servers_name_idx').on(t.name), inCheck('servers_kind_check', t.kind, serverKindSchema.options)],
);

export const apiTools = pgTable(
  'api_tools',
  {
    id: idPk(),
    serverId: fk('server_id', () => servers.id),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    method: text('method').notNull(),
    pathTemplate: text('path_template').notNull(),
    inputSchema: jsonb('input_schema').$type<Record<string, unknown>>().notNull(),
    outputSchema: jsonb('output_schema').$type<Record<string, unknown>>(),
    paramsIn: enumCol('params_in', apiToolParamsInSchema.options).notNull().default('query'),
    enabled: boolean('enabled').notNull().default(true),
    approvalMode: enumCol('approval_mode', apiToolApprovalModeSchema.options).notNull().default('allow'),
    ...createdAtCol(),
  },
  (t) => [uniqueIndex('api_tools_server_name_idx').on(t.serverId, t.name)],
);

export const modelProviders = pgTable(
  'model_providers',
  {
    id: idPk(),
    name: text('name').notNull(),
    protocol: enumCol('protocol', [modelProviderProtocolSchema.value]).notNull().default('anthropic'),
    baseUrl: text('base_url').notNull(),
    credentialEncrypted: text('credential_encrypted').notNull(),
    models: jsonb('models')
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    priority: integer('priority').notNull().default(100),
    enabled: boolean('enabled').notNull().default(true),
    monthlyBudgetUsd: numeric('monthly_budget_usd', { precision: 14, scale: 4 }),
    alertRatio: numeric('alert_ratio', { precision: 4, scale: 3 }).notNull().default('0.800'),
    lastError: text('last_error'),
    lastErrorAt: ts('last_error_at'),
    lastSuccessAt: ts('last_success_at'),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex('model_providers_name_idx').on(t.name),
    index('model_providers_enabled_priority_idx').on(t.enabled, t.priority),
    check('model_providers_priority_check', sql`${t.priority} >= 0`),
    check('model_providers_alert_ratio_check', sql`${t.alertRatio} >= 0 and ${t.alertRatio} <= 1`),
    check('model_providers_budget_check', sql`${t.monthlyBudgetUsd} is null or ${t.monthlyBudgetUsd} >= 0`),
    check('model_providers_protocol_check', sql`${t.protocol} = ${sql.raw(`'${modelProviderProtocolSchema.value}'`)}`),
  ],
);

export const providerRequestLogs = pgTable(
  'provider_request_logs',
  {
    id: idPk(),
    runId: text('run_id'),
    providerId: fk('provider_id', () => modelProviders.id, 'restrict'),
    model: text('model'),
    statusCode: integer('status_code'),
    errorKind: enumCol('error_kind', providerErrorKindSchema.options),
    durationMs: integer('duration_ms').notNull(),
    upstreamRequestId: text('upstream_request_id'),
    failoverFromProviderId: text('failover_from_provider_id'),
    ...createdAtCol(),
  },
  (t) => [
    index('provider_request_logs_provider_created_idx').on(t.providerId, t.createdAt),
    index('provider_request_logs_run_idx').on(t.runId),
    index('provider_request_logs_run_ok_idx')
      .on(t.runId, t.providerId)
      .where(sql`${t.statusCode} >= 200 and ${t.statusCode} < 300 and ${t.errorKind} is null`),
    index('provider_request_logs_created_idx').on(t.createdAt),
    nullInCheck('provider_request_logs_error_kind_check', t.errorKind, providerErrorKindSchema.options),
  ],
);

export const runtimeEnvironmentVersions = pgTable(
  'runtime_environment_versions',
  {
    id: idPk(),
    environmentId: fk('environment_id', (): AnyPgColumn => runtimeEnvironments.id, 'restrict'),
    dockerfile: text('dockerfile').notNull(),
    baseImageId: text('base_image_id').notNull(),
    status: enumCol('status', runtimeEnvironmentVersionStatusSchema.options).notNull().default('queued'),
    imageTag: text('image_tag'),
    imageId: text('image_id'),
    buildLog: text('build_log').notNull().default(''),
    logTruncated: boolean('log_truncated').notNull().default(false),
    error: text('error'),
    startedAt: ts('started_at'),
    finishedAt: ts('finished_at'),
    ...createdAtCol(),
  },
  (t) => [
    unique('runtime_environment_versions_id_environment_idx').on(t.id, t.environmentId),
    index('runtime_environment_versions_environment_created_idx').on(t.environmentId, t.createdAt, t.id),
    inCheck('runtime_environment_versions_status_check', t.status, runtimeEnvironmentVersionStatusSchema.options),
    check('runtime_environment_versions_ready_image_check', sql`${t.status} <> 'ready' or ${t.imageId} is not null`),
  ],
);

export const runtimeEnvironments = pgTable(
  'runtime_environments',
  {
    id: idPk(),
    name: text('name').notNull(),
    dockerfile: text('dockerfile').notNull().default(DEFAULT_RUNTIME_DOCKERFILE),
    isDefault: boolean('is_default').notNull().default(false),
    onlineVersionId: text('online_version_id'),
    ...ownerCols(),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex('runtime_environments_name_idx').on(t.name),
    uniqueIndex('runtime_environments_default_idx')
      .on(t.isDefault)
      .where(sql`${t.isDefault} = true`),
    foreignKey({
      columns: [t.onlineVersionId, t.id],
      foreignColumns: [runtimeEnvironmentVersions.id, runtimeEnvironmentVersions.environmentId],
      name: 'runtime_environments_online_version_fk',
    }),
  ],
);

export const dataDomainVersions = pgTable(
  'data_domain_versions',
  {
    id: idPk(),
    dataDomainId: fk('data_domain_id', (): AnyPgColumn => dataDomains.id),
    status: enumCol('status', dataDomainVersionStatusSchema.options).notNull().default('queued'),
    projectFiles: jsonb('project_files').$type<Record<string, string>>().notNull(),
    mdlManifest: text('mdl_manifest'),
    logTail: text('log_tail').notNull().default(''),
    logTruncated: boolean('log_truncated').notNull().default(false),
    ...timestamps(),
  },
  (t) => [
    unique('data_domain_versions_id_domain_idx').on(t.id, t.dataDomainId),
    index('data_domain_versions_domain_created_idx').on(t.dataDomainId, t.createdAt, t.id),
    index('data_domain_versions_building_updated_idx')
      .on(t.updatedAt)
      .where(sql`${t.status} = 'building'`),
    inCheck('data_domain_versions_status_check', t.status, dataDomainVersionStatusSchema.options),
    check('data_domain_versions_ready_manifest_check', sql`${t.status} <> 'ready' or ${t.mdlManifest} is not null`),
  ],
);

export const dataDomains = pgTable(
  'data_domains',
  {
    id: idPk(),
    name: text('name').notNull(),
    slug: text('slug').notNull(),
    description: text('description').notNull().default(''),
    datasource: enumCol('datasource', dataDomainDatasourceSchema.options).notNull(),
    connectionEncrypted: text('connection_encrypted').notNull(),
    onlineVersionId: text('online_version_id'),
    queryApprovalMode: enumCol('query_approval_mode', dataDomainQueryApprovalModeSchema.options)
      .notNull()
      .default('off'),
    createdBy: text('created_by').notNull(),
    ...ownerCols(),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex('data_domains_slug_idx').on(t.slug),
    inCheck('data_domains_datasource_check', t.datasource, dataDomainDatasourceSchema.options),
    inCheck('data_domains_query_approval_mode_check', t.queryApprovalMode, dataDomainQueryApprovalModeSchema.options),
    foreignKey({
      columns: [t.onlineVersionId, t.id],
      foreignColumns: [dataDomainVersions.id, dataDomainVersions.dataDomainId],
      name: 'data_domains_online_version_fk',
    }),
  ],
);

export const dataDomainIdentities = pgTable(
  'data_domain_identities',
  {
    id: idPk(),
    dataDomainId: fk('data_domain_id', (): AnyPgColumn => dataDomains.id),
    businessId: text('business_id').notNull(),
    properties: jsonb('properties').$type<Record<string, string>>().notNull(),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex('data_domain_identities_domain_business_idx').on(t.dataDomainId, t.businessId),
    check('data_domain_identities_business_check', sql`length(${t.businessId}) > 0`),
  ],
);

export const dataDomainQueryLogs = pgTable(
  'data_domain_query_logs',
  {
    id: idPk(),
    dataDomainId: fk('data_domain_id', (): AnyPgColumn => dataDomains.id),
    versionId: text('version_id'),
    serverId: text('server_id').notNull(),
    runId: text('run_id').notNull(),
    actorBusinessId: text('actor_business_id'),
    sqlSummary: text('sql_summary').notNull().default(''),
    rowCount: integer('row_count'),
    status: enumCol('status', dataDomainQueryLogStatusSchema.options).notNull(),
    errorMessage: text('error_message').notNull().default(''),
    durationMs: integer('duration_ms').notNull(),
    ...createdAtCol(),
  },
  (t) => [
    index('data_domain_query_logs_domain_created_idx').on(t.dataDomainId, t.createdAt, t.id),
    index('data_domain_query_logs_run_idx').on(t.runId),
    inCheck('data_domain_query_logs_status_check', t.status, dataDomainQueryLogStatusSchema.options),
  ],
);

export const dataDomainQueryApprovals = pgTable(
  'data_domain_query_approvals',
  {
    id: idPk(),
    dataDomainId: fk('data_domain_id', (): AnyPgColumn => dataDomains.id),
    serverId: text('server_id').notNull(),
    runId: text('run_id').notNull(),
    actorBusinessId: text('actor_business_id'),
    sqlText: text('sql_text').notNull(),
    sqlHash: text('sql_hash').notNull(),
    status: enumCol('status', dataDomainQueryApprovalStatusSchema.options).notNull().default('pending'),
    decisionNote: text('decision_note').notNull().default(''),
    requestedAt: tsNow('requested_at'),
    decidedAt: ts('decided_at'),
    decidedByBusinessId: text('decided_by_business_id'),
  },
  (t) => [
    index('data_domain_query_approvals_domain_created_idx').on(t.dataDomainId, t.requestedAt, t.id),
    uniqueIndex('data_domain_query_approvals_pending_uniq')
      .on(t.dataDomainId, t.runId, t.sqlHash)
      .where(sql`${t.status} = 'pending'`),
    inCheck('data_domain_query_approvals_status_check', t.status, dataDomainQueryApprovalStatusSchema.options),
    check('data_domain_query_approvals_decision_check', sql`(${t.status} = 'pending') = (${t.decidedAt} is null)`),
  ],
);

export const dataDomainEnrichmentProposals = pgTable(
  'data_domain_enrichment_proposals',
  {
    id: idPk(),
    dataDomainId: fk('data_domain_id', (): AnyPgColumn => dataDomains.id),
    sourceVersionId: text('source_version_id').notNull(),
    status: enumCol('status', dataDomainEnrichmentStatusSchema.options).notNull().default('queued'),
    instruction: text('instruction').notNull(),
    knowledgeBaseIds: jsonArr('knowledge_base_ids'),
    summary: text('summary').notNull().default(''),
    projectFiles: jsonb('project_files').$type<Record<string, string>>(),
    error: text('error').notNull().default(''),
    createdBy: text('created_by').notNull(),
    ...timestamps(),
    decidedAt: ts('decided_at'),
    decidedByBusinessId: text('decided_by_business_id'),
  },
  (t) => [
    index('data_domain_enrichment_proposals_domain_created_idx').on(t.dataDomainId, t.createdAt, t.id),
    index('data_domain_enrichment_proposals_generating_updated_idx')
      .on(t.updatedAt)
      .where(sql`${t.status} = 'generating'`),
    inCheck('data_domain_enrichment_proposals_status_check', t.status, dataDomainEnrichmentStatusSchema.options),
    check(
      'data_domain_enrichment_proposals_ready_files_check',
      sql`${t.status} <> 'ready' or ${t.projectFiles} is not null`,
    ),
    check(
      'data_domain_enrichment_proposals_decision_check',
      sql`(${t.status} in (${sqlList(dataDomainEnrichmentStatusSchema.extract(['approved', 'rejected']).options)})) = (${t.decidedAt} is not null)`,
    ),
    foreignKey({
      columns: [t.sourceVersionId, t.dataDomainId],
      foreignColumns: [dataDomainVersions.id, dataDomainVersions.dataDomainId],
      name: 'data_domain_enrichment_proposals_source_version_fk',
    }).onDelete('cascade'),
  ],
);
