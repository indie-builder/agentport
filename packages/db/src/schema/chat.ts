import * as S from '@agentport/shared';
import { eq, isNotNull, sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  bigserial,
  boolean,
  check,
  index,
  integer,
  pgTable,
  primaryKey,
  smallint,
  text,
} from 'drizzle-orm/pg-core';

import { agents } from './agents.js';
import * as H from './helpers.js';
import { modelProviders, servers } from './platform.js';

const { bigIntDef, boolDef, createdAtCol, enumCol, enumDef, enumReq, fk, fkNull, idPk, idx, inCheck, intDef } = H;
const {
  intDefs,
  jsonArr,
  jsonCol,
  jsonObj,
  jsonReq,
  nInts,
  nn,
  nTxts,
  num,
  sqlList,
  timestamps,
  ts,
  tsCols,
  tsNow,
  txt,
  txtDef,
} = H;
const { txtDefs, txts, uidx } = H;

const WAKE_STATUSES = ['pending', 'dispatching', 'enqueued', 'skipped', 'failed'] as const;

export const conversations = pgTable(
  'conversations',
  {
    id: idPk(),
    agentId: fk('agent_id', () => agents.id),
    title: txtDef('title'),
    ...nTxts('createdBy branchOfMessageId sdkSessionId forkFromSdkMessageUuid providerDestination'),
    serviceId: enumCol('service_id', S.serviceIdSchema),
    channelId: fkNull('channel_id', () => channels.id, 'cascade'),
    parentId: fkNull('parent_id', (): AnyPgColumn => conversations.id),
    ...createdAtCol(),
    lastMessageAt: tsNow('last_message_at'),
    pinnedAt: ts('pinned_at'),
    dataDomainRestricted: boolDef('data_domain_restricted'),
  },
  (t) => [
    idx('conversations_agent_idx', t.agentId),
    idx('conversations_parent_idx', t.parentId),
    idx('conversations_last_message_idx', [t.lastMessageAt.desc(), t.id.desc()]),
    idx('conversations_created_by_idx', t.createdBy),
    idx('conversations_own_list_idx', [t.createdBy, t.lastMessageAt.desc(), t.id.desc()], sql`${t.channelId} is null`),
    idx(
      'conversations_own_pinned_list_idx',
      [t.createdBy, t.pinnedAt.desc().nullsLast(), t.lastMessageAt.desc(), t.id.desc()],
      sql`${t.channelId} is null`,
    ),
    uidx('conversations_channel_agent_idx', [t.channelId, t.agentId], isNotNull(t.channelId)),
    check('conversations_subject_check', sql`(${t.createdBy} is not null) <> (${t.serviceId} is not null)`),
  ],
);

export const messages = pgTable(
  'messages',
  {
    id: idPk(),
    conversationId: fk('conversation_id', () => conversations.id),
    role: enumReq('role', S.chatMessageRoleSchema),
    ...nTxts('senderBusinessId searchText uiProgram sdkMessageUuid'),
    content: jsonReq<unknown>('content'),
    uiFormat: enumDef('ui_format', S.uiFormatSchema, 'markdown'),
    uiState: jsonCol<unknown>('ui_state'),
    runId: fkNull('run_id', () => agentRuns.id),
    channelMessageId: fkNull('channel_message_id', (): AnyPgColumn => channelMessages.id),
    ...createdAtCol(),
  },
  (t) => [
    idx('messages_conversation_idx', [t.conversationId, t.createdAt, t.id]),
    idx('messages_run_idx', t.runId),
    idx('messages_sender_idx', t.senderBusinessId),
    index('messages_search_text_trgm_idx')
      .using('gin', t.searchText.op('gin_trgm_ops'))
      .where(sql`${t.role} in ('user', 'assistant') and ${t.searchText} is not null`),
    inCheck('messages_role_check', t.role, S.chatMessageRoleSchema),
    inCheck('messages_ui_format_check', t.uiFormat, S.uiFormatSchema),
  ],
);

export const channels = pgTable(
  'channels',
  {
    id: idPk(),
    ...txts('name createdBy'),
    description: text('description'),
    archivedAt: ts('archived_at'),
    ...timestamps(),
  },
  (t) => [idx('channels_updated_idx', [t.updatedAt.desc().nullsFirst(), t.id.desc().nullsFirst()])],
);

