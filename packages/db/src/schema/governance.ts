import * as S from '@agentport/shared';
import { sql } from 'drizzle-orm';
import { bigserial, check, integer, pgTable, text, unique } from 'drizzle-orm/pg-core';

import { agents } from './agents.js';
import { agentRuns } from './chat.js';
import * as H from './helpers.js';

const { boolDef, boolDefs, createdAtCol, enumCol, enumDef, enumReq, fk, fkNull, idPk, idx, inCheck } = H;
const { intDef, intReq, jsonCol, jsonReq, nTxts, nullInCheck, num, numDef, ratioCheck, timestamps } = H;
const { ts, tsCols, tsNow, txt, txtDef, txts, uidx } = H;

export const authUsers = pgTable(
  'user',
  {
    id: idPk(),
    ...txts('name email businessId'),
    ...boolDefs('emailVerified disabled'),
    ...nTxts('image username'),
    ...timestamps(),
  },
  (t) => [
    uidx('user_email_idx', t.email),
    uidx('user_username_idx', t.username),
    uidx('user_business_id_idx', t.businessId),
  ],
);

export const authSessions = pgTable(
  'session',
  {
    id: idPk(),
    expiresAt: ts('expires_at').notNull(),
    token: txt('token'),
    ...timestamps(),
    ...nTxts('ipAddress userAgent'),
    userId: fk('user_id', () => authUsers.id),
  },
  (t) => [uidx('session_token_idx', t.token), idx('session_user_idx', t.userId)],
);

export const authAccounts = pgTable(
  'account',
  {
    id: idPk(),
    ...txts('accountId providerId'),
    userId: fk('user_id', () => authUsers.id),
    ...nTxts('accessToken refreshToken idToken scope password'),
    ...tsCols('accessTokenExpiresAt refreshTokenExpiresAt'),
    ...timestamps(),
  },
  (t) => [uidx('account_provider_account_idx', [t.providerId, t.accountId]), idx('account_user_idx', t.userId)],
);

export const authVerifications = pgTable(
  'verification',
  { id: idPk(), ...txts('identifier value'), expiresAt: ts('expires_at').notNull(), ...timestamps() },
  (t) => [idx('verification_identifier_idx', t.identifier)],
);

export const roles = pgTable(
  'roles',
  { id: idPk(), name: txt('name'), systemKey: enumCol('system_key', S.systemKeySchema), ...timestamps() },
  (t) => [
    uidx('roles_name_idx', t.name),
    uidx('roles_system_key_idx', t.systemKey),
    nullInCheck('roles_system_key_check', t.systemKey, S.systemKeySchema),
  ],
);

export const rolePermissions = pgTable(
  'role_permissions',
  {
    roleId: fk('role_id', () => roles.id),
    permissionId: txt('permission_id'),
    scope: enumReq('scope', S.accessScopeSchema),
  },
  (t) => [
    uidx('role_permissions_pk', [t.roleId, t.permissionId, t.scope]),
    idx('role_permissions_permission_idx', t.permissionId),
    inCheck('role_permissions_scope_check', t.scope, S.accessScopeSchema),
  ],
);

export const userRoles = pgTable(
  'user_roles',
  { businessId: txt('business_id'), roleId: fk('role_id', () => roles.id) },
  (t) => [uidx('user_roles_pk', [t.businessId, t.roleId]), idx('user_roles_role_idx', t.roleId)],
);

export const agentMembers = pgTable(
  'agent_members',
  {
    agentId: fk('agent_id', () => agents.id),
    businessId: txt('business_id'),
    ...boolDefs('canUse canMaintain'),
    ...createdAtCol(),
  },
  (t) => [
    uidx('agent_members_pk', [t.agentId, t.businessId]),
    idx('agent_members_business_idx', t.businessId),
    check('agent_members_flags_check', sql`${t.canUse} or ${t.canMaintain}`),
  ],
);

export const departments = pgTable('departments', { id: idPk(), name: txt('name'), ...timestamps() }, (t) => [
  unique('departments_name_unique').on(t.name),
]);

