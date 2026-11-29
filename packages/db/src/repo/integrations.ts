import { fail } from '@agentport/core';
import {
  type IntegrationScope,
  runWebhookSourceId,
  type WebhookEventType,
} from '@agentport/shared';
import { and, asc, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import type { Database, DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import * as s from '../schema.js';
import { lockAdminMutation } from './access.js';
import * as c from './crud.js';
import { keysetPage, keysetQueryPage } from './pagination.js';

interface IntegrationOwner {
  authUserId: string;
  ownerBusinessId: string;
}

async function lockActiveIntegrationOwner(tx: Transaction, owner: IntegrationOwner) {
  await lockAdminMutation(tx);
  const row = await c.pickOne(
    tx,
    s.authUsers,
    { id: s.authUsers.id },
    and(
      eq(s.authUsers.id, owner.authUserId),
      eq(s.authUsers.businessId, owner.ownerBusinessId),
      eq(s.authUsers.disabled, false),
    ),
  );
  if (!row) fail('UNAUTHORIZED', '账户已删除或停用');
}

const tk = s.apiTokens;
const apiTokenColumns = {
  id: tk.id,
  name: tk.name,
  tokenPrefix: tk.tokenPrefix,
  scopes: tk.scopes,
  expiresAt: tk.expiresAt,
  revokedAt: tk.revokedAt,
  lastUsedAt: tk.lastUsedAt,
  createdAt: tk.createdAt,
};

export const listApiTokens = (
  db: DbHandle,
  input: { businessId: string; cursor?: string; limit: number },
) =>
  keysetQueryPage(db, {
    table: tk,
    cursor: input.cursor,
    limit: input.limit,
    where: [eq(tk.ownerBusinessId, input.businessId)],
    columns: apiTokenColumns,
  });

export function createApiToken(
  db: Database,
  input: IntegrationOwner & {
    name: string;
    tokenHash: string;
    tokenPrefix: string;
    scopes: IntegrationScope[];
    expiresAt?: Date | null;
  },
) {
  return db.transaction(async (tx) => {
    const { authUserId, ...values } = input;
    await lockActiveIntegrationOwner(tx, { authUserId, ownerBusinessId: values.ownerBusinessId });
    return c.insertOne(
      await tx
        .insert(tk)
        .values({ id: newId('apiToken'), ...values, expiresAt: values.expiresAt ?? null })
        .returning(apiTokenColumns),
      'api token',
    );
  });
}

export const revokeApiToken = (db: Database, businessId: string, id: string) =>
  c.updateAny(
    db,
    tk,
    and(eq(tk.id, id), eq(tk.ownerBusinessId, businessId), isNull(tk.revokedAt)),
    { revokedAt: new Date(), updatedAt: new Date() },
  );

export const getApiTokenByHash = (db: DbHandle, tokenHash: string) =>
  c.pickOne(
    db,
    tk,
    {
      id: tk.id,
      ownerBusinessId: tk.ownerBusinessId,
      scopes: tk.scopes,
      expiresAt: tk.expiresAt,
      revokedAt: tk.revokedAt,
    },
    eq(tk.tokenHash, tokenHash),
  );

export async function touchApiToken(db: Database, id: string) {
  await db.update(tk).set({ lastUsedAt: new Date() }).where(eq(tk.id, id));
}

const wh = s.webhookEndpoints;
const webhookEndpointColumns = {
  id: wh.id,
  name: wh.name,
  direction: wh.direction,
  agentId: wh.agentId,
  agentName: s.agents.name,
  url: wh.url,
  events: wh.events,
  enabled: wh.enabled,
  createdAt: wh.createdAt,
  updatedAt: wh.updatedAt,
};

export const listWebhookEndpoints = (
  db: DbHandle,
  input: { businessId: string; cursor?: string; limit: number },
) =>
  keysetPage(db, {
    table: wh,
    cursor: input.cursor,
    limit: input.limit,
    where: [eq(wh.ownerBusinessId, input.businessId)],
    load: ({ where, limit }) =>
      db
        .select(webhookEndpointColumns)
        .from(wh)
        .leftJoin(s.agents, eq(s.agents.id, wh.agentId))
        .where(where)
        .orderBy(desc(wh.createdAt), desc(wh.id))
        .limit(limit),
  });

export function createWebhookEndpoint(
  db: Database,
  input: IntegrationOwner & {
    name: string;
    direction: 'inbound' | 'outbound';
    agentId?: string | null;
    url?: string | null;
    events?: WebhookEventType[];
    secretEncrypted: string;
  },
) {
  return db.transaction(async (tx) => {
    await lockActiveIntegrationOwner(tx, input);
    const inserted = c.insertOne(
      await tx
        .insert(wh)
        .values({
          id: newId('webhookEndpoint'),
          name: input.name,
          direction: input.direction,
          agentId: input.agentId ?? null,
          url: input.url ?? null,
          events: input.events ?? [],
          secretEncrypted: input.secretEncrypted,
          ownerBusinessId: input.ownerBusinessId,
        })
        .returning({ id: wh.id }),
      'webhook endpoint',
    );
    const [row] = await tx
      .select(webhookEndpointColumns)
      .from(wh)
      .leftJoin(s.agents, eq(s.agents.id, wh.agentId))
      .where(eq(wh.id, inserted.id))
      .limit(1);
    if (!row) throw new Error('webhook endpoint insert returned no row');
    return row;
  });
}

export const deleteWebhookEndpoint = (db: Database, businessId: string, id: string) =>
  c.deleteWhere(db, wh, and(eq(wh.id, id), eq(wh.ownerBusinessId, businessId)));

export async function getInboundWebhookEndpoint(db: DbHandle, id: string) {
  const row = await c.pickOne(
    db,
    wh,
    {
      id: wh.id,
      name: wh.name,
      agentId: wh.agentId,
      secretEncrypted: wh.secretEncrypted,
      enabled: wh.enabled,
      ownerBusinessId: wh.ownerBusinessId,
    },
    and(eq(wh.id, id), eq(wh.direction, 'inbound')),
  );
  return !row || row.agentId === null ? null : { ...row, agentId: row.agentId };
}

export function enqueueWebhookEvent(
  db: DbHandle,
  input: {
    eventType: WebhookEventType;
    sourceId: string;
    ownerBusinessId: string;
    payload: string;
  },
) {
  return db.transaction(async (tx) => {
    const endpoints = await tx
      .select({ id: wh.id })
      .from(wh)
      .where(
        and(
          eq(wh.enabled, true),
          eq(wh.direction, 'outbound'),
          eq(wh.ownerBusinessId, input.ownerBusinessId),
          sql`${wh.events} @> array[${input.eventType}]::text[]`,
        ),
      )
      .for('key share');
    if (endpoints.length === 0) return [];
    const rows = await tx
      .insert(s.webhookDeliveries)
      .values(
        endpoints.map((e) => ({
          id: newId('webhookDelivery'),
          endpointId: e.id,
          eventType: input.eventType,
          sourceId: input.sourceId,
          payload: input.payload,
        })),
      )
      .onConflictDoNothing()
      .returning({ id: s.webhookDeliveries.id });
    return rows.map((row) => row.id);
  });
}

export async function cancelPendingRunFailedWebhooks(db: DbHandle, runId: string) {
  await db
    .delete(s.webhookDeliveries)
    .where(
      and(
        inArray(s.webhookDeliveries.status, ['pending']),
        eq(s.webhookDeliveries.eventType, 'run.failed'),
        eq(s.webhookDeliveries.sourceId, runWebhookSourceId(runId, 'failed')),
      ),
    );
}

export function claimWebhookDeliveries(db: Database, limit: number) {
  const wd = s.webhookDeliveries;
  return db.transaction(async (tx) => {
    const rows = await tx
      .select({
        id: wd.id,
        endpointId: wd.endpointId,
        eventType: wd.eventType,
        sourceId: wd.sourceId,
        payload: wd.payload,
        attempts: wd.attempts,
        endpointName: wh.name,
        url: wh.url,
        secretEncrypted: wh.secretEncrypted,
        enabled: wh.enabled,
      })
      .from(wd)
      .innerJoin(wh, eq(wh.id, wd.endpointId))
      .where(
        or(
          and(eq(wd.status, 'pending'), sql`${wd.nextAttemptAt} <= now()`),
          and(eq(wd.status, 'delivering'), sql`${wd.updatedAt} < now() - interval '2 minutes'`),
        ),
      )
      .orderBy(asc(wd.nextAttemptAt), asc(wd.id))
      .limit(limit)
      .for('update', { of: wd, skipLocked: true });
    if (rows.length === 0) return [];
    const claimed = await tx
      .update(wd)
      .set({ status: 'delivering', attempts: sql`${wd.attempts} + 1`, updatedAt: new Date() })
      .where(
        inArray(
          wd.id,
          rows.map((r) => r.id),
        ),
      )
      .returning({ id: wd.id, attempts: wd.attempts });
    const attemptsById = new Map(claimed.map((row) => [row.id, row.attempts]));
    return rows.map((row) => ({ ...row, attempts: attemptsById.get(row.id) ?? row.attempts + 1 }));
  });
}

export const completeWebhookDelivery = (db: Database, id: string) =>
  c.updateAny(
    db,
    s.webhookDeliveries,
    and(eq(s.webhookDeliveries.id, id), eq(s.webhookDeliveries.status, 'delivering')),
    { status: 'succeeded', deliveredAt: new Date(), lastError: null, updatedAt: new Date() },
  );

export const failWebhookDelivery = (
  db: Database,
  id: string,
  error: string,
  nextAttemptAt: Date | null,
) =>
  c.updateAny(
    db,
    s.webhookDeliveries,
    and(eq(s.webhookDeliveries.id, id), eq(s.webhookDeliveries.status, 'delivering')),
    nextAttemptAt === null
      ? { status: 'failed', lastError: error, updatedAt: new Date() }
      : { status: 'pending', lastError: error, nextAttemptAt, updatedAt: new Date() },
  );