export const channelMembers = pgTable(
  'channel_members',
  {
    channelId: fk('channel_id', () => channels.id),
    businessId: txt('business_id'),
    role: enumDef('role', S.channelRoleSchema, 'member'),
    lastReadSeq: bigIntDef('last_read_seq'),
    ...createdAtCol(),
  },
  (t) => [
    primaryKey({ name: 'channel_members_pk', columns: [t.channelId, t.businessId] }),
    idx('channel_members_business_idx', t.businessId),
    inCheck('channel_members_role_check', t.role, S.channelRoleSchema),
    check('channel_members_last_read_seq_check', sql`${t.lastReadSeq} >= 0`),
  ],
);

export const channelAgentBindings = pgTable(
  'channel_agent_bindings',
  {
    channelId: fk('channel_id', () => channels.id),
    agentId: fk('agent_id', () => agents.id),
    conversationId: fkNull('conversation_id', () => conversations.id),
    status: enumDef('status', S.channelAgentStatusSchema, 'active'),
    contextSeq: bigIntDef('context_seq'),
    autoWakeOnAll: boolDef('auto_wake_on_all'),
    addedBy: txt('added_by'),
    ...createdAtCol(),
  },
  (t) => [
    uidx('channel_agent_bindings_channel_agent_idx', [t.channelId, t.agentId]),
    idx('channel_agent_bindings_agent_idx', t.agentId),
    idx('channel_agent_bindings_conversation_idx', t.conversationId),
    inCheck('channel_agent_bindings_status_check', t.status, S.channelAgentStatusSchema),
  ],
);

export const channelMessages = pgTable(
  'channel_messages',
  {
    id: idPk(),
    channelId: fk('channel_id', () => channels.id),
    seq: bigserial('seq', { mode: 'number' }).notNull(),
    kind: enumReq('kind', S.channelMessageKindSchema),
    ...nTxts('authorBusinessId agentId runId clientMessageId sourceMessageId'),
    body: txt('body'),
    attachments: jsonCol<S.MessageAttachment[]>('attachments'),
    ...createdAtCol(),
  },
  (t) => [
    idx('channel_messages_channel_seq_idx', [t.channelId, t.seq]),
    uidx('channel_messages_client_message_idx', [t.channelId, t.clientMessageId], isNotNull(t.clientMessageId)),
    uidx('channel_messages_source_message_idx', t.sourceMessageId, isNotNull(t.sourceMessageId)),
    uidx(
      'channel_messages_agent_run_uniq',
      [t.channelId, t.runId],
      sql`${t.kind} = 'agent' and ${t.runId} is not null`,
    ),
    inCheck('channel_messages_kind_check', t.kind, S.channelMessageKindSchema),
  ],
);