export const departmentMembers = pgTable(
  'department_members',
  {
    departmentId: fk('department_id', () => departments.id),
    businessId: txt('business_id'),
    isManager: boolDef('is_manager'),
    ...createdAtCol(),
  },
  (t) => [
    unique('department_members_department_business_unique').on(t.departmentId, t.businessId),
    uidx('department_members_business_idx', t.businessId),
  ],
);

export const resourceGrants = pgTable(
  'resource_grants',
  {
    id: idPk(),
    resourceKind: enumReq('resource_kind', S.resourceKindSchema),
    ...txts('resourceId businessId'),
    ...boolDefs('canUse canManage'),
    ...timestamps(),
  },
  (t) => [
    unique('resource_grants_resource_business_unique').on(t.resourceKind, t.resourceId, t.businessId),
    idx('resource_grants_business_kind_idx', [t.businessId, t.resourceKind]),
    inCheck('resource_grants_kind_check', t.resourceKind, S.resourceKindSchema),
    check('resource_grants_flags_check', sql`${t.canUse} or ${t.canManage}`),
  ],
);

export const budgetLimits = pgTable(
  'budget_limits',
  {
    id: idPk(),
    scopeKind: enumReq('scope_kind', S.budgetScopeKindSchema),
    scopeId: txt('scope_id'),
    metric: enumReq('metric', S.budgetMetricSchema),
    limitValue: num('limit_value', 14, 4).notNull(),
    alertRatio: numDef('alert_ratio', 4, 3, '0.800'),
    enabled: boolDef('enabled', true),
    ...timestamps(),
  },
  (t) => [
    unique('budget_limits_scope_metric_unique').on(t.scopeKind, t.scopeId, t.metric),
    inCheck('budget_limits_scope_kind_check', t.scopeKind, S.budgetScopeKindSchema),
    inCheck('budget_limits_metric_check', t.metric, S.budgetMetricSchema),
    check(
      'budget_limits_scope_metric_check',
      sql`(${t.scopeKind} in ('user', 'department', 'agent') and ${t.metric} = 'cost_usd_month') or (${t.scopeKind} = 'knowledge_base' and ${t.metric} = 'documents') or (${t.scopeKind} = 'data_domain' and ${t.metric} = 'queries_month')`,
    ),
    check('budget_limits_value_check', sql`${t.limitValue} >= 0`),
    ratioCheck('budget_limits_alert_ratio_check', t.alertRatio),
  ],
);

export const auditLog = pgTable(
  'audit_log',
  {
    id: idPk(),
    actor: txtDef('actor', 'system'),
    actorKind: enumDef('actor_kind', S.auditActorKindSchema, 'service'),
    ...txts('action status hash'),
    ...nTxts('subjectBusinessId target inputDigest requestId prevHash'),
    detail: jsonCol<Record<string, string | null> | null>('detail'),
    durationMs: integer('duration_ms'),
    ...createdAtCol(),
    chainSeq: bigserial('chain_seq', { mode: 'number' }).notNull(),
  },
  (t) => [
    idx('audit_log_created_id_idx', [t.createdAt.desc().nullsFirst(), t.id.desc().nullsFirst()]),
    idx('audit_log_target_created_idx', [t.target, t.createdAt.desc().nullsFirst(), t.id.desc().nullsFirst()]),
    idx('audit_log_chain_seq_idx', t.chainSeq),
    idx('audit_log_action_created_idx', [sql`${t.action} text_pattern_ops`, t.createdAt.desc(), t.id.desc()]),
  ],
);

export const platformBootstrap = pgTable(
  'platform_bootstrap',
  {
    id: idPk(),
    adminBusinessId: text('admin_business_id'),
    rolesRevision: intDef('roles_revision'),
    initializedAt: tsNow('initialized_at'),
  },
  (t) => [check('platform_bootstrap_revision_check', sql`${t.rolesRevision} >= 0`)],
);

