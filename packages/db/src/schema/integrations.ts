import * as S from '@agentport/shared';
import { sql } from 'drizzle-orm';
import { check, integer, pgTable, text } from 'drizzle-orm/pg-core';

import { agents } from './agents.js';
import { conversations } from './chat.js';
import * as H from './helpers.js';
import { apiTools, servers } from './platform.js';

const { boolDef, createdAtCol, enumCol, enumDef, enumReq, fk, fkNull, idPk, idx, inCheck, intDef, jsonObj } = H;
const { nInts, nn, nTxts, ownerColsReq, sqlList, timestamps, ts, tsCols, tsNow, txt, txtDef, txts, uidx } = H;

const DELIVERY_STATUSES = ['pending', 'delivering', 'succeeded', 'failed'] as const;

export const apiTokens = pgTable(
  'api_tokens',
  {
    id: idPk(),
    ...txts('name tokenHash tokenPrefix'),
    ...ownerColsReq(),
    scopes: enumCol('scopes', S.integrationScopeSchema).array().notNull(),
    allowedAgentIds: text('allowed_agent_ids').array(),
    allowedKnowledgeBaseIds: text('allowed_knowledge_base_ids').array(),
    maxConcurrentRuns: integer('max_concurrent_runs'),
    previousTokenHash: text('previous_token_hash'),
    ...tsCols('previousTokenExpiresAt expiresAt revokedAt lastUsedAt'),
    ...timestamps(),
  },
  (t) => [
    uidx('api_tokens_token_hash_idx', t.tokenHash),
    uidx('api_tokens_prev_token_hash_idx', t.previousTokenHash, nn(t.previousTokenHash)),
    idx('api_tokens_owner_idx', t.ownerBusinessId),
    check('api_tokens_max_concurrent_runs_check', sql`${t.maxConcurrentRuns} is null or ${t.maxConcurrentRuns} >= 1`),
    check(
      'api_tokens_scopes_check',
      sql`cardinality(${t.scopes}) > 0 and ${t.scopes} <@ array[${sqlList(S.integrationScopeSchema.options)}]::text[]`,
    ),
  ],
);

export const webhookEndpoints = pgTable(
  'webhook_endpoints',
  {
    id: idPk(),
    ...txts('name secretEncrypted'),
    ...ownerColsReq(),
    direction: enumReq('direction', S.webhookDirectionSchema),
    agentId: fkNull('agent_id', () => agents.id, 'cascade'),
    ...nTxts('url previousSecretEncrypted disabledReason'),
    previousSecretExpiresAt: ts('previous_secret_expires_at'),
    events: enumCol('events', S.webhookEventTypeSchema).array().notNull().default([]),
    enabled: boolDef('enabled', true),
    consecutiveFailures: intDef('consecutive_failures'),
    ...timestamps(),
  },
  (t) => [
    idx('webhook_endpoints_owner_idx', t.ownerBusinessId),
    idx('webhook_endpoints_direction_idx', t.direction),
    check(
      'webhook_endpoints_events_check',
      sql`${t.events} <@ array[${sqlList(S.webhookEventTypeSchema.options)}]::text[]`,
    ),
    check(
      'webhook_endpoints_direction_check',
      sql`(${t.direction} = 'inbound' and ${t.agentId} is not null and ${t.url} is null) or (${t.direction} = 'outbound' and ${t.agentId} is null and ${t.url} is not null and cardinality(${t.events}) > 0)`,
    ),
  ],
);

export const webhookDeliveries = pgTable(
  'webhook_deliveries',
  {
    id: idPk(),
    endpointId: fk('endpoint_id', () => webhookEndpoints.id),
    eventId: txtDef('event_id'),
    eventType: enumReq('event_type', S.webhookEventTypeSchema),
    ...txts('sourceId payload'),
    status: enumDef('status', DELIVERY_STATUSES, 'pending'),
    attempts: intDef('attempts'),
    nextAttemptAt: tsNow('next_attempt_at'),
    ...nTxts('lastError responseBody'),
    ...nInts('httpStatus latencyMs'),
    ...timestamps(),
    deliveredAt: ts('delivered_at'),
  },
  (t) => [
    uidx('webhook_deliveries_event_idx', [t.endpointId, t.eventType, t.sourceId]),
    idx('webhook_deliveries_status_next_idx', [t.status, t.nextAttemptAt]),
    inCheck('webhook_deliveries_event_type_check', t.eventType, S.webhookEventTypeSchema),
    inCheck('webhook_deliveries_status_check', t.status, DELIVERY_STATUSES),
  ],
);