export const channelWakes = pgTable(
  'channel_wakes',
  {
    id: idPk(),
    channelId: fk('channel_id', () => channels.id),
    channelMessageId: fk('channel_message_id', () => channelMessages.id),
    agentId: fk('agent_id', () => agents.id),
    status: enumDef('status', WAKE_STATUSES, 'pending'),
    attempts: intDef('attempts'),
    nextAttemptAt: tsNow('next_attempt_at'),
    claimedAt: ts('claimed_at'),
    lastError: text('last_error'),
    ...timestamps(),
  },
  (t) => [
    idx('channel_wakes_message_agent_idx', [t.channelMessageId, t.agentId]),
    idx('channel_wakes_status_next_idx', [t.status, t.nextAttemptAt]),
    inCheck('channel_wakes_status_check', t.status, WAKE_STATUSES),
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
    ...nTxts(
      'evalRunId scheduleId retryOfRunId initiatedBy model departmentId sessionId sandboxId runtimeEnvironmentId runtimeEnvironmentName runtimeEnvironmentVersionId runtimeEnvironmentImageId error mcpTokenHash modelTokenHash',
    ),
    status: enumDef('status', S.runStatusSchema, 'queued'),
    trigger: enumDef('trigger', S.runTriggerSchema, 'chat'),
    subjectKind: enumReq('subject_kind', S.runSubjectKindSchema),
    providerId: fkNull('provider_id', () => modelProviders.id),
    servedProviderId: fkNull('served_provider_id', () => modelProviders.id),
    providerFailovers: intDef('provider_failovers'),
    serviceId: enumCol('service_id', S.serviceIdSchema),
    ...nInts('agentVersion turns latencyMs inputTokens outputTokens'),
    definitionSnapshot: jsonCol<S.AgentDefinition>('definition_snapshot'),
    serverIds: jsonArr('server_ids'),
    ...createdAtCol(),
    ...tsCols('startedAt endedAt mcpTokenExpiresAt'),
    metadata: jsonObj<Record<string, string>>('metadata'),
    pendingFinish: jsonCol<Extract<S.ChatEvent, { type: 'run_finished' }>>('pending_finish'),
    errorKind: enumCol('error_kind', S.runErrorKindSchema),
    costUsd: num('cost_usd', 10, 4),
  },
  (t) => [
    idx('agent_runs_conversation_idx', t.conversationId),
    inCheck('agent_runs_status_check', t.status, S.runStatusSchema),
    inCheck('agent_runs_trigger_check', t.trigger, S.runTriggerSchema),
    inCheck('agent_runs_subject_kind_check', t.subjectKind, S.runSubjectKindSchema),
    check('agent_runs_provider_failovers_check', sql`${t.providerFailovers} >= 0`),
    check(
      'agent_runs_subject_check',
      sql`(${t.subjectKind} = 'user' and ${t.initiatedBy} is not null and ${t.serviceId} is null) or (${t.subjectKind} = 'service' and ${t.initiatedBy} is null and ${t.serviceId} in (${sqlList(S.serviceIdSchema.options)}))`,
    ),
    idx('agent_runs_unstarted_created_idx', t.createdAt, sql`${t.startedAt} is null`),
    idx(
      'agent_runs_initiated_started_idx',
      [t.initiatedBy, t.startedAt.desc().nullsLast(), t.id.desc().nullsFirst()],
      nn(t.initiatedBy),
    ),
    idx(
      'agent_runs_initiated_created_idx',
      [t.initiatedBy, t.createdAt.desc().nullsFirst(), t.id.desc().nullsFirst()],
      nn(t.initiatedBy),
    ),
    idx('agent_runs_department_started_idx', [t.departmentId, t.startedAt], nn(t.departmentId)),
    idx(
      'agent_runs_schedule_created_idx',
      [t.scheduleId, t.createdAt.desc().nullsFirst(), t.id.desc().nullsFirst()],
      nn(t.scheduleId),
    ),
    idx('agent_runs_provider_idx', t.providerId, nn(t.providerId)),
    idx(
      'agent_runs_initiated_agent_created_idx',
      [t.initiatedBy, t.agentId, t.createdAt.desc().nullsFirst()],
      nn(t.initiatedBy),
    ),
    idx('agent_runs_model_token_idx', t.modelTokenHash, isNotNull(t.modelTokenHash)),
    idx('agent_runs_started_idx', [t.startedAt.desc().nullsLast(), t.id.desc().nullsFirst()]),
    idx('agent_runs_failed_ended_idx', t.endedAt.desc().nullsFirst(), sql`${t.status} in ('failed', 'timeout')`),
    idx('agent_runs_agent_created_idx', [t.agentId, t.createdAt.desc().nullsFirst()]),
    idx('agent_runs_conversation_active_idx', t.conversationId, sql`${t.status} in ('queued', 'running')`),
    idx(
      'agent_runs_channel_active_idx',
      [t.channelId, t.createdAt, t.id],
      sql`${t.channelId} is not null and ${t.status} in ('queued', 'running')`,
    ),
    idx('agent_runs_agent_started_idx', [t.agentId, t.startedAt.desc().nullsLast(), t.id.desc().nullsFirst()]),
    idx('agent_runs_running_idx', t.status, eq(t.status, 'running')),
    idx('agent_runs_status_started_idx', [t.status, t.startedAt.desc().nullsLast(), t.id.desc().nullsFirst()]),
    idx(
      'agent_runs_served_provider_cost_idx',
      [t.servedProviderId, t.startedAt, t.costUsd],
      sql`${t.providerFailovers} = 0 and ${t.servedProviderId} is not null and ${t.costUsd} > 0`,
    ),
    idx('agent_runs_provider_fallback_cost_idx', t.startedAt, sql`${t.costUsd} > 0 and ${t.providerFailovers} > 0`),
    uidx('agent_runs_channel_trigger_idx', [t.channelId, t.channelTriggerMessageId, t.agentId], isNotNull(t.channelId)),
    uidx('agent_runs_retry_of_idx', t.retryOfRunId, nn(t.retryOfRunId)),
  ],
);