export const notifications = pgTable(
  'notifications',
  {
    id: idPk(),
    ...txts('businessId title body link sourceId'),
    kind: enumReq('kind', S.notificationKindSchema),
    readAt: ts('read_at'),
    ...createdAtCol(),
  },
  (t) => [
    uidx('notifications_dedupe_idx', [t.businessId, t.kind, t.sourceId]),
    idx('notifications_list_idx', [t.businessId, t.createdAt, t.id]),
    idx('notifications_unread_idx', [t.businessId, t.createdAt], sql`${t.readAt} is null`),
    idx('notifications_source_unread_idx', [t.kind, t.sourceId], sql`${t.readAt} is null`),
    idx('notifications_kind_created_source_idx', [t.kind, t.createdAt, t.sourceId]),
    inCheck('notifications_kind_check', t.kind, S.notificationKindSchema),
  ],
);

const R = S.RETENTION_DEFAULTS;
const A = S.ALERT_DEFAULTS;
const SL = S.SLO_DEFAULTS;
export const platformSettings = pgTable(
  'platform_settings',
  {
    id: idPk(),
    retentionRunDays: intDef('retention_run_days', R.runDays),
    retentionMessageDays: intDef('retention_message_days', R.messageDays),
    retentionAgentVersions: intDef('retention_agent_versions', R.agentVersions),
    alertRunFailuresEnabled: boolDef('alert_run_failures_enabled', A.runFailures.enabled),
    alertRunFailuresThreshold: intDef('alert_run_failures_threshold', A.runFailures.threshold),
    alertRunFailuresWindowMinutes: intDef('alert_run_failures_window_minutes', A.runFailures.windowMinutes),
    alertQueueFailedEnabled: boolDef('alert_queue_failed_enabled', A.queueFailed.enabled),
    alertQueueFailedThreshold: intDef('alert_queue_failed_threshold', A.queueFailed.threshold),
    alertQueueWaitingEnabled: boolDef('alert_queue_waiting_enabled', A.queueWaiting.enabled),
    alertQueueWaitingThreshold: intDef('alert_queue_waiting_threshold', A.queueWaiting.threshold),
    sloEnabled: boolDef('slo_enabled', SL.enabled),
    sloWindowMinutes: intDef('slo_window_minutes', SL.windowMinutes),
    sloRunSuccessTarget: numDef('slo_run_success_target', 4, 3, SL.runSuccessTarget.toFixed(3)),
    sloRunP95LatencyMs: intDef('slo_run_p95_latency_ms', SL.runP95LatencyMs),
    sloQueueOldestWaitMs: intDef('slo_queue_oldest_wait_ms', SL.queueOldestWaitMs),
    sloProviderErrorRateTarget: numDef('slo_provider_error_rate_target', 4, 3, SL.providerErrorRateTarget.toFixed(3)),
    defaultChatModel: text('default_chat_model'),
    defaultSummaryModel: text('default_summary_model'),
    defaultVisionModel: text('default_vision_model'),
    inviteRegisterEnabled: boolDef('invite_register_enabled', false),
    defaultRetrievalSettings: jsonCol<S.KnowledgeRetrievalDefaults>('default_retrieval_settings'),
    updatedAt: tsNow('updated_at'),
    updatedBy: text('updated_by'),
  },
  (t) => [
    check('platform_settings_run_failures_threshold_check', sql`${t.alertRunFailuresThreshold} > 0`),
    check('platform_settings_run_failures_window_check', sql`${t.alertRunFailuresWindowMinutes} > 0`),
    check('platform_settings_queue_failed_threshold_check', sql`${t.alertQueueFailedThreshold} > 0`),
    check('platform_settings_queue_waiting_threshold_check', sql`${t.alertQueueWaitingThreshold} > 0`),
    check('platform_settings_slo_window_check', sql`${t.sloWindowMinutes} >= 5 and ${t.sloWindowMinutes} <= 1440`),
    ratioCheck('platform_settings_slo_run_success_check', t.sloRunSuccessTarget),
    check('platform_settings_slo_p95_check', sql`${t.sloRunP95LatencyMs} > 0`),
    check('platform_settings_slo_queue_wait_check', sql`${t.sloQueueOldestWaitMs} > 0`),
    ratioCheck('platform_settings_slo_provider_error_check', t.sloProviderErrorRateTarget),
  ],
);

