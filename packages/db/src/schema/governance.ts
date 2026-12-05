import type {
  MemoryContentSnapshot,
  MemoryReviewProposal,
  MemoryReviewSource,
  MemoryReviewTarget,
} from '@agentport/shared';
import {
  ALERT_DEFAULTS,
  accessScopeSchema,
  auditActorKindSchema,
  budgetMetricSchema,
  budgetScopeKindSchema,
  contentPolicyActionSchema,
  contentPolicyDirectionSchema,
  contentPolicyMatchTypeSchema,
  memoryChangeStateSchema,
  memoryReviewDecisionValueSchema,
  notificationKindSchema,
  policyApprovalStatusSchema,
  policySourceKindSchema,
  RETENTION_DEFAULTS,
  resourceKindSchema,
  SLO_DEFAULTS,
  systemKeySchema,
  violationCaseStatusSchema,
  violationSeveritySchema,
  violationSubjectKindSchema,
} from '@agentport/shared';
import { sql } from 'drizzle-orm';
import {
  bigserial,
  boolean,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  unique,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { agents } from './agents.js';
import { agentRuns } from './chat.js';
import {
  createdAtCol,
  enumCol,
  fk,
  fkNull,
  idPk,
  inCheck,
  nullInCheck,
  timestamps,
  ts,
  tsNow,
} from './helpers.js';

export const authUsers = pgTable(
  'user',
  {
    id: idPk(),
    name: text('name').notNull(),
    email: text('email').notNull(),
    emailVerified: boolean('email_verified').notNull().default(false),
    image: text('image'),
    username: text('username'),
    businessId: text('business_id').notNull(),
    disabled: boolean('disabled').notNull().default(false),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex('user_email_idx').on(t.email),
    uniqueIndex('user_username_idx').on(t.username),
    uniqueIndex('user_business_id_idx').on(t.businessId),
  ],
);

export const authSessions = pgTable(
  'session',
  {
    id: idPk(),
    expiresAt: ts('expires_at').notNull(),
    token: text('token').notNull(),
    ...timestamps(),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    userId: fk('user_id', () => authUsers.id),
  },
  (t) => [uniqueIndex('session_token_idx').on(t.token), index('session_user_idx').on(t.userId)],
);

export const authAccounts = pgTable(
  'account',
  {
    id: idPk(),
    accountId: text('account_id').notNull(),
    providerId: text('provider_id').notNull(),
    userId: fk('user_id', () => authUsers.id),
    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    idToken: text('id_token'),
    accessTokenExpiresAt: ts('access_token_expires_at'),
    refreshTokenExpiresAt: ts('refresh_token_expires_at'),
    scope: text('scope'),
    password: text('password'),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex('account_provider_account_idx').on(t.providerId, t.accountId),
    index('account_user_idx').on(t.userId),
  ],
);

export const authVerifications = pgTable(
  'verification',
  {
    id: idPk(),
    identifier: text('identifier').notNull(),
    value: text('value').notNull(),
    expiresAt: ts('expires_at').notNull(),
    ...timestamps(),
  },
  (t) => [index('verification_identifier_idx').on(t.identifier)],
);

export const roles = pgTable(
  'roles',
  {
    id: idPk(),
    name: text('name').notNull(),
    systemKey: enumCol('system_key', systemKeySchema.options),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex('roles_name_idx').on(t.name),
    uniqueIndex('roles_system_key_idx').on(t.systemKey),
    nullInCheck('roles_system_key_check', t.systemKey, systemKeySchema.options),
  ],
);

export const rolePermissions = pgTable(
  'role_permissions',
  {
    roleId: fk('role_id', () => roles.id),
    permissionId: text('permission_id').notNull(),
    scope: enumCol('scope', accessScopeSchema.options).notNull(),
  },
  (t) => [
    uniqueIndex('role_permissions_pk').on(t.roleId, t.permissionId, t.scope),
    index('role_permissions_permission_idx').on(t.permissionId),
    inCheck('role_permissions_scope_check', t.scope, accessScopeSchema.options),
  ],
);

export const userRoles = pgTable(
  'user_roles',
  { businessId: text('business_id').notNull(), roleId: fk('role_id', () => roles.id) },
  (t) => [
    uniqueIndex('user_roles_pk').on(t.businessId, t.roleId),
    index('user_roles_role_idx').on(t.roleId),
  ],
);

export const agentMembers = pgTable(
  'agent_members',
  {
    agentId: fk('agent_id', () => agents.id),
    businessId: text('business_id').notNull(),
    canUse: boolean('can_use').notNull().default(false),
    canMaintain: boolean('can_maintain').notNull().default(false),
    ...createdAtCol(),
  },
  (t) => [
    uniqueIndex('agent_members_pk').on(t.agentId, t.businessId),
    index('agent_members_business_idx').on(t.businessId),
    check('agent_members_flags_check', sql`${t.canUse} or ${t.canMaintain}`),
  ],
);

export const departments = pgTable(
  'departments',
  { id: idPk(), name: text('name').notNull(), ...timestamps() },
  (t) => [unique('departments_name_unique').on(t.name)],
);

export const departmentMembers = pgTable(
  'department_members',
  {
    departmentId: fk('department_id', () => departments.id),
    businessId: text('business_id').notNull(),
    isManager: boolean('is_manager').notNull().default(false),
    ...createdAtCol(),
  },
  (t) => [
    unique('department_members_department_business_unique').on(t.departmentId, t.businessId),
    uniqueIndex('department_members_business_idx').on(t.businessId),
  ],
);

export const resourceGrants = pgTable(
  'resource_grants',
  {
    id: idPk(),
    resourceKind: enumCol('resource_kind', resourceKindSchema.options).notNull(),
    resourceId: text('resource_id').notNull(),
    businessId: text('business_id').notNull(),
    canUse: boolean('can_use').notNull().default(false),
    canManage: boolean('can_manage').notNull().default(false),
    ...timestamps(),
  },
  (t) => [
    unique('resource_grants_resource_business_unique').on(
      t.resourceKind,
      t.resourceId,
      t.businessId,
    ),
    index('resource_grants_business_kind_idx').on(t.businessId, t.resourceKind),
    inCheck('resource_grants_kind_check', t.resourceKind, resourceKindSchema.options),
    check('resource_grants_flags_check', sql`${t.canUse} or ${t.canManage}`),
  ],
);

export const budgetLimits = pgTable(
  'budget_limits',
  {
    id: idPk(),
    scopeKind: enumCol('scope_kind', budgetScopeKindSchema.options).notNull(),
    scopeId: text('scope_id').notNull(),
    metric: enumCol('metric', budgetMetricSchema.options).notNull(),
    limitValue: numeric('limit_value', { precision: 14, scale: 4 }).notNull(),
    alertRatio: numeric('alert_ratio', { precision: 4, scale: 3 }).notNull().default('0.800'),
    enabled: boolean('enabled').notNull().default(true),
    ...timestamps(),
  },
  (t) => [
    unique('budget_limits_scope_metric_unique').on(t.scopeKind, t.scopeId, t.metric),
    index('budget_limits_scope_idx').on(t.scopeKind, t.scopeId),
    inCheck('budget_limits_scope_kind_check', t.scopeKind, budgetScopeKindSchema.options),
    inCheck('budget_limits_metric_check', t.metric, budgetMetricSchema.options),
    check(
      'budget_limits_scope_metric_check',
      sql`(${t.scopeKind} in ('user', 'department', 'agent') and ${t.metric} = 'cost_usd_month') or (${t.scopeKind} = 'knowledge_base' and ${t.metric} = 'documents') or (${t.scopeKind} = 'data_domain' and ${t.metric} = 'queries_month')`,
    ),
    check('budget_limits_value_check', sql`${t.limitValue} >= 0`),
    check('budget_limits_alert_ratio_check', sql`${t.alertRatio} >= 0 and ${t.alertRatio} <= 1`),
  ],
);

export const auditLog = pgTable(
  'audit_log',
  {
    id: idPk(),
    actor: text('actor').notNull().default('system'),
    actorKind: enumCol('actor_kind', auditActorKindSchema.options).notNull().default('service'),
    subjectBusinessId: text('subject_business_id'),
    action: text('action').notNull(),
    target: text('target'),
    inputDigest: text('input_digest'),
    detail: jsonb('detail').$type<Record<string, string | null> | null>(),
    status: text('status').notNull(),
    durationMs: integer('duration_ms'),
    requestId: text('request_id'),
    ...createdAtCol(),
    chainSeq: bigserial('chain_seq', { mode: 'number' }).notNull(),
    prevHash: text('prev_hash'),
    hash: text('hash'),
  },
  (t) => [
    index('audit_log_created_idx').on(t.createdAt),
    index('audit_log_chain_seq_idx').on(t.chainSeq),
    index('audit_log_action_created_idx').on(
      sql`${t.action} text_pattern_ops`,
      t.createdAt.desc(),
      t.id.desc(),
    ),
  ],
);

export const platformBootstrap = pgTable(
  'platform_bootstrap',
  {
    id: idPk(),
    adminBusinessId: text('admin_business_id'),
    rolesRevision: integer('roles_revision').notNull().default(0),
    initializedAt: tsNow('initialized_at'),
  },
  (t) => [check('platform_bootstrap_revision_check', sql`${t.rolesRevision} >= 0`)],
);

export const notifications = pgTable(
  'notifications',
  {
    id: idPk(),
    businessId: text('business_id').notNull(),
    kind: enumCol('kind', notificationKindSchema.options).notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    link: text('link').notNull(),
    sourceId: text('source_id').notNull(),
    readAt: ts('read_at'),
    ...createdAtCol(),
  },
  (t) => [
    uniqueIndex('notifications_dedupe_idx').on(t.businessId, t.kind, t.sourceId),
    index('notifications_list_idx').on(t.businessId, t.createdAt, t.id),
    index('notifications_unread_idx').on(t.businessId, t.createdAt).where(sql`${t.readAt} is null`),
    inCheck('notifications_kind_check', t.kind, notificationKindSchema.options),
  ],
);

export const platformSettings = pgTable(
  'platform_settings',
  {
    id: idPk(),
    retentionRunDays: integer('retention_run_days').notNull().default(RETENTION_DEFAULTS.runDays),
    retentionMessageDays: integer('retention_message_days')
      .notNull()
      .default(RETENTION_DEFAULTS.messageDays),
    retentionAgentVersions: integer('retention_agent_versions')
      .notNull()
      .default(RETENTION_DEFAULTS.agentVersions),
    alertRunFailuresEnabled: boolean('alert_run_failures_enabled')
      .notNull()
      .default(ALERT_DEFAULTS.runFailures.enabled),
    alertRunFailuresThreshold: integer('alert_run_failures_threshold')
      .notNull()
      .default(ALERT_DEFAULTS.runFailures.threshold),
    alertRunFailuresWindowMinutes: integer('alert_run_failures_window_minutes')
      .notNull()
      .default(ALERT_DEFAULTS.runFailures.windowMinutes),
    alertQueueFailedEnabled: boolean('alert_queue_failed_enabled')
      .notNull()
      .default(ALERT_DEFAULTS.queueFailed.enabled),
    alertQueueFailedThreshold: integer('alert_queue_failed_threshold')
      .notNull()
      .default(ALERT_DEFAULTS.queueFailed.threshold),
    alertQueueWaitingEnabled: boolean('alert_queue_waiting_enabled')
      .notNull()
      .default(ALERT_DEFAULTS.queueWaiting.enabled),
    alertQueueWaitingThreshold: integer('alert_queue_waiting_threshold')
      .notNull()
      .default(ALERT_DEFAULTS.queueWaiting.threshold),
    sloEnabled: boolean('slo_enabled').notNull().default(SLO_DEFAULTS.enabled),
    sloWindowMinutes: integer('slo_window_minutes').notNull().default(SLO_DEFAULTS.windowMinutes),
    sloRunSuccessTarget: numeric('slo_run_success_target', { precision: 4, scale: 3 })
      .notNull()
      .default(SLO_DEFAULTS.runSuccessTarget.toFixed(3)),
    sloRunP95LatencyMs: integer('slo_run_p95_latency_ms')
      .notNull()
      .default(SLO_DEFAULTS.runP95LatencyMs),
    sloQueueOldestWaitMs: integer('slo_queue_oldest_wait_ms')
      .notNull()
      .default(SLO_DEFAULTS.queueOldestWaitMs),
    sloProviderErrorRateTarget: numeric('slo_provider_error_rate_target', {
      precision: 4,
      scale: 3,
    })
      .notNull()
      .default(SLO_DEFAULTS.providerErrorRateTarget.toFixed(3)),
    updatedAt: tsNow('updated_at'),
    updatedBy: text('updated_by'),
  },
  (t) => [
    check(
      'platform_settings_run_failures_threshold_check',
      sql`${t.alertRunFailuresThreshold} > 0`,
    ),
    check(
      'platform_settings_run_failures_window_check',
      sql`${t.alertRunFailuresWindowMinutes} > 0`,
    ),
    check(
      'platform_settings_queue_failed_threshold_check',
      sql`${t.alertQueueFailedThreshold} > 0`,
    ),
    check(
      'platform_settings_queue_waiting_threshold_check',
      sql`${t.alertQueueWaitingThreshold} > 0`,
    ),
    check(
      'platform_settings_slo_window_check',
      sql`${t.sloWindowMinutes} >= 5 and ${t.sloWindowMinutes} <= 1440`,
    ),
    check(
      'platform_settings_slo_run_success_check',
      sql`${t.sloRunSuccessTarget} >= 0 and ${t.sloRunSuccessTarget} <= 1`,
    ),
    check('platform_settings_slo_p95_check', sql`${t.sloRunP95LatencyMs} > 0`),
    check('platform_settings_slo_queue_wait_check', sql`${t.sloQueueOldestWaitMs} > 0`),
    check(
      'platform_settings_slo_provider_error_check',
      sql`${t.sloProviderErrorRateTarget} >= 0 and ${t.sloProviderErrorRateTarget} <= 1`,
    ),
  ],
);

export const contentPolicies = pgTable(
  'content_policies',
  {
    id: idPk(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    direction: enumCol('direction', contentPolicyDirectionSchema.options).notNull(),
    action: enumCol('action', contentPolicyActionSchema.options).notNull(),
    matchType: enumCol('match_type', contentPolicyMatchTypeSchema.options).notNull(),
    pattern: text('pattern').notNull(),
    caseSensitive: boolean('case_sensitive').notNull().default(false),
    agentId: text('agent_id'),
    priority: integer('priority').notNull().default(100),
    enabled: boolean('enabled').notNull().default(true),
    version: integer('version').notNull().default(1),
    createdBy: text('created_by').notNull(),
    ...timestamps(),
  },
  (t) => [
    index('content_policies_direction_enabled_idx').on(t.direction, t.enabled, t.priority),
    check('content_policies_priority_check', sql`${t.priority} >= 0`),
    check('content_policies_version_check', sql`${t.version} >= 1`),
    inCheck('content_policies_direction_check', t.direction, contentPolicyDirectionSchema.options),
    inCheck('content_policies_action_check', t.action, contentPolicyActionSchema.options),
    inCheck('content_policies_match_type_check', t.matchType, contentPolicyMatchTypeSchema.options),
  ],
);

export const policyEvents = pgTable(
  'policy_events',
  {
    id: idPk(),
    policyId: fkNull('policy_id', () => contentPolicies.id),
    policyName: text('policy_name').notNull(),
    policyVersion: integer('policy_version').notNull(),
    direction: enumCol('direction', contentPolicyDirectionSchema.options).notNull(),
    action: enumCol('action', contentPolicyActionSchema.options).notNull(),
    sourceKind: enumCol('source_kind', policySourceKindSchema.options).notNull(),
    sourceId: text('source_id').notNull(),
    runId: text('run_id'),
    channelId: text('channel_id'),
    actor: text('actor'),
    matchDigest: text('match_digest').notNull(),
    snippet: text('snippet').notNull(),
    destination: text('destination'),
    ...createdAtCol(),
  },
  (t) => [
    index('policy_events_created_idx').on(t.createdAt),
    index('policy_events_run_idx').on(t.runId),
    index('policy_events_policy_created_idx').on(t.policyId, t.createdAt),
    inCheck('policy_events_direction_check', t.direction, contentPolicyDirectionSchema.options),
    inCheck('policy_events_action_check', t.action, contentPolicyActionSchema.options),
    inCheck('policy_events_source_kind_check', t.sourceKind, policySourceKindSchema.options),
  ],
);

export const policyApprovals = pgTable(
  'policy_approvals',
  {
    id: idPk(),
    policyId: fkNull('policy_id', () => contentPolicies.id),
    policyName: text('policy_name').notNull(),
    policyVersion: integer('policy_version').notNull(),
    sourceKind: enumCol('source_kind', policySourceKindSchema.options).notNull(),
    sourceId: text('source_id').notNull(),
    runId: text('run_id'),
    channelId: text('channel_id'),
    payloadHash: text('payload_hash').notNull(),
    destination: text('destination'),
    status: enumCol('status', policyApprovalStatusSchema.options).notNull().default('pending'),
    requestedBy: text('requested_by').notNull(),
    requestedAt: tsNow('requested_at'),
    decidedBy: text('decided_by'),
    decidedAt: ts('decided_at'),
    expiresAt: ts('expires_at').notNull(),
    note: text('note'),
    consumedAt: ts('consumed_at'),
  },
  (t) => [
    index('policy_approvals_status_expires_idx').on(t.status, t.expiresAt),
    index('policy_approvals_requester_hash_idx').on(t.requestedBy, t.payloadHash),
    inCheck('policy_approvals_status_check', t.status, policyApprovalStatusSchema.options),
    inCheck('policy_approvals_source_kind_check', t.sourceKind, policySourceKindSchema.options),
  ],
);

export const violationCases = pgTable(
  'violation_cases',
  {
    id: idPk(),
    policyId: fkNull('policy_id', () => contentPolicies.id),
    policyName: text('policy_name').notNull(),
    eventId: text('event_id'),
    runId: text('run_id'),
    subjectKind: enumCol('subject_kind', violationSubjectKindSchema.options).notNull(),
    subjectId: text('subject_id').notNull(),
    severity: enumCol('severity', violationSeveritySchema.options).notNull(),
    status: enumCol('status', violationCaseStatusSchema.options).notNull().default('open'),
    assigneeBusinessId: text('assignee_business_id'),
    summary: text('summary').notNull(),
    resolution: text('resolution'),
    ...timestamps(),
  },
  (t) => [
    index('violation_cases_status_created_idx').on(t.status, t.createdAt),
    index('violation_cases_assignee_idx').on(t.assigneeBusinessId),
    inCheck(
      'violation_cases_subject_kind_check',
      t.subjectKind,
      violationSubjectKindSchema.options,
    ),
    inCheck('violation_cases_severity_check', t.severity, violationSeveritySchema.options),
    inCheck('violation_cases_status_check', t.status, violationCaseStatusSchema.options),
  ],
);

export const userPreferences = pgTable(
  'user_preferences',
  {
    businessId: text('business_id').primaryKey(),
    content: text('content').notNull().default(''),
    revision: integer('revision').notNull().default(0),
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
    businessId: text('business_id').notNull(),
    requestKey: text('request_key').notNull(),
    requestHash: text('request_hash').notNull(),
    modelAgentId: fk('model_agent_id', () => agents.id, 'restrict'),
    target: jsonb('target').$type<MemoryReviewTarget>().notNull(),
    sources: jsonb('sources').$type<MemoryReviewSource[]>().notNull(),
    instruction: text('instruction').notNull().default(''),
    before: jsonb('before').$type<MemoryContentSnapshot>().notNull(),
    proposal: jsonb('proposal').$type<MemoryReviewProposal>(),
    decision: enumCol('decision', memoryReviewDecisionValueSchema.options)
      .notNull()
      .default('pending'),
    appliedChangeId: fkNull('applied_change_id', () => memoryChanges.id, 'cascade'),
    ...createdAtCol(),
  },
  (t) => [
    uniqueIndex('memory_reviews_business_request_idx').on(t.businessId, t.requestKey),
    check(
      'memory_reviews_applied_change_check',
      sql`(${t.decision} = 'applied') = (${t.appliedChangeId} is not null)`,
    ),
  ],
);

export const memoryChanges = pgTable(
  'memory_changes',
  {
    id: idPk(),
    businessId: text('business_id').notNull(),
    agentId: fkNull('agent_id', () => agents.id, 'cascade'),
    target: jsonb('target').$type<MemoryReviewTarget>().notNull(),
    before: jsonb('before').$type<MemoryContentSnapshot>().notNull(),
    after: jsonb('after').$type<MemoryContentSnapshot>().notNull(),
    sourceReviewRunId: fkNull('source_review_run_id', () => agentRuns.id),
    reversesChangeId: text('reverses_change_id'),
    state: enumCol('state', [memoryChangeStateSchema.value]).notNull().default('applied'),
    ...createdAtCol(),
  },
  (t) => [
    index('memory_changes_business_created_idx').on(t.businessId, t.createdAt),
    index('memory_changes_agent_created_idx').on(t.agentId, t.createdAt),
  ],
);