export const outputShares = pgTable(
  'output_shares',
  {
    id: idPk(),
    conversationId: fk('conversation_id', () => conversations.id),
    ...txts('runId path sha256 tokenHash tokenEncrypted'),
    ...createdAtCol(),
    revokedAt: ts('revoked_at'),
  },
  (t) => [idx('output_shares_conversation_idx', t.conversationId), uidx('output_shares_token_hash_idx', t.tokenHash)],
);

export type EvalCaseSnapshot = {
  id: string;
  name: string;
  prompt: string;
  expectation: string;
  judgeMode: S.EvalJudgeMode;
  expectedTools?: string[] | null;
  forbiddenTools?: string[] | null;
};

export const evalCases = pgTable(
  'eval_cases',
  {
    id: idPk(),
    agentId: fk('agent_id', () => agents.id),
    ...txts('name prompt createdBy'),
    expectation: txtDef('expectation'),
    judgeMode: enumDef('judge_mode', S.evalJudgeModeSchema, 'contains'),
    expectedTools: jsonCol<string[]>('expected_tools'),
    forbiddenTools: jsonCol<string[]>('forbidden_tools'),
    sourceRunId: text('source_run_id'),
    ...createdAtCol(),
  },
  (t) => [
    idx('eval_cases_agent_idx', t.agentId),
    inCheck('eval_cases_judge_mode_check', t.judgeMode, S.evalJudgeModeSchema),
    idx('eval_cases_source_run_idx', t.sourceRunId, nn(t.sourceRunId)),
  ],
);

export const evalRuns = pgTable(
  'eval_runs',
  {
    id: idPk(),
    agentId: fk('agent_id', () => agents.id),
    status: enumDef('status', S.evalRunStatusSchema, 'running'),
    ...intDefs('total passed'),
    error: text('error'),
    caseSnapshot: jsonReq<EvalCaseSnapshot[]>('case_snapshot'),
    agentVersion: integer('agent_version'),
    definitionSnapshot: jsonCol<S.AgentDefinition>('definition_snapshot'),
    resourceVersions: jsonCol<S.AgentResourceVersions>('resource_versions'),
    createdBy: txt('created_by'),
    ...createdAtCol(),
    ...tsCols('claimedAt finishedAt'),
  },
  (t) => [
    idx('eval_runs_agent_created_idx', [t.agentId, t.createdAt, t.id]),
    idx('eval_runs_created_idx', [t.createdAt, t.id]),
    inCheck('eval_runs_status_check', t.status, S.evalRunStatusSchema),
    check('eval_runs_counts_check', sql`${t.total} >= 0 and ${t.passed} >= 0 and ${t.passed} <= ${t.total}`),
    uidx('eval_runs_agent_running_idx', t.agentId, eq(t.status, 'running')),
  ],
);

export const evalResults = pgTable(
  'eval_results',
  {
    id: idPk(),
    evalRunId: fk('eval_run_id', () => evalRuns.id),
    caseId: fkNull('case_id', () => evalCases.id),
    caseSnapshot: jsonReq<EvalCaseSnapshot>('case_snapshot'),
    runId: fkNull('run_id', () => agentRuns.id),
    passed: boolean('passed').notNull(),
    output: txtDef('output'),
    judgeReason: text('judge_reason'),
    ...createdAtCol(),
  },
  (t) => [idx('eval_results_run_idx', t.evalRunId), uidx('eval_results_run_case_idx', [t.evalRunId, t.caseId])],
);

export const runQuestions = pgTable(
  'run_questions',
  {
    id: idPk(),
    runId: fk('run_id', () => agentRuns.id),
    ...txts('requestId toolUseId'),
    questions: jsonReq<S.NativeQuestions>('questions'),
    status: enumDef('status', S.runQuestionStatusSchema, 'pending'),
    answers: jsonCol<Record<string, string>>('answers'),
    ...createdAtCol(),
    resolvedAt: ts('resolved_at'),
    expiresAt: ts('expires_at').notNull(),
    closeReason: text('close_reason'),
  },
  (t) => [
    uidx('run_questions_run_request_idx', [t.runId, t.requestId]),
    inCheck('run_questions_status_check', t.status, S.runQuestionStatusSchema),
  ],
);

