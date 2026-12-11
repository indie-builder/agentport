import { canonicalJson, sha256Hex } from '@agentport/core';
import { isRecord } from '@agentport/core/record';
import type { AuditActorKind, AuditStatus } from '@agentport/shared';
import { and, asc, desc, eq, getTableColumns, gt, gte, isNotNull, lt, type SQL, sql } from 'drizzle-orm';

import type { Database, DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import * as C from './crud.js';
import { likePrefix } from './like.js';

const { auditLog: al } = S;
const { keysetBound, keysetPage, lockAuditChain } = C;

export type AuditEvent = {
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
};

export type AuditQuery = {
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
};

export type AuditEntry = typeof al.$inferSelect & { detailType: string | null };

function digest(input: unknown): string | null {
  if (input == null) return null;
  try {
    const s = JSON.stringify(input);
    return s === undefined ? null : sha256Hex(s).slice(0, 32);
  } catch {
    return null;
  }
}

function detailValue(value: unknown): Record<string, string | null> | null {
  if (value == null) return null;
  const parsed: unknown = JSON.parse(JSON.stringify(value) ?? 'null');
  return isRecord(parsed) && Object.values(parsed).every((v) => typeof v === 'string' || v === null)
    ? (parsed as Record<string, string | null>)
    : null;
}

function chainHash(r: Omit<typeof al.$inferSelect, 'chainSeq' | 'hash' | 'detail'> & { detail?: unknown }) {
  const base = [
    r.prevHash,
    r.id,
    r.actor,
    r.actorKind,
    r.subjectBusinessId,
    r.action,
    r.target,
    r.inputDigest,
    r.status,
    r.durationMs,
    r.requestId,
    r.createdAt.toISOString(),
  ];
  return sha256Hex(JSON.stringify(r.detail == null ? base : [2, ...base, canonicalJson(r.detail)]));
}

export async function writeAuditInTx(tx: Transaction, event: AuditEvent) {
  await lockAuditChain(tx);
  const [last] = await tx
    .select({ hash: al.hash })
    .from(al)
    .where(isNotNull(al.hash))
    .orderBy(desc(al.chainSeq))
    .limit(1);
  const chained = {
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
    prevHash: last?.hash ?? null,
  };
  const q = tx.insert(al).values({ ...chained, hash: chainHash(chained) });
  await (event.dedupeKey ? q.onConflictDoNothing() : q);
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

const auditCols = { ...getTableColumns(al), detailType: sql<string | null>`jsonb_typeof(${al.detail})` };
const clampLimit = (n: number | undefined, def: number, max: number) => Math.min(Math.max(n ?? def, 1), max);

const findSeqAnchor = (db: Database, seq: number, extra: SQL[]) =>
  db
    .select({ id: al.id, hash: al.hash })
    .from(al)
    .where(and(...extra, eq(al.chainSeq, seq)))
    .orderBy(asc(al.id))
    .limit(1);

export async function verifyAuditChain(db: Database, opts: { afterSeq?: number; limit?: number } = {}) {
  const limit = clampLimit(opts.limit, 1000, 5000);
  const afterSeq = opts.afterSeq != null && opts.afterSeq > 0 ? opts.afterSeq : 0;
  let expectedPrev: string | null = null;
  let bound = gt(al.chainSeq, afterSeq);
  if (afterSeq > 0) {
    const [cur] = await findSeqAnchor(db, afterSeq, [isNotNull(al.hash)]);
    if (!cur?.hash) return { ok: false, checked: 0, brokenSeq: String(afterSeq), nextAfterSeq: null, complete: false };
    expectedPrev = cur.hash;
    bound = keysetBound(al, cur.id, al.chainSeq, 'asc');
  }
  const rows = await db
    .select(auditCols)
    .from(al)
    .where(and(isNotNull(al.hash), bound))
    .orderBy(asc(al.chainSeq), asc(al.id))
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  let checked = 0;
  for (const r of page) {
    const detail = r.detailType === 'object' ? r.detail : null;
    if (
      (r.detailType !== null && r.detailType !== 'object') ||
      r.prevHash !== expectedPrev ||
      r.hash !== chainHash({ ...r, detail })
    )
      return { ok: false, checked, brokenSeq: String(r.chainSeq), nextAfterSeq: null, complete: false };
    expectedPrev = r.hash;
    checked += 1;
  }
  const hasMore = rows.length > limit;
  return {
    ok: true,
    checked,
    brokenSeq: null,
    nextAfterSeq: hasMore ? (page.at(-1)?.chainSeq ?? null) : null,
    complete: !hasMore,
  };
}

const auditFilters = (q: AuditQuery): SQL[] =>
  [
    q.action ? likePrefix(al.action, q.action) : undefined,
    C.optEq(al.status, q.status),
    C.optEq(al.target, q.target),
    C.optEq(al.actor, q.actor),
    C.optEq(al.actorKind, q.actorKind),
    q.since ? gte(al.createdAt, q.since) : undefined,
    q.before ? lt(al.createdAt, q.before) : undefined,
  ].filter((c): c is SQL => c !== undefined);

export const listAuditPage = (db: Database, query: AuditQuery = {}) =>
  keysetPage(db, {
    table: al,
    cursor: query.beforeId,
    limit: clampLimit(query.limit, 100, 1001),
    where: auditFilters(query),
    load: ({ where, limit }) =>
      db.select(auditCols).from(al).where(where).orderBy(desc(al.createdAt), desc(al.id)).limit(limit),
  });

export async function listAudit(
  db: Database,
  query?: AuditQuery & { beforeId?: never; afterSeq?: never },
): Promise<AuditEntry[]>;
export async function listAudit(db: Database, query: AuditQuery): Promise<AuditEntry[] | null>;
export async function listAudit(db: Database, query: AuditQuery = {}): Promise<AuditEntry[] | null> {
  if (query.beforeId !== undefined) return (await listAuditPage(db, query))?.items ?? null;
  const filters = auditFilters(query);
  if (query.afterSeq !== undefined && query.afterSeq > 0) {
    const [anchor] = await findSeqAnchor(db, query.afterSeq, filters);
    if (!anchor) return null;
    filters.push(keysetBound(al, anchor.id, al.chainSeq, 'asc'));
  }
  return db
    .select(auditCols)
    .from(al)
    .where(and(...filters))
    .orderBy(...(query.order === 'asc' ? [asc(al.chainSeq), asc(al.id)] : [desc(al.createdAt), desc(al.id)]))
    .limit(clampLimit(query.limit, 100, 1001));
}

export const audit = { writeAudit, writeAuditInTx, verifyAuditChain, listAuditPage, listAudit };
