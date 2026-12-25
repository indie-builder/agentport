import { fail } from '@agentport/core';
import * as SH from '@agentport/shared';
import { and, asc, eq, getTableColumns, gt, inArray, isNull, or, type SQL, sql } from 'drizzle-orm';
import type { AnyPgColumn, AnyPgTable } from 'drizzle-orm/pg-core';

import type { Database, DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import { lockAdminMutation } from './access.js';
import * as C from './crud.js';

const { agents: ag, apiTokens: tok, authUsers: usr } = S;
const { externalRequestKeys: erk, webhookDeliveries: wd, webhookEndpoints: we } = S;
const { tokenHash, previousTokenHash, ownerBusinessId: _tO, updatedAt: _tU, ...tokCols } = getTableColumns(tok);
const { name: _aN, tokenPrefix: _aP, lastUsedAt: _aL, createdAt: _aC, ...tokAuthCols } = tokCols;
const { secretEncrypted, previousSecretEncrypted, ownerBusinessId: _wO, ...weBase } = getTableColumns(we);
const weCols = { ...weBase, agentName: ag.name };
const { payload: _wdP, ...wdCols } = getTableColumns(wd);

type TokRow = Omit<typeof tok.$inferSelect, 'tokenHash' | 'previousTokenHash' | 'ownerBusinessId' | 'updatedAt'>;
type WdRow = Omit<typeof wd.$inferSelect, 'payload'>;
type TokCreate = Omit<
  typeof tok.$inferInsert,
  'id' | 'previousTokenHash' | 'previousTokenExpiresAt' | 'revokedAt' | 'lastUsedAt' | 'createdAt' | 'updatedAt'
> & { authUserId: string };
type WeCreate = Pick<
  typeof we.$inferInsert,
  'ownerBusinessId' | 'name' | 'direction' | 'agentId' | 'url' | 'events' | 'secretEncrypted'
> & { authUserId: string };
type DeliveryMeta = { httpStatus?: number | null; latencyMs?: number | null; responseBody?: string | null };

const tokOwn = (id: string, biz: string) => [eq(tok.id, id), eq(tok.ownerBusinessId, biz)] as const;
const weOwn = (id: string, biz: string) => [eq(we.id, id), eq(we.ownerBusinessId, biz)] as const;
const weQuery = (db: DbHandle, where: SQL | undefined, limit: number) =>
  db
    .select(weCols)
    .from(we)
    .leftJoin(ag, eq(ag.id, we.agentId))
    .where(where)
    .orderBy(...C.orderPair(we.createdAt, we.id))
    .limit(limit);
const getWe = async (db: DbHandle, ...w: SQL[]) => C.first(await weQuery(db, and(...w), 1));

const projPage = <T extends C.KeysetTable & { createdAt: AnyPgColumn }, R extends { id: string }>(
  db: DbHandle,
  table: T,
  cols: Record<string, AnyPgColumn>,
  i: { cursor?: string; limit: number },
  ...where: (SQL | undefined)[]
) =>
  C.keysetPage<R>(db, {
    table,
    cursor: i.cursor,
    limit: i.limit,
    where,
    load: ({ where: w, limit }) =>
      db
        .select(cols)
        .from(table as AnyPgTable)
        .where(w)
        .orderBy(...C.orderPair(table.createdAt, table.id))
        .limit(limit) as Promise<R[]>,
  });

const withActiveOwner = <T>(
  db: Database,
  o: { authUserId: string; ownerBusinessId: string },
  fn: (tx: Transaction) => Promise<T>,
) =>
  db.transaction(async (tx) => {
    await lockAdminMutation(tx);
    const active = await C.existsWhere(
      tx,
      usr,
      eq(usr.id, o.authUserId),
      eq(usr.businessId, o.ownerBusinessId),
      eq(usr.disabled, false),
    );
    if (!active) fail('UNAUTHORIZED', '账户已删除或停用');
    return fn(tx);
  });

const lockWe = <R>(
  db: Database,
  id: string,
  biz: string,
  fn: (tx: Transaction, cur: typeof we.$inferSelect) => Promise<R>,
) =>
  db.transaction(async (tx) => {
    const cur = await C.forUpd(tx, we, ...weOwn(id, biz));
    return cur && fn(tx, cur);
  });

export const listApiTokens = (db: DbHandle, i: { businessId: string; cursor?: string; limit: number }) =>
  projPage<typeof tok, TokRow>(db, tok, tokCols, i, eq(tok.ownerBusinessId, i.businessId));
export const createApiToken = (db: Database, i: TokCreate) =>
  withActiveOwner(db, i, async (tx) => {
    const { authUserId: _, ...v } = i;
    return C.mustFirst(
      await tx
        .insert(tok)
        .values({ id: newId('apiToken'), ...v })
        .returning(tokCols),
    );
  });
export const revokeApiToken = (db: Database, biz: string, id: string) =>
  C.updateExists(db, tok, { revokedAt: new Date(), updatedAt: new Date() }, ...tokOwn(id, biz), isNull(tok.revokedAt));
export const touchApiToken = async (db: Database, id: string) => {
  await db
    .update(tok)
    .set({ lastUsedAt: sql`now()` })
    .where(and(eq(tok.id, id), or(isNull(tok.lastUsedAt), sql`${tok.lastUsedAt} < now() - interval '60 seconds'`)));
};
export const getApiTokenByHash = async (db: DbHandle, hash: string) => {
  const match = or(
    eq(tok.tokenHash, hash),
    and(eq(tok.previousTokenHash, hash), gt(tok.previousTokenExpiresAt, new Date())),
  );
  return C.first(
    await db
      .select({
        ...tokAuthCols,
        ownerBusinessId: tok.ownerBusinessId,
        tokenHash: tok.tokenHash,
        previousTokenHash: tok.previousTokenHash,
      })
      .from(tok)
      .where(match)
      .limit(1),
  );
};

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
    const cur = await C.forUpd(tx, tok, ...tokOwn(i.id, i.ownerBusinessId));
    if (!cur) return null;
    if (cur.revokedAt !== null) fail('CONFLICT', '已撤销的令牌不能轮换');
    const prevHash = i.previousTokenExpiresAt === null ? null : cur.tokenHash;
    const set = {
      tokenHash: i.tokenHash,
      tokenPrefix: i.tokenPrefix,
      previousTokenHash: prevHash,
      previousTokenExpiresAt: i.previousTokenExpiresAt,
      updatedAt: new Date(),
    };
    return C.mustFirst(
      await tx
        .update(tok)
        .set(set)
        .where(and(...tokOwn(i.id, i.ownerBusinessId)))
        .returning(tokCols),
    );
  });

