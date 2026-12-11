import {
  apiToolApprovalModeSchema,
  integrationScopeSchema,
  integrationSourceKindSchema,
  toolApprovalMethodSchema,
  webhookDirectionSchema,
  webhookEventTypeSchema,
} from '@agentport/shared';
import { sql } from 'drizzle-orm';
import { boolean, check, index, integer, pgTable, text, uniqueIndex } from 'drizzle-orm/pg-core';

import { agents } from './agents.js';
import { createdAtCol, enumCol, fk, fkNull, idPk, inCheck, sqlList, timestamps, ts, tsNow } from './helpers.js';
import { apiTools, servers } from './platform.js';

export const apiTokens = pgTable(
  'api_tokens',
  {
    id: idPk(),
    name: text('name').notNull(),
    tokenHash: text('token_hash').notNull(),
    tokenPrefix: text('token_prefix').notNull(),
    scopes: enumCol('scopes', integrationScopeSchema.options).array().notNull(),
    allowedAgentIds: text('allowed_agent_ids').array(),
    maxConcurrentRuns: integer('max_concurrent_runs'),
    previousTokenHash: text('previous_token_hash'),
    previousTokenExpiresAt: ts('previous_token_expires_at'),
    ownerBusinessId: text('owner_business_id').notNull(),
    expiresAt: ts('expires_at'),
    revokedAt: ts('revoked_at'),
    lastUsedAt: ts('last_used_at'),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex('api_tokens_token_hash_idx').on(t.tokenHash),
    uniqueIndex('api_tokens_prev_token_hash_idx')
      .on(t.previousTokenHash)
      .where(sql`${t.previousTokenHash} is not null`),
    index('api_tokens_owner_idx').on(t.ownerBusinessId),
    check('api_tokens_max_concurrent_runs_check', sql`${t.maxConcurrentRuns} is null or ${t.maxConcurrentRuns} >= 1`),
    check(
      'api_tokens_scopes_check',
      sql`cardinality(${t.scopes}) > 0 and ${t.scopes} <@ array[${sqlList(integrationScopeSchema.options)}]::text[]`,
    ),
  ],
);

export const webhookEndpoints = pgTable(
  'webhook_endpoints',
  {
    id: idPk(),
    name: text('name').notNull(),
    direction: enumCol('direction', webhookDirectionSchema.options).notNull(),
    agentId: fkNull('agent_id', () => agents.id, 'cascade'),
    url: text('url'),
    secretEncrypted: text('secret_encrypted').notNull(),
    previousSecretEncrypted: text('previous_secret_encrypted'),
    previousSecretExpiresAt: ts('previous_secret_expires_at'),
    events: enumCol('events', webhookEventTypeSchema.options).array().notNull().default([]),
    enabled: boolean('enabled').notNull().default(true),
    consecutiveFailures: integer('consecutive_failures').notNull().default(0),
    disabledReason: text('disabled_reason'),
    ownerBusinessId: text('owner_business_id').notNull(),
    ...timestamps(),
  },
  (t) => [
    index('webhook_endpoints_owner_idx').on(t.ownerBusinessId),
    index('webhook_endpoints_direction_idx').on(t.direction),
    check(
      'webhook_endpoints_events_check',
      sql`${t.events} <@ array[${sqlList(webhookEventTypeSchema.options)}]::text[]`,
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
    eventId: text('event_id').notNull().default(''),
    eventType: enumCol('event_type', webhookEventTypeSchema.options).notNull(),
    sourceId: text('source_id').notNull(),
    payload: text('payload').notNull(),
    status: text('status', { enum: ['pending', 'delivering', 'succeeded', 'failed'] })
      .notNull()
      .default('pending'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: tsNow('next_attempt_at'),
    lastError: text('last_error'),
    httpStatus: integer('http_status'),
    latencyMs: integer('latency_ms'),
    responseBody: text('response_body'),
    ...timestamps(),
    deliveredAt: ts('delivered_at'),
  },
  (t) => [
    uniqueIndex('webhook_deliveries_event_idx').on(t.endpointId, t.eventType, t.sourceId),
    index('webhook_deliveries_status_next_idx').on(t.status, t.nextAttemptAt),
    inCheck('webhook_deliveries_event_type_check', t.eventType, webhookEventTypeSchema.options),
    check('webhook_deliveries_status_check', sql`${t.status} in ('pending', 'delivering', 'succeeded', 'failed')`),
  ],
);

export const externalRequestKeys = pgTable(
  'external_request_keys',
  {
    id: idPk(),
    sourceKind: enumCol('source_kind', integrationSourceKindSchema.options).notNull(),
    sourceId: text('source_id').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    requestHash: text('request_hash').notNull(),
    runId: text('run_id'),
    expiresAt: ts('expires_at'),
    ...createdAtCol(),
  },
  (t) => [
    uniqueIndex('external_request_keys_key_idx').on(t.sourceKind, t.sourceId, t.idempotencyKey),
    index('external_request_keys_expires_idx')
      .on(t.expiresAt)
      .where(sql`${t.expiresAt} is not null`),
    inCheck('external_request_keys_source_kind_check', t.sourceKind, integrationSourceKindSchema.options),
  ],
);

export const toolApprovalPolicies = pgTable(
  'tool_approval_policies',
  {
    id: idPk(),
    agentId: fkNull('agent_id', () => agents.id, 'cascade'),
    serverId: fkNull('server_id', () => servers.id, 'cascade'),
    toolId: fkNull('tool_id', () => apiTools.id, 'cascade'),
    role: text('role'),
    httpMethod: enumCol('http_method', toolApprovalMethodSchema.options),
    pathTemplate: text('path_template'),
    approvalMode: enumCol('approval_mode', apiToolApprovalModeSchema.options).notNull(),
    enabled: boolean('enabled').notNull().default(true),
    version: integer('version').notNull().default(1),
    createdBy: text('created_by').notNull(),
    ...createdAtCol(),
    updatedBy: text('updated_by').notNull(),
    updatedAt: tsNow('updated_at'),
  },
  (t) => [
    index('tool_approval_policies_lookup_idx').on(t.enabled, t.serverId, t.agentId),
    inCheck('tool_approval_policies_approval_mode_check', t.approvalMode, apiToolApprovalModeSchema.options),
    check(
      'tool_approval_policies_role_check',
      sql`${t.role} is null or ${t.role} ~ '^(platform:[A-Za-z0-9_]+|agent:(owner|maintainer|user)|channel:(owner|admin|member|viewer)|service:(system|mcp))$'`,
    ),
  ],
);
