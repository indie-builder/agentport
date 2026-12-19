import * as S from '@agentport/shared';
import { sql } from 'drizzle-orm';
import { type AnyPgColumn, boolean, check, foreignKey, integer, pgTable, text, unique } from 'drizzle-orm/pg-core';

import * as H from './helpers.js';

const { boolDef, createdAtCol, enumCol, enumDef, enumReq, fk, idPk, idx, inCheck, intDef, intReq } = H;
const { jsonArr, jsonCol, jsonReq, nTxts, nullInCheck, num, numDef, ownerCols, ratioCheck, sqlList } = H;
const { timestamps, ts, tsCols, tsNow, txt, txtDef, txtDefs, txts, uidx } = H;

export const servers = pgTable(
  'servers',
  {
    id: idPk(),
    name: txt('name'),
    kind: enumReq('kind', S.serverKindSchema),
    description: txtDef('description'),
    config: jsonReq<Record<string, unknown>>('config'),
    secretsEncrypted: text('secrets_encrypted'),
    ...ownerCols(),
    lastTestedAt: ts('last_tested_at'),
    lastTestOk: boolean('last_test_ok'),
    lastToolCount: integer('last_tool_count'),
    lastTestRuntimeEnvironment: jsonCol<S.ResolvedRuntimeEnvironment>('last_test_runtime_environment'),
    ...timestamps(),
  },
  (t) => [uidx('servers_name_idx', t.name), inCheck('servers_kind_check', t.kind, S.serverKindSchema)],
);

export const apiTools = pgTable(
  'api_tools',
  {
    id: idPk(),
    serverId: fk('server_id', () => servers.id),
    ...txts('name method pathTemplate'),
    description: txtDef('description'),
    inputSchema: jsonReq<Record<string, unknown>>('input_schema'),
    outputSchema: jsonCol<Record<string, unknown>>('output_schema'),
    paramsIn: enumDef('params_in', S.apiToolParamsInSchema, 'query'),
    enabled: boolDef('enabled', true),
    approvalMode: enumDef('approval_mode', S.apiToolApprovalModeSchema, 'allow'),
    ...createdAtCol(),
  },
  (t) => [uidx('api_tools_server_name_idx', [t.serverId, t.name])],
);

export const modelProviders = pgTable(
  'model_providers',
  {
    id: idPk(),
    ...txts('name baseUrl credentialEncrypted'),
    protocol: enumDef('protocol', [S.modelProviderProtocolSchema.value], 'anthropic'),
    models: jsonArr('models'),
    priority: intDef('priority', 100),
    enabled: boolDef('enabled', true),
    monthlyBudgetUsd: num('monthly_budget_usd', 14, 4),
    alertRatio: numDef('alert_ratio', 4, 3, '0.800'),
    lastError: text('last_error'),
    ...tsCols('lastErrorAt lastSuccessAt'),
    ...timestamps(),
  },
  (t) => [
    uidx('model_providers_name_idx', t.name),
    idx('model_providers_enabled_priority_idx', [t.enabled, t.priority]),
    check('model_providers_priority_check', sql`${t.priority} >= 0`),
    ratioCheck('model_providers_alert_ratio_check', t.alertRatio),
    check('model_providers_budget_check', sql`${t.monthlyBudgetUsd} is null or ${t.monthlyBudgetUsd} >= 0`),
    check(
      'model_providers_protocol_check',
      sql`${t.protocol} = ${sql.raw(`'${S.modelProviderProtocolSchema.value}'`)}`,
    ),
  ],
);

export const providerRequestLogs = pgTable(
  'provider_request_logs',
  {
    id: idPk(),
    ...nTxts('runId model upstreamRequestId failoverFromProviderId'),
    providerId: fk('provider_id', () => modelProviders.id, 'restrict'),
    statusCode: integer('status_code'),
    errorKind: enumCol('error_kind', S.providerErrorKindSchema),
    durationMs: intReq('duration_ms'),
    ...createdAtCol(),
  },
  (t) => [
    idx('provider_request_logs_provider_created_idx', [t.providerId, t.createdAt]),
    idx('provider_request_logs_run_idx', t.runId),
    idx(
      'provider_request_logs_run_ok_idx',
      [t.runId, t.providerId],
      sql`${t.statusCode} >= 200 and ${t.statusCode} < 300 and ${t.errorKind} is null`,
    ),
    idx('provider_request_logs_created_idx', t.createdAt),
    nullInCheck('provider_request_logs_error_kind_check', t.errorKind, S.providerErrorKindSchema),
  ],
);