export const listWebhookEndpoints = (db: DbHandle, i: { businessId: string; cursor?: string; limit: number }) =>
  C.keysetPage(db, {
    table: we,
    cursor: i.cursor,
    limit: i.limit,
    where: [eq(we.ownerBusinessId, i.businessId)],
    load: ({ where, limit }) => weQuery(db, where, limit),
  });
export const createWebhookEndpoint = (db: Database, i: WeCreate) =>
  withActiveOwner(db, i, async (tx) => {
    const [id, { authUserId: _, ...v }] = [newId('webhookEndpoint'), i];
    await tx.insert(we).values({ id, ...v });
    return C.mustFirst(await weQuery(tx, eq(we.id, id), 1));
  });
export const getWebhookEndpoint = (db: DbHandle, biz: string, id: string) => getWe(db, ...weOwn(id, biz));
export const deleteWebhookEndpoint = (db: Database, biz: string, id: string) =>
  C.deleteWhere(db, we, ...weOwn(id, biz));
export const getInboundWebhookEndpoint = async (db: DbHandle, id: string) => {
  const r = await C.getOne(db, we, eq(we.id, id), eq(we.direction, 'inbound'));
  return r && r.agentId !== null ? { ...r, agentId: r.agentId } : null;
};

export const updateWebhookEndpoint = (db: Database, biz: string, id: string, patch: SH.WebhookEndpointUpdateInput) =>
  lockWe(db, id, biz, async (tx, cur) => {
    if (cur.direction === 'inbound') {
      if (patch.url !== undefined) fail('INVALID_INPUT', '入站端点不能配置 URL', { path: '/body/url' });
      if (patch.events !== undefined) fail('INVALID_INPUT', '入站端点不订阅事件', { path: '/body/events' });
    } else {
      if (patch.url !== undefined && !patch.url) fail('INVALID_INPUT', '出站端点必须配置 URL', { path: '/body/url' });
      if (patch.events !== undefined && !patch.events.length)
        fail('INVALID_INPUT', '至少订阅一个事件', { path: '/body/events' });
    }
    const extra = {
      updatedAt: new Date(),
      ...(patch.enabled === true ? { consecutiveFailures: 0, disabledReason: null } : {}),
    };
    await C.updateById(tx, we, id, C.patchFields(patch, extra), eq(we.ownerBusinessId, biz));
    return getWe(tx, eq(we.id, id));
  });