export const inviteLinks = pgTable(
  'invite_links',
  {
    id: idPk(),
    code: txt('code'),
    label: text('label'),
    roleId: fk('role_id', () => roles.id, 'cascade'),
    departmentId: fkNull('department_id', () => departments.id, 'set null'),
    maxUses: integer('max_uses'),
    usedCount: intDef('used_count', 0),
    ...tsCols('expiresAt revokedAt'),
    createdBy: txt('created_by'),
    ...createdAtCol(),
  },
  (t) => [
    uidx('invite_links_code_idx', t.code),
    idx('invite_links_created_idx', [t.createdAt.desc(), t.id.desc()]),
    idx('invite_links_role_idx', t.roleId),
    idx('invite_links_department_idx', t.departmentId, H.nn(t.departmentId)),
    check('invite_links_max_uses_check', sql`${t.maxUses} is null or ${t.maxUses} >= 1`),
    check('invite_links_used_count_check', sql`${t.usedCount} >= 0`),
  ],
);

export const contentPolicies = pgTable(
  'content_policies',
  {
    id: idPk(),
    ...txts('name pattern createdBy'),
    description: txtDef('description'),
    direction: enumReq('direction', S.contentPolicyDirectionSchema),
    action: enumReq('action', S.contentPolicyActionSchema),
    matchType: enumReq('match_type', S.contentPolicyMatchTypeSchema),
    caseSensitive: boolDef('case_sensitive'),
    agentId: text('agent_id'),
    priority: intDef('priority', 100),
    enabled: boolDef('enabled', true),
    version: intDef('version', 1),
    ...timestamps(),
  },
  (t) => [
    idx('content_policies_direction_enabled_idx', [t.direction, t.enabled, t.priority]),
    check('content_policies_priority_check', sql`${t.priority} >= 0`),
    check('content_policies_version_check', sql`${t.version} >= 1`),
    inCheck('content_policies_direction_check', t.direction, S.contentPolicyDirectionSchema),
    inCheck('content_policies_action_check', t.action, S.contentPolicyActionSchema),
    inCheck('content_policies_match_type_check', t.matchType, S.contentPolicyMatchTypeSchema),
  ],
);

export const policyEvents = pgTable(
  'policy_events',
  {
    id: idPk(),
    policyId: fkNull('policy_id', () => contentPolicies.id),
    ...txts('policyName sourceId matchDigest snippet'),
    policyVersion: intReq('policy_version'),
    direction: enumReq('direction', S.contentPolicyDirectionSchema),
    action: enumReq('action', S.contentPolicyActionSchema),
    sourceKind: enumReq('source_kind', S.policySourceKindSchema),
    ...nTxts('runId channelId actor destination'),
    ...createdAtCol(),
  },
  (t) => [
    idx('policy_events_created_idx', t.createdAt),
    idx('policy_events_run_idx', t.runId),
    idx('policy_events_policy_created_idx', [t.policyId, t.createdAt]),
    inCheck('policy_events_direction_check', t.direction, S.contentPolicyDirectionSchema),
    inCheck('policy_events_action_check', t.action, S.contentPolicyActionSchema),
    inCheck('policy_events_source_kind_check', t.sourceKind, S.policySourceKindSchema),
  ],
);