export const runtimeEnvironmentVersions = pgTable(
  'runtime_environment_versions',
  {
    id: idPk(),
    environmentId: fk('environment_id', (): AnyPgColumn => runtimeEnvironments.id, 'restrict'),
    ...txts('dockerfile baseImageId'),
    status: enumDef('status', S.runtimeEnvironmentVersionStatusSchema, 'queued'),
    ...nTxts('imageTag imageId error'),
    buildLog: txtDef('build_log'),
    logTruncated: boolDef('log_truncated'),
    ...tsCols('startedAt finishedAt'),
    ...createdAtCol(),
  },
  (t) => [
    unique('runtime_environment_versions_id_environment_idx').on(t.id, t.environmentId),
    idx('runtime_environment_versions_environment_created_idx', [t.environmentId, t.createdAt, t.id]),
    inCheck('runtime_environment_versions_status_check', t.status, S.runtimeEnvironmentVersionStatusSchema),
    check('runtime_environment_versions_ready_image_check', sql`${t.status} <> 'ready' or ${t.imageId} is not null`),
  ],
);

export const runtimeEnvironments = pgTable(
  'runtime_environments',
  {
    id: idPk(),
    name: txt('name'),
    dockerfile: txtDef('dockerfile', S.DEFAULT_RUNTIME_DOCKERFILE),
    isDefault: boolDef('is_default'),
    onlineVersionId: text('online_version_id'),
    ...ownerCols(),
    ...timestamps(),
  },
  (t) => [
    uidx('runtime_environments_name_idx', t.name),
    uidx('runtime_environments_default_idx', t.isDefault, sql`${t.isDefault} = true`),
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
    status: enumDef('status', S.dataDomainVersionStatusSchema, 'queued'),
    projectFiles: jsonReq<Record<string, string>>('project_files'),
    mdlManifest: text('mdl_manifest'),
    logTail: txtDef('log_tail'),
    logTruncated: boolDef('log_truncated'),
    ...timestamps(),
  },
  (t) => [
    unique('data_domain_versions_id_domain_idx').on(t.id, t.dataDomainId),
    idx('data_domain_versions_domain_created_idx', [t.dataDomainId, t.createdAt, t.id]),
    idx('data_domain_versions_building_updated_idx', t.updatedAt, sql`${t.status} = 'building'`),
    inCheck('data_domain_versions_status_check', t.status, S.dataDomainVersionStatusSchema),
    check('data_domain_versions_ready_manifest_check', sql`${t.status} <> 'ready' or ${t.mdlManifest} is not null`),
  ],
);

export const dataDomains = pgTable(
  'data_domains',
  {
    id: idPk(),
    ...txts('name slug connectionEncrypted createdBy'),
    description: txtDef('description'),
    datasource: enumReq('datasource', S.dataDomainDatasourceSchema),
    onlineVersionId: text('online_version_id'),
    queryApprovalMode: enumDef('query_approval_mode', S.dataDomainQueryApprovalModeSchema, 'off'),
    ...ownerCols(),
    ...timestamps(),
  },
  (t) => [
    uidx('data_domains_slug_idx', t.slug),
    inCheck('data_domains_datasource_check', t.datasource, S.dataDomainDatasourceSchema),
    inCheck('data_domains_query_approval_mode_check', t.queryApprovalMode, S.dataDomainQueryApprovalModeSchema),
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
    businessId: txt('business_id'),
    properties: jsonReq<Record<string, string>>('properties'),
    ...timestamps(),
  },
  (t) => [
    uidx('data_domain_identities_domain_business_idx', [t.dataDomainId, t.businessId]),
    check('data_domain_identities_business_check', sql`length(${t.businessId}) > 0`),
  ],
);