export const rotateWebhookSecret = (
  db: Database,
  i: { ownerBusinessId: string; id: string; secretEncrypted: string; previousSecretExpiresAt: Date | null },
) =>
  lockWe(db, i.id, i.ownerBusinessId, async (tx, cur) => {
    const prevSec = i.previousSecretExpiresAt === null ? null : cur.secretEncrypted;
    const set = {
      secretEncrypted: i.secretEncrypted,
      previousSecretEncrypted: prevSec,
      previousSecretExpiresAt: i.previousSecretExpiresAt,
      updatedAt: new Date(),
    };
    await C.updateById(tx, we, i.id, set, eq(we.ownerBusinessId, i.ownerBusinessId));
    return getWe(tx, eq(we.id, i.id));
  });

export const listWebhookDeliveries = (
  db: DbHandle,
  epId: string,
  i: { cursor?: string; limit: number; status?: SH.WebhookDeliveryStatus },
) => projPage<typeof wd, WdRow>(db, wd, wdCols, i, eq(wd.endpointId, epId), C.optEq(wd.status, i.status));

const RESET_DELIVERY = {
  status: 'pending',
  attempts: 0,
  lastError: null,
  httpStatus: null,
  latencyMs: null,
  responseBody: null,
  deliveredAt: null,
} as const;

export const redeliverWebhookDelivery = (db: Database, epId: string, delId: string) =>
  db.transaction(async (tx) => {
    const cur = await C.forUpd(tx, wd, eq(wd.id, delId), eq(wd.endpointId, epId));
    if (!cur) return null;
    if (cur.status === 'delivering') fail('CONFLICT', '投递正在进行中，请稍后再试');
    const now = new Date();
    const set = { ...RESET_DELIVERY, nextAttemptAt: now, updatedAt: now };
    return C.mustFirst(
      await tx
        .update(wd)
        .set(set)
        .where(and(eq(wd.id, delId), eq(wd.endpointId, epId)))
        .returning(wdCols),
    );
  });

export const enqueueWebhookEvent = (
  db: DbHandle,
  i: { eventId?: string; eventType: SH.WebhookEventType; sourceId: string; ownerBusinessId: string; payload: string },
) =>
  db.transaction(async (tx) => {
    const cond = and(
      eq(we.enabled, true),
      eq(we.direction, 'outbound'),
      eq(we.ownerBusinessId, i.ownerBusinessId),
      sql`${we.events} @> array[${i.eventType}]::text[]`,
    );
    const eps = await tx.select({ id: we.id }).from(we).where(cond).for('key share');
    if (!eps.length) return [];
    const eventId = i.eventId ?? newId('webhookEvent');
    const vals = eps.map((e) => ({
      id: newId('webhookDelivery'),
      endpointId: e.id,
      eventId,
      eventType: i.eventType,
      sourceId: i.sourceId,
      payload: i.payload,
    }));
    return (await tx.insert(wd).values(vals).onConflictDoNothing().returning({ id: wd.id })).map((r) => r.id);
  });

export const enqueueTestWebhookDelivery = (
  db: Database,
  i: { ownerBusinessId: string; endpointId: string; eventId: string; payload: string },
) =>
  db.transaction(async (tx) => {
    const cur = await C.forShare(tx, we, ...weOwn(i.endpointId, i.ownerBusinessId));
    if (!cur) return null;
    if (cur.direction !== 'outbound') fail('CONFLICT', '仅出站端点支持发送测试事件');
    if (!cur.enabled) fail('CONFLICT', 'Webhook 端点已停用，请先启用后再测试');
    const val = {
      id: newId('webhookDelivery'),
      endpointId: cur.id,
      eventId: i.eventId,
      eventType: 'webhook.test' as const,
      sourceId: i.eventId,
      payload: i.payload,
    };
    return C.mustFirst(await tx.insert(wd).values(val).returning(wdCols));
  });

export const cancelPendingRunFailedWebhooks = async (db: DbHandle, runId: string) => {
  await db
    .delete(wd)
    .where(
      and(
        eq(wd.status, 'pending'),
        eq(wd.eventType, 'run.failed'),
        eq(wd.sourceId, SH.runWebhookSourceId(runId, 'failed')),
      ),
    );
};

const claimCols = {
  ...C.pickCols(wd, 'id', 'endpointId', 'eventId', 'eventType', 'sourceId', 'payload', 'attempts'),
  endpointName: we.name,
  ...C.pickCols(we, 'url', 'secretEncrypted', 'previousSecretEncrypted', 'previousSecretExpiresAt'),
  ...C.pickCols(we, 'consecutiveFailures', 'ownerBusinessId', 'enabled'),
};

