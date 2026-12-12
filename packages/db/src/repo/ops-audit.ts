import { canonicalJson, sha256Hex } from '@agentport/core';
import { isRecord } from '@agentport/core/record';
import type { AuditActorKind, AuditStatus } from '@agentport/shared';
import { and, asc, desc, eq, getTableColumns, gt, gte, inArray, isNotNull, lt, type SQL, sql } from 'drizzle-orm';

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

export function detailValue(value: unknown): Record<string, string | null> | null {
  if (value == null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(JSON.stringify(value) ?? 'null');
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const out: Record<string, string | null> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (v === null || typeof v === 'string') out[k] = v;
    else if (typeof v === 'boolean') out[k] = String(v);
    else if (typeof v === 'number') out[k] = Number.isFinite(v) ? String(v) : null;
    else out[k] = canonicalJson(v);
  }
  return out;
}

export function chainHash(r: Omit<typeof al.$inferSelect, 'chainSeq' | 'hash' | 'detail'> & { detail?: unknown }) {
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

function buildAuditRow(event: AuditEvent, prevHash: string | null) {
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
    prevHash,
  };
  return { ...chained, hash: chainHash(chained) };
}

async function writeAuditBatchInTx(tx: Transaction, events: AuditEvent[]) {
  if (!events.length) return;
  await lockAuditChain(tx);
  const dedupeKeys = [...new Set(events.flatMap((e) => (e.dedupeKey !== undefined ? [e.dedupeKey] : [])))];
  const seenDedupe = new Set<string>(
    dedupeKeys.length > 0
      ? (await tx.select({ id: al.id }).from(al).where(inArray(al.id, dedupeKeys))).map((r) => r.id)
      : [],
  );
  const toInsert: AuditEvent[] = [];
  for (const event of events) {
    if (event.dedupeKey !== undefined) {
      if (seenDedupe.has(event.dedupeKey)) continue;
      seenDedupe.add(event.dedupeKey);
    }
    toInsert.push(event);
  }
  if (!toInsert.length) return;
  const [last] = await tx
    .select({ hash: al.hash })
    .from(al)
    .where(isNotNull(al.hash))
    .orderBy(desc(al.chainSeq))
    .limit(1);
  let prevHash = last?.hash ?? null;
  const rows = toInsert.map((event) => {
    const row = buildAuditRow(event, prevHash);
    prevHash = row.hash;
    return row;
  });
  await tx.insert(al).values(rows);
}

export async function writeAuditInTx(tx: Transaction, event: AuditEvent) {
  await writeAuditBatchInTx(tx, [event]);
}

type PendingAudit = { event: AuditEvent; resolve: () => void; reject: (err: unknown) => void };
type AuditBatcher = { queue: PendingAudit[]; scheduled: boolean; flushing: boolean };

const AUDIT_BATCH_MAX = 100;
const batchers = new WeakMap<object, AuditBatcher>();

const isTransaction = (db: DbHandle): db is Transaction =>
  'rollback' in db && typeof (db as { rollback?: unknown }).rollback === 'function';

function getBatcher(db: Database): AuditBatcher {
  let b = batchers.get(db);
  if (!b) {
    b = { queue: [], scheduled: false, flushing: false };
    batchers.set(db, b);
  }
  return b;
}

async function flushBatcher(db: Database, b: AuditBatcher) {
  b.scheduled = false;
  if (b.flushing) return;
  b.flushing = true;
  try {
    while (b.queue.length > 0) {
      const batch = b.queue.splice(0, AUDIT_BATCH_MAX);
      try {
        await db.transaction((tx) =>
          writeAuditBatchInTx(
            tx,
            batch.map((item) => item.event),
          ),
        );
        for (const item of batch) item.resolve();
      } catch (err) {
        if (batch.length === 1) {
          batch[0]?.reject(err);
        } else {
          for (const item of batch) {
            try {
              await db.transaction((tx) => writeAuditInTx(tx, item.event));
              item.resolve();
            } catch (itemErr) {
              item.reject(itemErr);
            }
          }
        }
      }
    }
  } finally {
    b.flushing = false;
    if (b.queue.length > 0 && !b.scheduled) {
      b.scheduled = true;
      queueMicrotask(() => {
        void flushBatcher(db, b);
      });
    }
  }
}

function enqueueAudit(db: Database, event: AuditEvent): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const b = getBatcher(db);
    b.queue.push({ event, resolve, reject });
    if (!b.scheduled && !b.flushing) {
      b.scheduled = true;
      queueMicrotask(() => {
        void flushBatcher(db, b);
      });
    }
  });
}

export async function writeAudit(
  db: DbHandle,
  logger: { warn: (obj: object, msg: string) => void },
  event: AuditEvent,
) {
  try {
    if (isTransaction(db)) await db.transaction((tx) => writeAuditInTx(tx, event));
    else await enqueueAudit(db, event);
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