export const dataDomainQueryLogs = pgTable(
  'data_domain_query_logs',
  {
    id: idPk(),
    dataDomainId: fk('data_domain_id', (): AnyPgColumn => dataDomains.id),
    ...nTxts('versionId actorBusinessId'),
    ...txts('serverId runId'),
    ...txtDefs('sqlSummary errorMessage'),
    rowCount: integer('row_count'),
    status: enumReq('status', S.dataDomainQueryLogStatusSchema),
    durationMs: intReq('duration_ms'),
    ...createdAtCol(),
  },
  (t) => [
    idx('data_domain_query_logs_domain_created_idx', [t.dataDomainId, t.createdAt, t.id]),
    idx('data_domain_query_logs_run_idx', t.runId),
    inCheck('data_domain_query_logs_status_check', t.status, S.dataDomainQueryLogStatusSchema),
  ],
);

export const dataDomainQueryApprovals = pgTable(
  'data_domain_query_approvals',
  {
    id: idPk(),
    dataDomainId: fk('data_domain_id', (): AnyPgColumn => dataDomains.id),
    ...txts('serverId runId sqlText sqlHash'),
    ...nTxts('actorBusinessId decidedByBusinessId'),
    status: enumDef('status', S.dataDomainQueryApprovalStatusSchema, 'pending'),
    decisionNote: txtDef('decision_note'),
    requestedAt: tsNow('requested_at'),
    decidedAt: ts('decided_at'),
  },
  (t) => [
    idx('data_domain_query_approvals_domain_created_idx', [t.dataDomainId, t.requestedAt, t.id]),
    uidx(
      'data_domain_query_approvals_pending_uniq',
      [t.dataDomainId, t.runId, t.sqlHash],
      sql`${t.status} = 'pending'`,
    ),
    inCheck('data_domain_query_approvals_status_check', t.status, S.dataDomainQueryApprovalStatusSchema),
    check('data_domain_query_approvals_decision_check', sql`(${t.status} = 'pending') = (${t.decidedAt} is null)`),
  ],
);

export const dataDomainEnrichmentProposals = pgTable(
  'data_domain_enrichment_proposals',
  {
    id: idPk(),
    dataDomainId: fk('data_domain_id', (): AnyPgColumn => dataDomains.id),
    ...txts('sourceVersionId instruction createdBy'),
    status: enumDef('status', S.dataDomainEnrichmentStatusSchema, 'queued'),
    knowledgeBaseIds: jsonArr('knowledge_base_ids'),
    ...txtDefs('summary error'),
    projectFiles: jsonCol<Record<string, string>>('project_files'),
    ...timestamps(),
    decidedAt: ts('decided_at'),
    decidedByBusinessId: text('decided_by_business_id'),
  },
  (t) => [
    idx('data_domain_enrichment_proposals_domain_created_idx', [t.dataDomainId, t.createdAt, t.id]),
    idx('data_domain_enrichment_proposals_generating_updated_idx', t.updatedAt, sql`${t.status} = 'generating'`),
    inCheck('data_domain_enrichment_proposals_status_check', t.status, S.dataDomainEnrichmentStatusSchema),
    check(
      'data_domain_enrichment_proposals_ready_files_check',
      sql`${t.status} <> 'ready' or ${t.projectFiles} is not null`,
    ),
    check(
      'data_domain_enrichment_proposals_decision_check',
      sql`(${t.status} in (${sqlList(S.dataDomainEnrichmentStatusSchema.extract(['approved', 'rejected']).options)})) = (${t.decidedAt} is not null)`,
    ),
    foreignKey({
      columns: [t.sourceVersionId, t.dataDomainId],
      foreignColumns: [dataDomainVersions.id, dataDomainVersions.dataDomainId],
      name: 'data_domain_enrichment_proposals_source_version_fk',
    }).onDelete('cascade'),
  ],
);

export const userEnvVars = pgTable(
  'user_env_vars',
  {
    id: idPk(),
    ...txts('userId key encryptedValue'),
    description: text('description'),
    scope: enumDef('scope', S.userEnvVarScopeSchema, 'sandbox'),
    ...timestamps(),
  },
  (t) => [
    uidx('user_env_vars_user_key_idx', [t.userId, t.key]),
    idx('user_env_vars_user_idx', t.userId),
    inCheck('user_env_vars_scope_check', t.scope, S.userEnvVarScopeSchema),
  ],
);
