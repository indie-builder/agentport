import { fail, ORIGINAL_RUN_UNAVAILABLE_MESSAGE } from '@agentport/core';
import { ACTIVE_RUN_STATUSES, IDEMPOTENCY_CONFLICT_MESSAGE, IDEMPOTENCY_IN_PROGRESS_MESSAGE } from '@agentport/shared';
import { and, eq, gt, inArray, isNull, lte, or } from 'drizzle-orm';

import type { DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import * as C from './crud.js';

const { agentRuns: ar, externalRequestKeys: erk } = S;

export type ExternalRequest = Pick<
  typeof erk.$inferInsert,
  'sourceKind' | 'sourceId' | 'idempotencyKey' | 'requestHash'
> & {
  expiresAt?: Date | null;
};

export async function findExternalRequestRun(db: DbHandle, r: ExternalRequest) {
  const now = new Date();
  const [ex] = await db
    .select({ requestHash: erk.requestHash, runId: erk.runId, run: ar })
    .from(erk)
    .leftJoin(ar, eq(ar.id, erk.runId))
    .where(
      and(
        eq(erk.sourceKind, r.sourceKind),
        eq(erk.sourceId, r.sourceId),
        eq(erk.idempotencyKey, r.idempotencyKey),
        or(isNull(erk.expiresAt), gt(erk.expiresAt, now)),
      ),
    )
    .limit(1);
  if (!ex) return null;
  if (ex.requestHash !== r.requestHash) fail('IDEMPOTENCY_KEY_CONFLICT', IDEMPOTENCY_CONFLICT_MESSAGE);
  if (ex.runId === null) fail('IDEMPOTENCY_IN_PROGRESS', IDEMPOTENCY_IN_PROGRESS_MESSAGE);
  if (ex.run === null) fail('CONFLICT', ORIGINAL_RUN_UNAVAILABLE_MESSAGE);
  return ex.run;
}

export const TOKEN_CONCURRENCY_LIMIT_MESSAGE = '已达到该 API token 的并发运行上限，请等待现有运行完成后重试';

export const countActiveRunsByOwner = (db: DbHandle, ownerBusinessId: string): Promise<number> =>
  C.countWhere(db, ar, eq(ar.initiatedBy, ownerBusinessId), inArray(ar.status, [...ACTIVE_RUN_STATUSES]));

export async function assertOwnerConcurrencyLimit(
  tx: Transaction,
  ownerBusinessId: string,
  maxConcurrentRuns: number,
): Promise<void> {
  await C.lockConcurrentRuns(tx, ownerBusinessId);
  if ((await countActiveRunsByOwner(tx, ownerBusinessId)) >= maxConcurrentRuns) {
    fail('RATE_LIMITED', TOKEN_CONCURRENCY_LIMIT_MESSAGE, { retryable: true });
  }
}

export async function claimExternalRequestKey(tx: Transaction, req: ExternalRequest) {
  const now = new Date();
  const expiresAt = req.expiresAt !== undefined ? req.expiresAt : new Date(now.getTime() + 24 * 60 * 60 * 1000);
  await tx
    .delete(erk)
    .where(
      and(
        eq(erk.sourceKind, req.sourceKind),
        eq(erk.sourceId, req.sourceId),
        eq(erk.idempotencyKey, req.idempotencyKey),
        lte(erk.expiresAt, now),
      ),
    );
  const ins = await C.insertIgnore(tx, erk, {
    id: newId('externalRequest'),
    ...req,
    expiresAt,
  });
  if (ins) return { id: ins.id };
  const ex = await findExternalRequestRun(tx, req);
  if (!ex) fail('IDEMPOTENCY_KEY_CONFLICT', IDEMPOTENCY_CONFLICT_MESSAGE);
  return { replayedRun: ex };
}

export async function linkExternalRequestRun(tx: Transaction, externalRequestId: string, runId: string) {
  await tx.update(erk).set({ runId }).where(eq(erk.id, externalRequestId));
}
