import { fail } from '@agentport/core';
import {
  type IntegrationScope,
  runWebhookSourceId,
  type WebhookDeliveryStatus,
  type WebhookEndpointUpdateInput,
  type WebhookEventType,
} from '@agentport/shared';
import { and, asc, desc, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';

import type { Database, DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import { lockAdminMutation } from './access.js';
import * as C from './crud.js';
import { keysetPage } from './crud.js';

const {
  agents: ag,
  apiTokens: tok,
  authUsers: usr,
  externalRequestKeys: erk,
  webhookDeliveries: wd,
  webhookEndpoints: we,
} = S;

async function lockActiveOwner(tx: Transaction, o: { authUserId: string; ownerBusinessId: string }) {
  await lockAdminMutation(tx);
  if (
    !(await C.existsWhere(
      tx,
      usr,
      eq(usr.id, o.authUserId),
      eq(usr.businessId, o.ownerBusinessId),
      eq(usr.disabled, false),
    ))
  )
    fail('UNAUTHORIZED', '账户已删除或停用');
}

const tokCols = C.pickCols(
  tok,
  'id',
  'name',
  'tokenPrefix',
  'scopes',
  'allowedAgentIds',
  'maxConcurrentRuns',
  'expiresAt',
  'revokedAt',
  'lastUsedAt',
  'previousTokenExpiresAt',
  'createdAt',
);
const weCols = {
  ...C.pickCols(
    we,
    'id',
    'name',
    'direction',
    'agentId',
    'url',
    'events',
    'enabled',
    'previousSecretExpiresAt',
    'consecutiveFailures',
    'disabledReason',
    'createdAt',
    'updatedAt',
  ),
  agentName: ag.name,
};
const wdCols = C.pickCols(
  wd,
  'id',
  'endpointId',
  'eventId',
  'eventType',
  'sourceId',
  'status',
  'attempts',
  'nextAttemptAt',
  'lastError',
  'httpStatus',
  'latencyMs',
  'responseBody',
  'createdAt',
  'updatedAt',
  'deliveredAt',
);
const selectWebhookEndpoint = async (db: DbHandle, id: string) =>
  C.first(await db.select(weCols).from(we).leftJoin(ag, eq(ag.id, we.agentId)).where(eq(we.id, id)).limit(1));

export const listApiTokens = (db: DbHandle, i: { businessId: string; cursor?: string; limit: number }) =>
  keysetPage(db, {
    table: tok,
    cursor: i.cursor,
    limit: i.limit,
    where: [eq(tok.ownerBusinessId, i.businessId)],
    load: ({ where, limit }) =>
      db.select(tokCols).from(tok).where(where).orderBy(desc(tok.createdAt), desc(tok.id)).limit(limit),
  });

export const createApiToken = (
  db: Database,
  i: {
    authUserId: string;
    ownerBusinessId: string;
    name: string;
    tokenHash: string;
    tokenPrefix: string;
    scopes: IntegrationScope[];
    allowedAgentIds?: string[] | null;
    maxConcurrentRuns?: number | null;
    expiresAt?: Date | null;
  },
) =>
  db.transaction(async (tx) => {
    const { authUserId, ...v } = i;
    await lockActiveOwner(tx, { authUserId, ownerBusinessId: v.ownerBusinessId });
    return C.mustFirst(
      await tx
        .insert(tok)
        .values({
          id: newId('apiToken'),
          ...v,
          expiresAt: v.expiresAt ?? null,
          allowedAgentIds: v.allowedAgentIds ?? null,
          maxConcurrentRuns: v.maxConcurrentRuns ?? null,
        })
        .returning(tokCols),
    );
  });

export const rotateApiToken = (
  db: Database,
  i: {
    ownerBusinessId: string;
    id: string;
    tokenHash: string;
    tokenPrefix: string;
    previousTokenExpiresAt: Date | null;
  },
) =>
  db.transaction(async (tx) => {
    const cur = await C.forUpd(tx, tok, eq(tok.id, i.id), eq(tok.ownerBusinessId, i.ownerBusinessId));
    if (!cur) return null;
    if (cur.revokedAt !== null) fail('CONFLICT', '已撤销的令牌不能轮换');
    return C.mustFirst(
      await tx
        .update(tok)
        .set({
          tokenHash: i.tokenHash,
          tokenPrefix: i.tokenPrefix,
          previousTokenHash: i.previousTokenExpiresAt === null ? null : cur.tokenHash,
          previousTokenExpiresAt: i.previousTokenExpiresAt,
          updatedAt: new Date(),
        })
        .where(and(eq(tok.id, i.id), eq(tok.ownerBusinessId, i.ownerBusinessId)))
        .returning(tokCols),
    );
  });

export const revokeApiToken = (db: Database, businessId: string, id: string) =>
  C.updateExists(
    db,
    tok,
    { revokedAt: new Date(), updatedAt: new Date() },
    eq(tok.id, id),
    eq(tok.ownerBusinessId, businessId),
    isNull(tok.revokedAt),
  );

export const getApiTokenByHash = async (db: DbHandle, hash: string) =>
  C.first(
    await db
      .select(
        C.pickCols(
          tok,
          'id',
          'ownerBusinessId',
          'scopes',
          'allowedAgentIds',
          'maxConcurrentRuns',
          'expiresAt',
          'revokedAt',
          'previousTokenExpiresAt',
        ),
      )
      .from(tok)
      .where(
        or(eq(tok.tokenHash, hash), and(eq(tok.previousTokenHash, hash), gt(tok.previousTokenExpiresAt, new Date()))),
      )
      .limit(1),
  );

export const touchApiToken = async (db: Database, id: string) => {
  await db.update(tok).set({ lastUsedAt: new Date() }).where(eq(tok.id, id));
};

export const listWebhookEndpoints = (db: DbHandle, i: { businessId: string; cursor?: string; limit: number }) =>
  keysetPage(db, {
    table: we,
    cursor: i.cursor,
    limit: i.limit,
    where: [eq(we.ownerBusinessId, i.businessId)],
    load: ({ where, limit }) =>
      db
        .select(weCols)
        .from(we)
        .leftJoin(ag, eq(ag.id, we.agentId))
        .where(where)
        .orderBy(desc(we.createdAt), desc(we.id))
        .limit(limit),
  });

export const createWebhookEndpoint = (
  db: Database,
  i: {
    authUserId: string;
    ownerBusinessId: string;
    name: string;
    direction: 'inbound' | 'outbound';
    agentId?: string | null;
    url?: string | null;
    events?: WebhookEventType[];
    secretEncrypted: string;
  },
) =>
  db.transaction(async (tx) => {
    await lockActiveOwner(tx, i);
    const ins = C.mustFirst(
      await tx
        .insert(we)
        .values({
          id: newId('webhookEndpoint'),
          name: i.name,
          direction: i.direction,
          agentId: i.agentId ?? null,
          url: i.url ?? null,
          events: i.events ?? [],
          secretEncrypted: i.secretEncrypted,
          ownerBusinessId: i.ownerBusinessId,
        })
        .returning({ id: we.id }),
    );
    return C.mustFirst(await selectWebhookEndpoint(tx, ins.id).then((r) => (r ? [r] : [])));
  });

export const getWebhookEndpoint = async (db: DbHandle, ownerBusinessId: string, id: string) =>
  C.first(
    await db
      .select(weCols)
      .from(we)
      .leftJoin(ag, eq(ag.id, we.agentId))
      .where(and(eq(we.id, id), eq(we.ownerBusinessId, ownerBusinessId)))
      .limit(1),
  );

export const updateWebhookEndpoint = (
  db: Database,
  ownerBusinessId: string,
  id: string,
  patch: WebhookEndpointUpdateInput,
) =>
  db.transaction(async (tx) => {
    const cur = await C.forUpd(tx, we, eq(we.id, id), eq(we.ownerBusinessId, ownerBusinessId));
    if (!cur) return null;
    if (cur.direction === 'inbound') {
      if (patch.url !== undefined) fail('INVALID_INPUT', '入站端点不能配置 URL', { path: '/body/url' });
      if (patch.events !== undefined) fail('INVALID_INPUT', '入站端点不订阅事件', { path: '/body/events' });
    } else {
      if (patch.url !== undefined && !patch.url) fail('INVALID_INPUT', '出站端点必须配置 URL', { path: '/body/url' });
      if (patch.events !== undefined && patch.events.length === 0)
        fail('INVALID_INPUT', '至少订阅一个事件', { path: '/body/events' });
    }
    await C.updateById(
      tx,
      we,
      id,
      C.patchFields(patch, {
        updatedAt: new Date(),
        ...(patch.enabled === true ? { consecutiveFailures: 0, disabledReason: null } : {}),
      }),
      eq(we.ownerBusinessId, ownerBusinessId),
    );
    return selectWebhookEndpoint(tx, id);
  });

export const rotateWebhookSecret = (
  db: Database,
  i: { ownerBusinessId: string; id: string; secretEncrypted: string; previousSecretExpiresAt: Date | null },
) =>
  db.transaction(async (tx) => {
    const cur = await C.forUpd(tx, we, eq(we.id, i.id), eq(we.ownerBusinessId, i.ownerBusinessId));
    if (!cur) return null;
    await tx
      .update(we)
      .set({
        secretEncrypted: i.secretEncrypted,
        previousSecretEncrypted: i.previousSecretExpiresAt === null ? null : cur.secretEncrypted,
        previousSecretExpiresAt: i.previousSecretExpiresAt,
        updatedAt: new Date(),
      })
      .where(and(eq(we.id, i.id), eq(we.ownerBusinessId, i.ownerBusinessId)));
    return selectWebhookEndpoint(tx, i.id);
  });

export const listWebhookDeliveries = (
  db: DbHandle,
  endpointId: string,
  i: { cursor?: string; limit: number; status?: WebhookDeliveryStatus },
) =>
  keysetPage(db, {
    table: wd,
    cursor: i.cursor,
    limit: i.limit,
    where: [eq(wd.endpointId, endpointId), C.optEq(wd.status, i.status)],
    load: ({ where, limit }) =>
      db.select(wdCols).from(wd).where(where).orderBy(desc(wd.createdAt), desc(wd.id)).limit(limit),
  });

export const redeliverWebhookDelivery = (db: Database, endpointId: string, deliveryId: string) =>
  db.transaction(async (tx) => {
    const cur = await C.forUpd(tx, wd, eq(wd.id, deliveryId), eq(wd.endpointId, endpointId));
    if (!cur) return null;
    if (cur.status === 'delivering') fail('CONFLICT', '投递正在进行中，请稍后再试');
    const now = new Date();
    return C.mustFirst(
      await tx
        .update(wd)
        .set({
          status: 'pending',
          attempts: 0,
          nextAttemptAt: now,
          lastError: null,
          httpStatus: null,
          latencyMs: null,
          responseBody: null,
          deliveredAt: null,
          updatedAt: now,
        })
        .where(and(eq(wd.id, deliveryId), eq(wd.endpointId, endpointId)))
        .returning(wdCols),
    );
  });

export const deleteWebhookEndpoint = (db: Database, businessId: string, id: string) =>
  C.deleteWhere(db, we, eq(we.id, id), eq(we.ownerBusinessId, businessId));

export async function getInboundWebhookEndpoint(db: DbHandle, id: string) {
  const r = await C.getOne(db, we, eq(we.id, id), eq(we.direction, 'inbound'));
  return r && r.agentId !== null ? { ...r, agentId: r.agentId } : null;
}

export const enqueueWebhookEvent = (
  db: DbHandle,
  i: { eventId?: string; eventType: WebhookEventType; sourceId: string; ownerBusinessId: string; payload: string },
) =>
  db.transaction(async (tx) => {
    const eps = await tx
      .select({ id: we.id })
      .from(we)
      .where(
        and(
          eq(we.enabled, true),
          eq(we.direction, 'outbound'),
          eq(we.ownerBusinessId, i.ownerBusinessId),
          sql`${we.events} @> array[${i.eventType}]::text[]`,
        ),
      )
      .for('key share');
    if (eps.length === 0) return [];
    const eventId = i.eventId ?? newId('webhookEvent');
    const rows = await tx
      .insert(wd)
      .values(
        eps.map((e) => ({
          id: newId('webhookDelivery'),
          endpointId: e.id,
          eventId,
          eventType: i.eventType,
          sourceId: i.sourceId,
          payload: i.payload,
        })),
      )
      .onConflictDoNothing()
      .returning({ id: wd.id });
    return rows.map((r) => r.id);
  });

export const enqueueTestWebhookDelivery = (
  db: Database,
  i: { ownerBusinessId: string; endpointId: string; eventId: string; payload: string },
) =>
  db.transaction(async (tx) => {
    const cur = await C.forShare(tx, we, eq(we.id, i.endpointId), eq(we.ownerBusinessId, i.ownerBusinessId));
    if (!cur) return null;
    if (cur.direction !== 'outbound') fail('CONFLICT', '仅出站端点支持发送测试事件');
    if (!cur.enabled) fail('CONFLICT', 'Webhook 端点已停用，请先启用后再测试');
    return C.mustFirst(
      await tx
        .insert(wd)
        .values({
          id: newId('webhookDelivery'),
          endpointId: cur.id,
          eventId: i.eventId,
          eventType: 'webhook.test',
          sourceId: i.eventId,
          payload: i.payload,
        })
        .returning(wdCols),
    );
  });

export const cancelPendingRunFailedWebhooks = async (db: DbHandle, runId: string) => {
  await db
    .delete(wd)
    .where(
      and(
        inArray(wd.status, ['pending']),
        eq(wd.eventType, 'run.failed'),
        eq(wd.sourceId, runWebhookSourceId(runId, 'failed')),
      ),
    );
};

export const claimWebhookDeliveries = (db: Database, limit: number) =>
  db.transaction(async (tx) => {
    const rows = await tx
      .select({
        ...C.pickCols(wd, 'id', 'endpointId', 'eventId', 'eventType', 'sourceId', 'payload', 'attempts'),
        endpointName: we.name,
        url: we.url,
        secretEncrypted: we.secretEncrypted,
        previousSecretEncrypted: we.previousSecretEncrypted,
        previousSecretExpiresAt: we.previousSecretExpiresAt,
        consecutiveFailures: we.consecutiveFailures,
        ownerBusinessId: we.ownerBusinessId,
        enabled: we.enabled,
      })
      .from(wd)
      .innerJoin(we, eq(we.id, wd.endpointId))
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
    const byId = new Map(claimed.map((r) => [r.id, r.attempts]));
    return rows.map((r) => ({ ...r, attempts: byId.get(r.id) ?? r.attempts + 1 }));
  });

export const completeWebhookDelivery = (
  db: Database,
  id: string,
  attempts: number,
  meta?: { httpStatus?: number; latencyMs?: number; responseBody?: string | null },
) =>
  db.transaction(async (tx) => {
    const now = new Date();
    const [row] = await tx
      .update(wd)
      .set({
        status: 'succeeded',
        deliveredAt: now,
        lastError: null,
        httpStatus: meta?.httpStatus ?? null,
        latencyMs: meta?.latencyMs ?? null,
        responseBody: meta?.responseBody ?? null,
        updatedAt: now,
      })
      .where(and(eq(wd.id, id), eq(wd.status, 'delivering'), eq(wd.attempts, attempts)))
      .returning({ endpointId: wd.endpointId });
    if (!row) return false;
    await tx.update(we).set({ consecutiveFailures: 0, updatedAt: now }).where(eq(we.id, row.endpointId));
    return true;
  });

export const failWebhookDelivery = (
  db: Database,
  id: string,
  attempts: number,
  error: string,
  nextAttemptAt: Date | null,
  meta?: {
    httpStatus?: number | null;
    latencyMs?: number | null;
    responseBody?: string | null;
    autoDisableThreshold?: number;
    forceDisableReason?: string;
    countAsFailure?: boolean;
  },
): Promise<{
  updated: boolean;
  autoDisabled: boolean;
  endpointId?: string;
  endpointName?: string;
  ownerBusinessId?: string;
}> =>
  db.transaction(async (tx) => {
    const now = new Date();
    const snapshot = {
      httpStatus: meta?.httpStatus ?? null,
      latencyMs: meta?.latencyMs ?? null,
      responseBody: meta?.responseBody ?? null,
    };
    const [row] = await tx
      .update(wd)
      .set(
        nextAttemptAt === null
          ? { status: 'failed', lastError: error, ...snapshot, updatedAt: now }
          : { status: 'pending', lastError: error, nextAttemptAt, ...snapshot, updatedAt: now },
      )
      .where(and(eq(wd.id, id), eq(wd.status, 'delivering'), eq(wd.attempts, attempts)))
      .returning({ endpointId: wd.endpointId });
    if (!row) return { updated: false, autoDisabled: false };
    if (meta?.countAsFailure === false || (nextAttemptAt !== null && meta?.forceDisableReason === undefined)) {
      return { updated: true, autoDisabled: false };
    }
    const ep = await C.forUpd(tx, we, eq(we.id, row.endpointId));
    if (!ep) return { updated: true, autoDisabled: false };
    const nextFailures = nextAttemptAt === null ? ep.consecutiveFailures + 1 : ep.consecutiveFailures;
    const threshold = meta?.autoDisableThreshold ?? 20;
    const shouldDisable =
      ep.enabled && (meta?.forceDisableReason !== undefined || (nextAttemptAt === null && nextFailures >= threshold));
    const disabledReason = meta?.forceDisableReason ?? `连续投递失败 ${nextFailures} 次，系统已自动停用`;
    await tx
      .update(we)
      .set({
        ...(nextAttemptAt === null ? { consecutiveFailures: nextFailures } : {}),
        ...(shouldDisable ? { enabled: false, disabledReason } : {}),
        updatedAt: now,
      })
      .where(eq(we.id, ep.id));
    return shouldDisable
      ? {
          updated: true,
          autoDisabled: true,
          endpointId: ep.id,
          endpointName: ep.name,
          ownerBusinessId: ep.ownerBusinessId,
        }
      : { updated: true, autoDisabled: false };
  });

export const pruneExpiredExternalRequestKeys = (db: DbHandle, now = new Date()): Promise<number> =>
  C.pruneInBatches(async (limit) =>
    C.execCount(
      await db.execute(sql`
        delete from ${erk} where ${erk.id} in (
          select k.id from ${erk} k
          where k.expires_at is not null and k.expires_at <= ${now}
          limit ${limit}
        )
      `),
    ),
  );
