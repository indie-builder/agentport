import { canonicalJson, sha256Hex } from '@agentport/core';
import type { AuditActorKind, AuditStatus } from '@agentport/shared';
import { and, asc, desc, eq, gt, gte, isNotNull, lt, type SQL, sql } from 'drizzle-orm';
import type { Database, DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import { auditLog } from '../schema.js';
import { defined, whereAll } from './crud.js';
import { likePrefix } from './like.js';
import { lockAuditChain } from './locks.js';
import { keysetBound, keysetPage } from './pagination.js';

interface AuditEvent {
  actor?: string;
  actorKind?: AuditActorKind;
  subjectBusinessId?: string;
  action: string;
  target?: string;
  input?: unknown;
  detail?: unknown;
  status: AuditStatus;
  durationMs?: number;
  requestId?: string;
  dedupeKey?: string;
}

export interface AuditQuery {
  action?: string;
  status?: AuditStatus;
  target?: string;
  actor?: string;
  actorKind?: AuditActorKind;
  since?: Date;
  limit?: number;
  before?: Date;
  beforeId?: string;
  afterSeq?: number;
  order?: 'asc' | 'desc';
}

export interface AuditEntry {
  id: string;
  actor: string;
  actorKind: AuditActorKind;
  subjectBusinessId: string | null;
  action: string;
  target: string | null;
  status: string;
  durationMs: number | null;
  requestId: string | null;
  inputDigest: string | null;
  detail: Record<string, string | null> | null;
  detailType: string | null;
  createdAt: Date;
  chainSeq: number;
  prevHash: string | null;
  hash: string | null;
}

function digest(input: unknown) {
  if (input === undefined || input === null) return null;
  try {
    const encoded = JSON.stringify(input);
    return encoded === undefined ? null : sha256Hex(encoded).slice(0, 32);
  } catch {
    return null;
  }
}

function detailValue(value: unknown): Record<string, string | null> | null {
  if (value === null || value === undefined) return null;
  const parsed: unknown = JSON.parse(JSON.stringify(value) ?? 'null');
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  return Object.values(parsed).every((e) => typeof e === 'string' || e === null)
    ? (parsed as Record<string, string | null>)
    : null;
}

function chainHash(row: {
  prevHash: string | null;
  id: string;
  actor: string;
  actorKind: string;
  subjectBusinessId: string | null;
  action: string;
  target: string | null;
  inputDigest: string | null;
  status: string;
  durationMs: number | null;
  requestId: string | null;
  createdAt: Date;
  detail?: unknown;
}) {
  const base = [
    row.prevHash,
    row.id,
    row.actor,
    row.actorKind,
    row.subjectBusinessId,
    row.action,
    row.target,
    row.inputDigest,
    row.status,
    row.durationMs,
    row.requestId,
    row.createdAt.toISOString(),
  ];
  return sha256Hex(
    JSON.stringify(row.detail == null ? base : [2, ...base, canonicalJson(row.detail)]),
  );
}

export async function writeAuditInTx(tx: Transaction, event: AuditEvent) {
  const row = {
    id: event.dedupeKey ?? newId('audit'),
    actor: event.actor ?? 'system',
    actorKind: event.actorKind ?? (event.actor && event.actor !== 'system' ? 'user' : 'service'),
    subjectBusinessId: event.subjectBusinessId ?? null,
    action: event.action,
    target: event.target ?? null,
    inputDigest: digest(event.input),
    detail: detailValue(event.detail),
    status: event.status,
    durationMs: event.durationMs ?? null,
    requestId: event.requestId ?? null,
    createdAt: new Date(),
  };
  await lockAuditChain(tx);
  const [last] = await tx
    .select({ hash: auditLog.hash })
    .from(auditLog)
    .where(isNotNull(auditLog.hash))
    .orderBy(desc(auditLog.chainSeq))
    .limit(1);
  const chained = { ...row, prevHash: last?.hash ?? null };
  const values = { ...chained, hash: chainHash(chained) };
  await (event.dedupeKey
    ? tx.insert(auditLog).values(values).onConflictDoNothing()
    : tx.insert(auditLog).values(values));
}

export async function writeAudit(
  db: DbHandle,
  logger: { warn: (obj: object, msg: string) => void },
  event: AuditEvent,
) {
  try {
    await db.transaction((tx) => writeAuditInTx(tx, event));
  } catch (err) {
    logger.warn({ err, action: event.action }, 'audit write failed');
  }
}

const columns = {
  id: auditLog.id,
  actor: auditLog.actor,
  actorKind: auditLog.actorKind,
  subjectBusinessId: auditLog.subjectBusinessId,
  action: auditLog.action,
  target: auditLog.target,
  status: auditLog.status,
  durationMs: auditLog.durationMs,
  requestId: auditLog.requestId,
  inputDigest: auditLog.inputDigest,
  detail: auditLog.detail,
  detailType: sql<string | null>`jsonb_typeof(${auditLog.detail})`,
  createdAt: auditLog.createdAt,
  chainSeq: auditLog.chainSeq,
  prevHash: auditLog.prevHash,
  hash: auditLog.hash,
};

export async function verifyAuditChain(
  db: Database,
  opts: { afterSeq?: number; limit?: number } = {},
) {
  const limit = Math.min(Math.max(opts.limit ?? 1000, 1), 5000);
  const afterSeq = opts.afterSeq != null && opts.afterSeq > 0 ? opts.afterSeq : 0;
  let expectedPrev: string | null = null;
  let bound = gt(auditLog.chainSeq, afterSeq);
  if (afterSeq > 0) {
    const [cursor] = await db
      .select({ id: auditLog.id, hash: auditLog.hash })
      .from(auditLog)
      .where(and(eq(auditLog.chainSeq, afterSeq), isNotNull(auditLog.hash)))
      .orderBy(asc(auditLog.id))
      .limit(1);
    if (!cursor || cursor.hash === null)
      return {
        ok: false,
        checked: 0,
        brokenSeq: String(afterSeq),
        nextAfterSeq: null,
        complete: false,
      };
    expectedPrev = cursor.hash;
    bound = keysetBound(auditLog, cursor.id, auditLog.chainSeq, 'asc');
  }
  const rows = await db
    .select(columns)
    .from(auditLog)
    .where(and(isNotNull(auditLog.hash), bound))
    .orderBy(asc(auditLog.chainSeq), asc(auditLog.id))
    .limit(limit + 1);
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  let checked = 0;
  for (const row of page) {
    const detailOk = row.detailType === null || row.detailType === 'object';
    const d = row.detailType === 'object' ? row.detail : null;
    if (!detailOk || row.prevHash !== expectedPrev || row.hash !== chainHash({ ...row, detail: d }))
      return {
        ok: false,
        checked,
        brokenSeq: String(row.chainSeq),
        nextAfterSeq: null,
        complete: false,
      };
    expectedPrev = row.hash;
    checked += 1;
  }
  const last = page.at(-1);
  return {
    ok: true,
    checked,
    brokenSeq: null,
    nextAfterSeq: hasMore && last ? last.chainSeq : null,
    complete: !hasMore,
  };
}

const auditFilters = (query: AuditQuery): (SQL | undefined)[] => [
  query.action ? likePrefix(auditLog.action, query.action) : undefined,
  query.status ? eq(auditLog.status, query.status) : undefined,
  query.target ? eq(auditLog.target, query.target) : undefined,
  query.actor ? eq(auditLog.actor, query.actor) : undefined,
  query.actorKind ? eq(auditLog.actorKind, query.actorKind) : undefined,
  defined(query.since, (since) => gte(auditLog.createdAt, since)),
  defined(query.before, (before) => lt(auditLog.createdAt, before)),
];

export const listAuditPage = (db: Database, query: AuditQuery = {}) =>
  keysetPage(db, {
    table: auditLog,
    cursor: query.beforeId,
    limit: Math.min(Math.max(query.limit ?? 100, 1), 1001),
    where: auditFilters(query),
    load: ({ where, limit }) =>
      db
        .select(columns)
        .from(auditLog)
        .where(where)
        .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
        .limit(limit),
  });

export async function listAudit(
  db: Database,
  query?: AuditQuery & { beforeId?: never; afterSeq?: never },
): Promise<AuditEntry[]>;
export async function listAudit(db: Database, query: AuditQuery): Promise<AuditEntry[] | null>;
export async function listAudit(
  db: Database,
  query: AuditQuery = {},
): Promise<AuditEntry[] | null> {
  if (query.beforeId !== undefined) return (await listAuditPage(db, query))?.items ?? null;
  const filters = auditFilters(query);
  if (query.afterSeq !== undefined && query.afterSeq > 0) {
    const [anchor] = await db
      .select({ id: auditLog.id })
      .from(auditLog)
      .where(whereAll(...filters, eq(auditLog.chainSeq, query.afterSeq)))
      .orderBy(asc(auditLog.id))
      .limit(1);
    if (!anchor) return null;
    filters.push(keysetBound(auditLog, anchor.id, auditLog.chainSeq, 'asc'));
  }
  return db
    .select(columns)
    .from(auditLog)
    .where(whereAll(...filters))
    .orderBy(
      ...(query.order === 'asc'
        ? [asc(auditLog.chainSeq), asc(auditLog.id)]
        : [desc(auditLog.createdAt), desc(auditLog.id)]),
    )
    .limit(Math.min(Math.max(query.limit ?? 100, 1), 1001));
}