export const externalRequestKeys = pgTable(
  'external_request_keys',
  {
    id: idPk(),
    sourceKind: enumReq('source_kind', S.integrationSourceKindSchema),
    ...txts('sourceId idempotencyKey requestHash'),
    runId: text('run_id'),
    expiresAt: ts('expires_at'),
    ...createdAtCol(),
  },
  (t) => [
    uidx('external_request_keys_key_idx', [t.sourceKind, t.sourceId, t.idempotencyKey]),
    idx('external_request_keys_expires_idx', t.expiresAt, nn(t.expiresAt)),
    inCheck('external_request_keys_source_kind_check', t.sourceKind, S.integrationSourceKindSchema),
  ],
);

export const toolApprovalPolicies = pgTable(
  'tool_approval_policies',
  {
    id: idPk(),
    agentId: fkNull('agent_id', () => agents.id, 'cascade'),
    serverId: fkNull('server_id', () => servers.id, 'cascade'),
    toolId: fkNull('tool_id', () => apiTools.id, 'cascade'),
    ...nTxts('role pathTemplate'),
    httpMethod: enumCol('http_method', S.toolApprovalMethodSchema),
    approvalMode: enumReq('approval_mode', S.apiToolApprovalModeSchema),
    enabled: boolDef('enabled', true),
    version: intDef('version', 1),
    ...txts('createdBy updatedBy'),
    ...timestamps(),
  },
  (t) => [
    idx('tool_approval_policies_lookup_idx', [t.enabled, t.serverId, t.agentId]),
    inCheck('tool_approval_policies_approval_mode_check', t.approvalMode, S.apiToolApprovalModeSchema),
    check(
      'tool_approval_policies_role_check',
      sql`${t.role} is null or ${t.role} ~ '^(platform:[A-Za-z0-9_]+|agent:(owner|maintainer|user)|channel:(owner|admin|member|viewer)|service:(system|mcp))$'`,
    ),
  ],
);

export const embedChannels = pgTable(
  'embed_channels',
  {
    id: idPk(),
    agentId: fk('agent_id', () => agents.id, 'cascade'),
    ...txts('name publicToken createdBy'),
    enabled: boolDef('enabled', true),
    allowedOrigins: text('allowed_origins').array().notNull().default([]),
    welcomeMessage: text('welcome_message'),
    theme: enumDef('theme', S.embedChannelThemeSchema, 'system'),
    rateLimitPerMinute: intDef('rate_limit_per_minute', 20),
    rateLimitPerDay: intDef('rate_limit_per_day', 500),
    ...timestamps(),
  },
  (t) => [
    uidx('embed_channels_public_token_idx', t.publicToken),
    idx('embed_channels_agent_idx', t.agentId),
    idx('embed_channels_created_by_idx', t.createdBy),
    inCheck('embed_channels_theme_check', t.theme, S.embedChannelThemeSchema),
    check('embed_channels_rate_limit_min_check', sql`${t.rateLimitPerMinute} >= 1`),
    check('embed_channels_rate_limit_day_check', sql`${t.rateLimitPerDay} >= 1`),
  ],
);

export const imChannels = pgTable(
  'im_channels',
  {
    id: idPk(),
    agentId: fk('agent_id', () => agents.id, 'cascade'),
    platform: enumReq('platform', S.imPlatformSchema),
    name: txt('name'),
    enabled: boolDef('enabled', true),
    sessionMode: enumDef('session_mode', S.imSessionModeSchema, 'user'),
    config: jsonObj<S.ImChannelConfig>('config'),
    ...nTxts('encryptedSecrets welcomeMessage'),
    createdBy: txt('created_by'),
    ...timestamps(),
  },
  (t) => [
    idx('im_channels_agent_idx', t.agentId),
    idx('im_channels_platform_idx', t.platform),
    idx('im_channels_created_by_idx', t.createdBy),
    inCheck('im_channels_platform_check', t.platform, S.imPlatformSchema),
    inCheck('im_channels_session_mode_check', t.sessionMode, S.imSessionModeSchema),
  ],
);

export const imChannelBindings = pgTable(
  'im_channel_bindings',
  {
    id: idPk(),
    channelId: fk('channel_id', () => imChannels.id, 'cascade'),
    externalSessionKey: txt('external_session_key'),
    conversationId: fk('conversation_id', () => conversations.id, 'cascade'),
    updatedAt: tsNow('updated_at'),
  },
  (t) => [
    uidx('im_channel_bindings_channel_session_idx', [t.channelId, t.externalSessionKey]),
    idx('im_channel_bindings_conversation_idx', t.conversationId),
  ],
);
