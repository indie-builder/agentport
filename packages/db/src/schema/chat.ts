import type {
  AgentDefinition,
  AgentResourceVersions,
  ChatEvent,
  EvalJudgeMode,
  MessageAttachment,
  NativeQuestions,
} from '@agentport/shared';
import {
  channelAgentStatusSchema,
  channelMessageKindSchema,
  channelRoleSchema,
  chatMessageRoleSchema,
  DEFAULT_TIMEZONE,
  evalJudgeModeSchema,
  evalRunStatusSchema,
  runErrorKindSchema,
  runFeedbackDecisionSchema,
  runQuestionStatusSchema,
  runStatusSchema,
  runSubjectKindSchema,
  runTriggerSchema,
  scheduleMissedPolicySchema,
  serviceIdSchema,
  uiFormatSchema,
} from '@agentport/shared';
import { eq, isNotNull, sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  bigint,
  bigserial,
  boolean,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  smallint,
  text,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

import { agents } from './agents.js';
import { createdAtCol, enumCol, fk, fkNull, idPk, inCheck, sqlList, timestamps, ts, tsNow } from './helpers.js';
import { modelProviders, servers } from './platform.js';

export const conversations = pgTable(
  'conversations',
  {
    id: idPk(),
    agentId: fk('agent_id', () => agents.id),
    title: text('title').notNull().default(''),
    createdBy: text('created_by'),
    serviceId: enumCol('service_id', serviceIdSchema.options),
    channelId: fkNull('channel_id', () => channels.id, 'cascade'),
    parentId: fkNull('parent_id', (): AnyPgColumn => conversations.id),
    branchOfMessageId: text('branch_of_message_id'),
    sdkSessionId: text('sdk_session_id'),
    forkFromSdkMessageUuid: text('fork_from_sdk_message_uuid'),
    ...createdAtCol(),
    lastMessageAt: tsNow('last_message_at'),
    dataDomainRestricted: boolean('data_domain_restricted').notNull().default(false),
    providerDestination: text('provider_destination'),
  },
  (t) => [
    index('conversations_agent_idx').on(t.agentId),
    index('conversations_parent_idx').on(t.parentId),
    index('conversations_last_message_idx').on(t.lastMessageAt.desc(), t.id.desc()),
    index('conversations_created_by_idx').on(t.createdBy),
    index('conversations_own_list_idx')
      .on(t.createdBy, t.lastMessageAt.desc(), t.id.desc())
      .where(sql`${t.channelId} is null`),
    uniqueIndex('conversations_channel_agent_idx').on(t.channelId, t.agentId).where(isNotNull(t.channelId)),
    check('conversations_subject_check', sql`(${t.createdBy} is not null) <> (${t.serviceId} is not null)`),
  ],
);

export const messages = pgTable(
  'messages',
  {
    id: idPk(),
    conversationId: fk('conversation_id', () => conversations.id),
    role: enumCol('role', chatMessageRoleSchema.options).notNull(),
    senderBusinessId: text('sender_business_id'),
    content: jsonb('content').$type<unknown>().notNull(),
    searchText: text('search_text'),
    uiFormat: enumCol('ui_format', uiFormatSchema.options).notNull().default('markdown'),
    uiProgram: text('ui_program'),
    uiState: jsonb('ui_state').$type<unknown>(),
    runId: fkNull('run_id', () => agentRuns.id),
    sdkMessageUuid: text('sdk_message_uuid'),
    channelMessageId: fkNull('channel_message_id', (): AnyPgColumn => channelMessages.id),
    ...createdAtCol(),
  },
  (t) => [
    index('messages_conversation_idx').on(t.conversationId, t.createdAt, t.id),
    index('messages_run_idx').on(t.runId),
    index('messages_sender_idx').on(t.senderBusinessId),
    index('messages_search_text_trgm_idx')
      .using('gin', t.searchText.op('gin_trgm_ops'))
      .where(sql`${t.role} in ('user', 'assistant') and ${t.searchText} is not null`),
    inCheck('messages_role_check', t.role, chatMessageRoleSchema.options),
    inCheck('messages_ui_format_check', t.uiFormat, uiFormatSchema.options),
  ],
);

export const channels = pgTable('channels', {
  id: idPk(),
  name: text('name').notNull(),
  description: text('description'),
  createdBy: text('created_by').notNull(),
  archivedAt: ts('archived_at'),
  ...timestamps(),
});

export const channelMembers = pgTable(
  'channel_members',
  {
    channelId: fk('channel_id', () => channels.id),
    businessId: text('business_id').notNull(),
    role: enumCol('role', channelRoleSchema.options).notNull().default('member'),
    lastReadSeq: bigint('last_read_seq', { mode: 'number' }).notNull().default(0),
    ...createdAtCol(),
  },
  (t) => [
    primaryKey({ name: 'channel_members_pk', columns: [t.channelId, t.businessId] }),
    index('channel_members_business_idx').on(t.businessId),
    inCheck('channel_members_role_check', t.role, channelRoleSchema.options),
    check('channel_members_last_read_seq_check', sql`${t.lastReadSeq} >= 0`),
  ],
);

export const channelAgentBindings = pgTable(
  'channel_agent_bindings',
  {
    channelId: fk('channel_id', () => channels.id),
    agentId: fk('agent_id', () => agents.id),
    conversationId: fkNull('conversation_id', () => conversations.id),
    status: enumCol('status', channelAgentStatusSchema.options).notNull().default('active'),
    contextSeq: bigint('context_seq', { mode: 'number' }).notNull().default(0),
    autoWakeOnAll: boolean('auto_wake_on_all').notNull().default(false),
    addedBy: text('added_by').notNull(),
    ...createdAtCol(),
  },
  (t) => [
    uniqueIndex('channel_agent_bindings_channel_agent_idx').on(t.channelId, t.agentId),
    index('channel_agent_bindings_agent_idx').on(t.agentId),
    index('channel_agent_bindings_conversation_idx').on(t.conversationId),
    inCheck('channel_agent_bindings_status_check', t.status, channelAgentStatusSchema.options),
  ],
);

export const channelMessages = pgTable(
  'channel_messages',
  {
    id: idPk(),
    channelId: fk('channel_id', () => channels.id),
    seq: bigserial('seq', { mode: 'number' }).notNull(),
    kind: enumCol('kind', channelMessageKindSchema.options).notNull(),
    authorBusinessId: text('author_business_id'),
    agentId: text('agent_id'),
    runId: text('run_id'),
    body: text('body').notNull(),
    clientMessageId: text('client_message_id'),
    sourceMessageId: text('source_message_id'),
    attachments: jsonb('attachments').$type<MessageAttachment[]>(),
    ...createdAtCol(),
  },
  (t) => [
    index('channel_messages_channel_seq_idx').on(t.channelId, t.seq),
    uniqueIndex('channel_messages_client_message_idx')
      .on(t.channelId, t.clientMessageId)
      .where(isNotNull(t.clientMessageId)),
    uniqueIndex('channel_messages_source_message_idx').on(t.sourceMessageId).where(isNotNull(t.sourceMessageId)),
    uniqueIndex('channel_messages_agent_run_uniq')
      .on(t.channelId, t.runId)
      .where(sql`${t.kind} = 'agent' and ${t.runId} is not null`),
    inCheck('channel_messages_kind_check', t.kind, channelMessageKindSchema.options),
  ],
);

export const channelWakes = pgTable(
  'channel_wakes',
  {
    id: idPk(),
    channelId: fk('channel_id', () => channels.id),
    channelMessageId: fk('channel_message_id', () => channelMessages.id),
    agentId: fk('agent_id', () => agents.id),
    status: text('status', { enum: ['pending', 'dispatching', 'enqueued', 'skipped', 'failed'] })
      .notNull()
      .default('pending'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: tsNow('next_attempt_at'),
    claimedAt: ts('claimed_at'),
    lastError: text('last_error'),
    ...timestamps(),
  },
  (t) => [
    index('channel_wakes_message_agent_idx').on(t.channelMessageId, t.agentId),
    index('channel_wakes_status_next_idx').on(t.status, t.nextAttemptAt),
    check(
      'channel_wakes_status_check',
      sql`${t.status} in ('pending', 'dispatching', 'enqueued', 'skipped', 'failed')`,
    ),
  ],
);

export const agentRuns = pgTable(
  'agent_runs',
  {
    id: idPk(),
    conversationId: fk('conversation_id', () => conversations.id),
    agentId: fk('agent_id', () => agents.id),
    channelId: fkNull('channel_id', () => channels.id, 'cascade'),
    channelTriggerMessageId: fkNull('channel_trigger_message_id', (): AnyPgColumn => channelMessages.id),
    evalRunId: text('eval_run_id'),
    scheduleId: text('schedule_id'),
    retryOfRunId: text('retry_of_run_id'),
    status: enumCol('status', runStatusSchema.options).notNull().default('queued'),
    trigger: enumCol('trigger', runTriggerSchema.options).notNull().default('chat'),
    subjectKind: enumCol('subject_kind', runSubjectKindSchema.options).notNull(),
    initiatedBy: text('initiated_by'),
    model: text('model'),
    providerId: fkNull('provider_id', () => modelProviders.id),
    servedProviderId: fkNull('served_provider_id', () => modelProviders.id),
    providerFailovers: integer('provider_failovers').notNull().default(0),
    departmentId: text('department_id'),
    serviceId: enumCol('service_id', serviceIdSchema.options),
    agentVersion: integer('agent_version'),
    definitionSnapshot: jsonb('definition_snapshot').$type<AgentDefinition>(),
    serverIds: jsonb('server_ids').$type<string[]>(),
    sessionId: text('session_id'),
    sandboxId: text('sandbox_id'),
    runtimeEnvironmentId: text('runtime_environment_id'),
    runtimeEnvironmentName: text('runtime_environment_name'),
    runtimeEnvironmentVersionId: text('runtime_environment_version_id'),
    runtimeEnvironmentImageId: text('runtime_environment_image_id'),
    ...createdAtCol(),
    startedAt: ts('started_at'),
    endedAt: ts('ended_at'),
    error: text('error'),
    metadata: jsonb('metadata')
      .$type<Record<string, string>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    pendingFinish: jsonb('pending_finish').$type<Extract<ChatEvent, { type: 'run_finished' }>>(),
    errorKind: enumCol('error_kind', runErrorKindSchema.options),
    costUsd: numeric('cost_usd', { precision: 10, scale: 4 }),
    turns: integer('turns'),
    latencyMs: integer('latency_ms'),
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    mcpTokenHash: text('mcp_token_hash'),
    mcpTokenExpiresAt: ts('mcp_token_expires_at'),
    modelTokenHash: text('model_token_hash'),
  },
  (t) => [
    index('agent_runs_conversation_idx').on(t.conversationId),
    inCheck('agent_runs_status_check', t.status, runStatusSchema.options),
    inCheck('agent_runs_trigger_check', t.trigger, runTriggerSchema.options),
    inCheck('agent_runs_subject_kind_check', t.subjectKind, runSubjectKindSchema.options),
    check('agent_runs_provider_failovers_check', sql`${t.providerFailovers} >= 0`),
    check(
      'agent_runs_subject_check',
      sql`(${t.subjectKind} = 'user' and ${t.initiatedBy} is not null and ${t.serviceId} is null) or (${t.subjectKind} = 'service' and ${t.initiatedBy} is null and ${t.serviceId} in (${sqlList(serviceIdSchema.options)}))`,
    ),
    index('agent_runs_unstarted_created_idx')
      .on(t.createdAt)
      .where(sql`${t.startedAt} is null`),
    index('agent_runs_initiated_started_idx')
      .on(t.initiatedBy, t.startedAt.desc().nullsLast(), t.id.desc().nullsFirst())
      .where(sql`${t.initiatedBy} is not null`),
    index('agent_runs_initiated_created_idx')
      .on(t.initiatedBy, t.createdAt.desc().nullsFirst(), t.id.desc().nullsFirst())
      .where(sql`${t.initiatedBy} is not null`),
    index('agent_runs_department_started_idx')
      .on(t.departmentId, t.startedAt)
      .where(sql`${t.departmentId} is not null`),
    index('agent_runs_schedule_created_idx')
      .on(t.scheduleId, t.createdAt.desc().nullsFirst(), t.id.desc().nullsFirst())
      .where(sql`${t.scheduleId} is not null`),
    index('agent_runs_provider_idx')
      .on(t.providerId)
      .where(sql`${t.providerId} is not null`),
    index('agent_runs_initiated_agent_created_idx')
      .on(t.initiatedBy, t.agentId, t.createdAt.desc())
      .where(sql`${t.initiatedBy} is not null`),
    index('agent_runs_trigger_idx').on(t.trigger),
    index('agent_runs_model_token_idx').on(t.modelTokenHash).where(isNotNull(t.modelTokenHash)),
    index('agent_runs_started_idx').on(t.startedAt.desc().nullsLast(), t.id.desc()),
    index('agent_runs_recent_idx').on(t.startedAt.desc().nullsFirst()),
    index('agent_runs_agent_started_idx').on(t.agentId, t.startedAt.desc().nullsLast(), t.id.desc()),
    index('agent_runs_running_idx').on(t.status).where(eq(t.status, 'running')),
    index('agent_runs_status_started_idx').on(t.status, t.startedAt.desc().nullsLast(), t.id.desc()),
    index('agent_runs_served_provider_cost_idx')
      .on(t.servedProviderId, t.startedAt, t.costUsd)
      .where(sql`${t.providerFailovers} = 0 and ${t.servedProviderId} is not null and ${t.costUsd} > 0`),
    index('agent_runs_provider_fallback_cost_idx')
      .on(t.startedAt)
      .where(sql`${t.costUsd} > 0 and (${t.providerFailovers} > 0 or ${t.servedProviderId} is null)`),
    uniqueIndex('agent_runs_channel_trigger_idx')
      .on(t.channelId, t.channelTriggerMessageId, t.agentId)
      .where(isNotNull(t.channelId)),
    uniqueIndex('agent_runs_retry_of_idx')
      .on(t.retryOfRunId)
      .where(sql`${t.retryOfRunId} is not null`),
  ],
);

export const outputShares = pgTable(
  'output_shares',
  {
    id: idPk(),
    conversationId: fk('conversation_id', () => conversations.id),
    runId: text('run_id').notNull(),
    path: text('path').notNull(),
    sha256: text('sha256').notNull(),
    tokenHash: text('token_hash').notNull(),
    tokenEncrypted: text('token_encrypted').notNull(),
    ...createdAtCol(),
    revokedAt: ts('revoked_at'),
  },
  (t) => [
    index('output_shares_conversation_idx').on(t.conversationId),
    uniqueIndex('output_shares_token_hash_idx').on(t.tokenHash),
  ],
);

export type EvalCaseSnapshot = {
  id: string;
  name: string;
  prompt: string;
  expectation: string;
  judgeMode: EvalJudgeMode;
  expectedTools?: string[] | null;
  forbiddenTools?: string[] | null;
};

export const evalCases = pgTable(
  'eval_cases',
  {
    id: idPk(),
    agentId: fk('agent_id', () => agents.id),
    name: text('name').notNull(),
    prompt: text('prompt').notNull(),
    expectation: text('expectation').notNull().default(''),
    judgeMode: enumCol('judge_mode', evalJudgeModeSchema.options).notNull().default('contains'),
    expectedTools: jsonb('expected_tools').$type<string[]>(),
    forbiddenTools: jsonb('forbidden_tools').$type<string[]>(),
    sourceRunId: text('source_run_id'),
    createdBy: text('created_by').notNull(),
    ...createdAtCol(),
  },
  (t) => [
    index('eval_cases_agent_idx').on(t.agentId),
    inCheck('eval_cases_judge_mode_check', t.judgeMode, evalJudgeModeSchema.options),
    index('eval_cases_source_run_idx')
      .on(t.sourceRunId)
      .where(sql`${t.sourceRunId} is not null`),
  ],
);

export const evalRuns = pgTable(
  'eval_runs',
  {
    id: idPk(),
    agentId: fk('agent_id', () => agents.id),
    status: enumCol('status', evalRunStatusSchema.options).notNull().default('running'),
    total: integer('total').notNull().default(0),
    passed: integer('passed').notNull().default(0),
    error: text('error'),
    caseSnapshot: jsonb('case_snapshot').$type<EvalCaseSnapshot[]>(),
    agentVersion: integer('agent_version'),
    definitionSnapshot: jsonb('definition_snapshot').$type<AgentDefinition>(),
    resourceVersions: jsonb('resource_versions').$type<AgentResourceVersions>(),
    createdBy: text('created_by').notNull(),
    ...createdAtCol(),
    claimedAt: ts('claimed_at'),
    finishedAt: ts('finished_at'),
  },
  (t) => [
    index('eval_runs_agent_created_idx').on(t.agentId, t.createdAt, t.id),
    index('eval_runs_created_idx').on(t.createdAt, t.id),
    inCheck('eval_runs_status_check', t.status, evalRunStatusSchema.options),
    check('eval_runs_counts_check', sql`${t.total} >= 0 and ${t.passed} >= 0 and ${t.passed} <= ${t.total}`),
    uniqueIndex('eval_runs_agent_running_idx').on(t.agentId).where(eq(t.status, 'running')),
  ],
);

export const evalResults = pgTable(
  'eval_results',
  {
    id: idPk(),
    evalRunId: fk('eval_run_id', () => evalRuns.id),
    caseId: fkNull('case_id', () => evalCases.id),
    caseSnapshot: jsonb('case_snapshot').$type<EvalCaseSnapshot>(),
    runId: fkNull('run_id', () => agentRuns.id),
    passed: boolean('passed').notNull(),
    output: text('output').notNull().default(''),
    judgeReason: text('judge_reason'),
    ...createdAtCol(),
  },
  (t) => [
    index('eval_results_run_idx').on(t.evalRunId),
    uniqueIndex('eval_results_run_case_idx').on(t.evalRunId, t.caseId),
  ],
);

export const runQuestions = pgTable(
  'run_questions',
  {
    id: idPk(),
    runId: fk('run_id', () => agentRuns.id),
    requestId: text('request_id').notNull(),
    toolUseId: text('tool_use_id').notNull(),
    questions: jsonb('questions').$type<NativeQuestions>().notNull(),
    status: enumCol('status', runQuestionStatusSchema.options).notNull().default('pending'),
    answers: jsonb('answers').$type<Record<string, string>>(),
    ...createdAtCol(),
    resolvedAt: ts('resolved_at'),
    expiresAt: ts('expires_at').notNull(),
    closeReason: text('close_reason'),
  },
  (t) => [
    uniqueIndex('run_questions_run_request_idx').on(t.runId, t.requestId),
    inCheck('run_questions_status_check', t.status, runQuestionStatusSchema.options),
  ],
);

export const runInstructions = pgTable(
  'run_instructions',
  {
    id: idPk(),
    runId: fk('run_id', () => agentRuns.id),
    channelMessageId: fkNull('channel_message_id', () => channelMessages.id, 'cascade'),
    body: text('body').notNull(),
    createdBy: text('created_by').notNull(),
    ...createdAtCol(),
    deliveredAt: ts('delivered_at'),
  },
  (t) => [
    uniqueIndex('run_instructions_run_message_idx')
      .on(t.runId, t.channelMessageId)
      .where(sql`${t.channelMessageId} is not null`),
    index('run_instructions_run_delivered_idx').on(t.runId, t.deliveredAt),
  ],
);

export const approvalRequests = pgTable(
  'approval_requests',
  {
    id: idPk(),
    runId: fkNull('run_id', () => agentRuns.id, 'cascade'),
    conversationId: fkNull('conversation_id', () => conversations.id, 'cascade'),
    channelId: fkNull('channel_id', () => channels.id, 'cascade'),
    messageId: text('message_id'),
    source: text('source', { enum: ['openui'] }),
    serverId: fk('server_id', () => servers.id),
    toolName: text('tool_name').notNull(),
    decisionHash: text('decision_hash'),
    supersededAt: ts('superseded_at'),
    argumentsSummary: jsonb('arguments_summary').$type<Record<string, unknown>>(),
    ...createdAtCol(),
    approvedAt: ts('approved_at'),
    approvedByBusinessId: text('approved_by_business_id'),
    deniedAt: ts('denied_at'),
    deniedByBusinessId: text('denied_by_business_id'),
    expiresAt: ts('expires_at'),
    expiredAt: ts('expired_at'),
    authorizationExpiresAt: ts('authorization_expires_at'),
  },
  (t) => [
    check('approval_requests_decision_check', sql`not (${t.approvedAt} is not null and ${t.deniedAt} is not null)`),
    uniqueIndex('approval_requests_run_server_tool_decision_idx')
      .on(t.runId, t.serverId, t.toolName, t.decisionHash)
      .where(sql`${t.supersededAt} is null`),
    uniqueIndex('approval_requests_openui_idx')
      .on(t.conversationId, t.serverId, t.toolName, t.decisionHash)
      .where(sql`${t.runId} is null`),
  ],
);

export const agentSchedules = pgTable(
  'agent_schedules',
  {
    id: idPk(),
    agentId: fk('agent_id', () => agents.id),
    name: text('name').notNull(),
    createdBy: text('created_by').notNull(),
    executeAsBusinessId: text('execute_as_business_id').notNull(),
    cron: text('cron').notNull(),
    timezone: text('timezone').notNull().default(DEFAULT_TIMEZONE),
    missedPolicy: enumCol('missed_policy', scheduleMissedPolicySchema.options).notNull().default('skip'),
    prompt: text('prompt').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    lastRunAt: ts('last_run_at'),
    nextDueAt: ts('next_due_at'),
    ...timestamps(),
  },
  (t) => [
    index('agent_schedules_due_idx').on(t.nextDueAt).where(eq(t.enabled, true)),
    index('agent_schedules_agent_idx').on(t.agentId),
  ],
);

export const runFeedback = pgTable(
  'run_feedback',
  {
    id: idPk(),
    conversationId: fk('conversation_id', () => conversations.id),
    runId: fk('run_id', () => agentRuns.id),
    messageId: fkNull('message_id', () => messages.id),
    outputPath: text('output_path'),
    outputSha256: text('output_sha256'),
    decision: enumCol('decision', runFeedbackDecisionSchema.options).notNull(),
    rating: smallint('rating'),
    comment: text('comment').notNull().default(''),
    reason: text('reason').notNull().default(''),
    evalCaseId: fkNull('eval_case_id', () => evalCases.id),
    createdBy: text('created_by').notNull(),
    ...createdAtCol(),
  },
  (t) => [
    index('run_feedback_run_created_idx').on(t.runId, t.createdAt, t.id),
    index('run_feedback_eval_case_idx')
      .on(t.evalCaseId)
      .where(sql`${t.evalCaseId} is not null`),
    inCheck('run_feedback_decision_check', t.decision, runFeedbackDecisionSchema.options),
    check('run_feedback_rating_check', sql`${t.rating} is null or (${t.rating} >= 1 and ${t.rating} <= 5)`),
    check('run_feedback_output_version_check', sql`(${t.outputPath} is null) = (${t.outputSha256} is null)`),
  ],
);