export const policyApprovals = pgTable(
  'policy_approvals',
  {
    id: idPk(),
    policyId: fkNull('policy_id', () => contentPolicies.id),
    ...txts('policyName sourceId payloadHash requestedBy'),
    policyVersion: intReq('policy_version'),
    sourceKind: enumReq('source_kind', S.policySourceKindSchema),
    ...nTxts('runId channelId destination decidedBy note'),
    status: enumDef('status', S.policyApprovalStatusSchema, 'pending'),
    requestedAt: tsNow('requested_at'),
    expiresAt: ts('expires_at').notNull(),
    ...tsCols('decidedAt consumedAt'),
  },
  (t) => [
    idx('policy_approvals_status_expires_idx', [t.status, t.expiresAt]),
    idx('policy_approvals_requester_hash_idx', [t.requestedBy, t.payloadHash]),
    idx('policy_approvals_run_idx', t.runId, H.nn(t.runId)),
    inCheck('policy_approvals_status_check', t.status, S.policyApprovalStatusSchema),
    inCheck('policy_approvals_source_kind_check', t.sourceKind, S.policySourceKindSchema),
  ],
);

export const violationCases = pgTable(
  'violation_cases',
  {
    id: idPk(),
    policyId: fkNull('policy_id', () => contentPolicies.id),
    ...txts('policyName subjectId summary'),
    ...nTxts('eventId runId assigneeBusinessId resolution'),
    subjectKind: enumReq('subject_kind', S.violationSubjectKindSchema),
    severity: enumReq('severity', S.violationSeveritySchema),
    status: enumDef('status', S.violationCaseStatusSchema, 'open'),
    ...timestamps(),
  },
  (t) => [
    idx('violation_cases_status_created_idx', [t.status, t.createdAt]),
    idx('violation_cases_assignee_idx', t.assigneeBusinessId),
    inCheck('violation_cases_subject_kind_check', t.subjectKind, S.violationSubjectKindSchema),
    inCheck('violation_cases_severity_check', t.severity, S.violationSeveritySchema),
    inCheck('violation_cases_status_check', t.status, S.violationCaseStatusSchema),
  ],
);

export const userPreferences = pgTable(
  'user_preferences',
  {
    businessId: text('business_id').primaryKey(),
    content: txtDef('content'),
    revision: intDef('revision'),
    updatedAt: tsNow('updated_at'),
  },
  (t) => [check('user_preferences_revision_check', sql`${t.revision} >= 0`)],
);

export const memoryReviews = pgTable(
  'memory_reviews',
  {
    runId: text('run_id')
      .primaryKey()
      .references(() => agentRuns.id, { onDelete: 'cascade' }),
    ...txts('businessId requestKey requestHash'),
    modelAgentId: fk('model_agent_id', () => agents.id, 'restrict'),
    target: jsonReq<S.MemoryReviewTarget>('target'),
    sources: jsonReq<S.MemoryReviewSource[]>('sources'),
    instruction: txtDef('instruction'),
    before: jsonReq<S.MemoryContentSnapshot>('before'),
    proposal: jsonCol<S.MemoryReviewProposal>('proposal'),
    decision: enumDef('decision', S.memoryReviewDecisionValueSchema, 'pending'),
    appliedChangeId: fkNull('applied_change_id', () => memoryChanges.id, 'cascade'),
    ...createdAtCol(),
  },
  (t) => [
    uidx('memory_reviews_business_request_idx', [t.businessId, t.requestKey]),
    check('memory_reviews_applied_change_check', sql`(${t.decision} = 'applied') = (${t.appliedChangeId} is not null)`),
  ],
);

export const memoryChanges = pgTable(
  'memory_changes',
  {
    id: idPk(),
    businessId: txt('business_id'),
    agentId: fkNull('agent_id', () => agents.id, 'cascade'),
    target: jsonReq<S.MemoryReviewTarget>('target'),
    before: jsonReq<S.MemoryContentSnapshot>('before'),
    after: jsonReq<S.MemoryContentSnapshot>('after'),
    sourceReviewRunId: fkNull('source_review_run_id', () => agentRuns.id),
    reversesChangeId: text('reverses_change_id'),
    state: enumDef('state', [S.memoryChangeStateSchema.value], 'applied'),
    ...createdAtCol(),
  },
  (t) => [
    idx('memory_changes_business_created_idx', [t.businessId, t.createdAt]),
    idx('memory_changes_agent_created_idx', [t.agentId, t.createdAt]),
  ],
);