export const runInstructions = pgTable(
  'run_instructions',
  {
    id: idPk(),
    runId: fk('run_id', () => agentRuns.id),
    channelMessageId: fkNull('channel_message_id', () => channelMessages.id, 'cascade'),
    ...txts('body createdBy'),
    ...createdAtCol(),
    deliveredAt: ts('delivered_at'),
  },
  (t) => [
    uidx('run_instructions_run_message_idx', [t.runId, t.channelMessageId], nn(t.channelMessageId)),
    idx('run_instructions_run_delivered_idx', [t.runId, t.deliveredAt]),
  ],
);

export const approvalRequests = pgTable(
  'approval_requests',
  {
    id: idPk(),
    runId: fkNull('run_id', () => agentRuns.id, 'cascade'),
    conversationId: fkNull('conversation_id', () => conversations.id, 'cascade'),
    channelId: fkNull('channel_id', () => channels.id, 'cascade'),
    ...nTxts('messageId approvedByBusinessId deniedByBusinessId'),
    decisionHash: txt('decision_hash'),
    source: enumCol('source', ['openui'] as const),
    serverId: fk('server_id', () => servers.id),
    toolName: txt('tool_name'),
    argumentsSummary: jsonCol<Record<string, unknown>>('arguments_summary'),
    ...createdAtCol(),
    ...tsCols('supersededAt approvedAt deniedAt expiresAt expiredAt authorizationExpiresAt'),
  },
  (t) => [
    check('approval_requests_decision_check', sql`not (${t.approvedAt} is not null and ${t.deniedAt} is not null)`),
    uidx(
      'approval_requests_run_server_tool_decision_idx',
      [t.runId, t.serverId, t.toolName, t.decisionHash],
      sql`${t.supersededAt} is null`,
    ),
    uidx(
      'approval_requests_openui_idx',
      [t.conversationId, t.serverId, t.toolName, t.decisionHash],
      sql`${t.runId} is null`,
    ),
    idx(
      'approval_requests_pending_expires_idx',
      t.expiresAt,
      sql`${t.approvedAt} is null and ${t.deniedAt} is null and ${t.expiredAt} is null and ${t.expiresAt} is not null`,
    ),
    idx(
      'approval_requests_pending_created_idx',
      [t.createdAt, t.id],
      sql`${t.runId} is not null and ${t.supersededAt} is null and ${t.approvedAt} is null and ${t.deniedAt} is null`,
    ),
    idx(
      'approval_requests_channel_pending_idx',
      [t.channelId, t.createdAt, t.id],
      sql`${t.channelId} is not null and ${t.supersededAt} is null and ${t.approvedAt} is null and ${t.deniedAt} is null`,
    ),
  ],
);

export const agentSchedules = pgTable(
  'agent_schedules',
  {
    id: idPk(),
    agentId: fk('agent_id', () => agents.id),
    ...txts('name createdBy executeAsBusinessId cron prompt'),
    timezone: txtDef('timezone', S.DEFAULT_TIMEZONE),
    missedPolicy: enumDef('missed_policy', S.scheduleMissedPolicySchema, 'skip'),
    enabled: boolDef('enabled', true),
    ...tsCols('lastRunAt nextDueAt'),
    ...timestamps(),
  },
  (t) => [
    idx('agent_schedules_due_idx', t.nextDueAt, eq(t.enabled, true)),
    idx('agent_schedules_agent_idx', t.agentId),
  ],
);

export const runFeedback = pgTable(
  'run_feedback',
  {
    id: idPk(),
    conversationId: fk('conversation_id', () => conversations.id),
    runId: fk('run_id', () => agentRuns.id),
    messageId: fkNull('message_id', () => messages.id),
    ...nTxts('outputPath outputSha256'),
    decision: enumReq('decision', S.runFeedbackDecisionSchema),
    rating: smallint('rating'),
    ...txtDefs('comment reason'),
    evalCaseId: fkNull('eval_case_id', () => evalCases.id),
    createdBy: txt('created_by'),
    ...createdAtCol(),
  },
  (t) => [
    idx('run_feedback_run_created_idx', [t.runId, t.createdAt, t.id]),
    idx('run_feedback_eval_case_idx', t.evalCaseId, nn(t.evalCaseId)),
    inCheck('run_feedback_decision_check', t.decision, S.runFeedbackDecisionSchema),
    check('run_feedback_rating_check', sql`${t.rating} is null or (${t.rating} >= 1 and ${t.rating} <= 5)`),
    check('run_feedback_output_version_check', sql`(${t.outputPath} is null) = (${t.outputSha256} is null)`),
  ],
);