export const claimWebhookDeliveries = (db: Database, limit: number) =>
  db.transaction(async (tx) => {
    const due = or(
      and(eq(wd.status, 'pending'), sql`${wd.nextAttemptAt} <= now()`),
      and(eq(wd.status, 'delivering'), sql`${wd.updatedAt} < now() - interval '2 minutes'`),
    );
    const rows = await tx
      .select(claimCols)
      .from(wd)
      .innerJoin(we, eq(we.id, wd.endpointId))
      .where(due)
      .orderBy(asc(wd.nextAttemptAt), asc(wd.id))
      .limit(limit)
      .for('update', { of: wd, skipLocked: true });
    if (!rows.length) return [];
    const set = { status: 'delivering' as const, attempts: sql`${wd.attempts} + 1`, updatedAt: new Date() };
    const claimed = await tx
      .update(wd)
      .set(set)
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

const dMeta = (m?: DeliveryMeta) => ({
  httpStatus: m?.httpStatus ?? null,
  latencyMs: m?.latencyMs ?? null,
  responseBody: m?.responseBody ?? null,
});
const finishDelivery = async (tx: Transaction, id: string, attempts: number, set: Partial<typeof wd.$inferInsert>) =>
  C.first(
    await tx
      .update(wd)
      .set(set)
      .where(and(eq(wd.id, id), eq(wd.status, 'delivering'), eq(wd.attempts, attempts)))
      .returning({ endpointId: wd.endpointId }),
  );

export const completeWebhookDelivery = (db: Database, id: string, attempts: number, meta?: DeliveryMeta) =>
  db.transaction(async (tx) => {
    const now = new Date();
    const row = await finishDelivery(tx, id, attempts, {
      status: 'succeeded',
      deliveredAt: now,
      lastError: null,
      ...dMeta(meta),
      updatedAt: now,
    });
    if (!row) return false;
    await tx.update(we).set({ consecutiveFailures: 0, updatedAt: now }).where(eq(we.id, row.endpointId));
    return true;
  });

const [FAIL_NONE, FAIL_OK] = [
  { updated: false, autoDisabled: false },
  { updated: true, autoDisabled: false },
];

export const failWebhookDelivery = (
  db: Database,
  id: string,
  attempts: number,
  error: string,
  nextAttemptAt: Date | null,
  meta?: DeliveryMeta & { autoDisableThreshold?: number; forceDisableReason?: string; countAsFailure?: boolean },
): Promise<{
  updated: boolean;
  autoDisabled: boolean;
  endpointId?: string;
  endpointName?: string;
  ownerBusinessId?: string;
}> =>
  db.transaction(async (tx) => {
    const now = new Date();
    const set = {
      status: nextAttemptAt === null ? ('failed' as const) : ('pending' as const),
      lastError: error,
      ...(nextAttemptAt ? { nextAttemptAt } : {}),
      ...dMeta(meta),
      updatedAt: now,
    };
    const row = await finishDelivery(tx, id, attempts, set);
    if (!row) return FAIL_NONE;
    if (meta?.countAsFailure === false || (nextAttemptAt !== null && meta?.forceDisableReason === undefined))
      return FAIL_OK;
    const ep = await C.forUpd(tx, we, eq(we.id, row.endpointId));
    if (!ep) return FAIL_OK;
    const nextFails = nextAttemptAt === null ? ep.consecutiveFailures + 1 : ep.consecutiveFailures;
    const disable =
      ep.enabled &&
      (meta?.forceDisableReason !== undefined ||
        (nextAttemptAt === null && nextFails >= (meta?.autoDisableThreshold ?? 20)));
    const reason = meta?.forceDisableReason ?? `连续投递失败 ${nextFails} 次，系统已自动停用`;
    const epSet = {
      ...(nextAttemptAt === null ? { consecutiveFailures: nextFails } : {}),
      ...(disable ? { enabled: false, disabledReason: reason } : {}),
      updatedAt: now,
    };
    await tx.update(we).set(epSet).where(eq(we.id, ep.id));
    return disable
      ? {
          updated: true,
          autoDisabled: true,
          endpointId: ep.id,
          endpointName: ep.name,
          ownerBusinessId: ep.ownerBusinessId,
        }
      : FAIL_OK;
  });

export const pruneExpiredExternalRequestKeys = (db: DbHandle, now = new Date()): Promise<number> =>
  C.pruneInBatches(async (limit) =>
    C.execCount(
      await db.execute(
        sql`delete from ${erk} where ${erk.id} in (select k.id from ${erk} k where k.expires_at is not null and k.expires_at <= ${now} limit ${limit})`,
      ),
    ),
  );
