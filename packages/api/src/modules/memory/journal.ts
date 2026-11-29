import { constants } from 'node:fs';
import { chmod, lstat, open, readdir, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { fail, notFound, sha256Hex } from '@agentport/core';
import { type Database, type DbHandle, repo } from '@agentport/db';
import {
  hasErrorCode,
  INDEX_FILE_NAME,
  MEMORY_REVIEW_NOT_FOUND_MESSAGE,
  MEMORY_REVIEW_REJECTED_MESSAGE,
  MEMORY_VERSION_NOT_FOUND_MESSAGE,
  type MemoryContentSnapshot,
  type MemoryReviewTarget,
  memoryContentSnapshotSchema,
  memoryFileNameSchema,
  memoryReviewAfter,
  memoryReviewProposalSchema,
  memoryReviewTargetSchema,
} from '@agentport/shared';
import { z } from 'zod';
import {
  deleteMemoryFile,
  readMemoryFile,
  readMemoryFileBytes,
  restoreMemoryFile,
  withMemoryJournalDir,
  writeMemoryFile,
} from './memory-files.js';

export type AgentMemoryTarget = Extract<MemoryReviewTarget, { kind: 'agent_memory' }>;
export interface MemoryWriteLogger {
  warn(obj: unknown, msg?: string): void;
}

const MAX_JOURNAL_BYTES = 512 * 1024;
const operationIdPattern = /^[A-Za-z0-9_-]{1,128}$/;
const sha256Pattern = /^[a-f0-9]{64}$/;
const INVALID_REVIEW_RECORD_MESSAGE = '记忆审核记录非法，无法恢复到账本';
const UNFINISHED_MEMORY_WRITE_MESSAGE = '存在未完成的记忆写入，请先重试原操作或重新生成';

const journalSchema = z
  .object({
    operation: z.enum(['review', 'rollback', 'manual']),
    operationId: z.string().regex(operationIdPattern),
    businessId: z.string().min(1),
    target: z
      .object({
        kind: z.literal('agent_memory'),
        agentId: z.string().min(1),
        name: memoryFileNameSchema,
      })
      .strict(),
    files: z
      .array(
        z
          .object({
            name: memoryFileNameSchema,
            beforeSha256: z.string().regex(sha256Pattern).nullable(),
            afterSha256: z.string().regex(sha256Pattern).nullable(),
            beforeBase64: z.string().nullable(),
          })
          .strict(),
      )
      .min(1)
      .max(2),
  })
  .strict();

export type MemoryJournalEntry = z.infer<typeof journalSchema>;

export async function requireAgentSlug(db: Database, agentId: string): Promise<string> {
  return (await repo.agents.findAgentSlug(db, agentId)) ?? notFound('agent');
}

export async function recordMemoryChange(
  db: DbHandle,
  insert: Parameters<typeof repo.memoryChanges.insert>[1],
): Promise<repo.memoryChanges.MemoryChangeRow> {
  const change = await repo.memoryChanges.insert(db, insert);
  if (
    change.sourceReviewRunId &&
    !(await repo.memoryReviews.updateDecisionIfPending(
      db,
      change.sourceReviewRunId,
      'applied',
      change.id,
    ))
  ) {
    throw new Error('review decision changed under memory lock');
  }
  return change;
}

const bufferSha256 = (c: Buffer | null) => (c === null ? null : sha256Hex(c));
export const fileContent = (
  target: AgentMemoryTarget,
  snapshot: MemoryContentSnapshot,
  name: string,
) => (name === target.name ? snapshot.content : (snapshot.index?.content ?? null));
const contentBytes = (c: string | null) => (c === null ? null : Buffer.from(c, 'utf8'));
const journalName = (id: string) =>
  operationIdPattern.test(id) ? `${id}.json` : fail('INVALID_INPUT', '记忆写入操作 ID 非法');
const corrupt = (file: string) => new Error(`Memory write journal is invalid: ${file}`);

async function readJournalFile(dir: string, operationId: string): Promise<MemoryJournalEntry> {
  const file = join(dir, journalName(operationId));
  const info = await lstat(file);
  if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_JOURNAL_BYTES) throw corrupt(file);
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let text: string;
  try {
    text = await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw corrupt(file);
  }
  const entry = journalSchema.safeParse(parsed);
  if (!entry.success || entry.data.operationId !== operationId) throw corrupt(file);
  return entry.data;
}

async function listMemoryJournals(
  workspacesDir: string,
  slug: string,
): Promise<MemoryJournalEntry[]> {
  try {
    return await withMemoryJournalDir(workspacesDir, slug, false, async (dir) => {
      const entries: MemoryJournalEntry[] = [];
      for (const name of await readdir(dir)) {
        if (!name.endsWith('.json')) continue;
        const operationId = name.slice(0, -5);
        if (operationIdPattern.test(operationId))
          entries.push(await readJournalFile(dir, operationId));
      }
      return entries;
    });
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) return [];
    throw error;
  }
}

const journalMatchesTarget = (e: MemoryJournalEntry, t: AgentMemoryTarget) =>
  e.target.agentId === t.agentId && e.target.name === t.name;

async function writeMemoryJournal(
  workspacesDir: string,
  slug: string,
  entry: MemoryJournalEntry,
): Promise<void> {
  journalSchema.parse(entry);
  if (Buffer.byteLength(JSON.stringify(entry), 'utf8') > MAX_JOURNAL_BYTES)
    throw new Error('memory write journal exceeds its size limit');
  const name = journalName(entry.operationId);
  await withMemoryJournalDir(workspacesDir, slug, true, async (dir) => {
    await chmod(dir, 0o700);
    const temp = join(dir, `.${name}.${crypto.randomUUID()}.tmp`);
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(
        temp,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
      await handle.writeFile(JSON.stringify(entry), 'utf8');
      await handle.close();
      handle = undefined;
      await rename(temp, join(dir, name));
    } finally {
      await handle?.close().catch(() => undefined);
      await unlink(temp).catch(() => undefined);
    }
  });
}

async function deleteMemoryJournal(
  workspacesDir: string,
  slug: string,
  operationId: string,
  quietLogger?: MemoryWriteLogger | 'quiet',
) {
  const name = journalName(operationId);
  try {
    await withMemoryJournalDir(workspacesDir, slug, false, async (dir) => {
      try {
        await unlink(join(dir, name));
      } catch (error) {
        if (!hasErrorCode(error, 'ENOENT')) throw error;
      }
    });
  } catch (error) {
    if (quietLogger !== undefined) {
      if (typeof quietLogger === 'object')
        quietLogger.warn({ err: error }, 'failed to remove memory write journal');
      return;
    }
    if (!hasErrorCode(error, 'ENOENT')) throw error;
  }
}

async function currentFileHashes(workspacesDir: string, slug: string, entry: MemoryJournalEntry) {
  return new Map(
    await Promise.all(
      entry.files.map(
        async (f) =>
          [f.name, bufferSha256(await readMemoryFileBytes(workspacesDir, slug, f.name))] as const,
      ),
    ),
  );
}

async function restoreJournalFiles(
  workspacesDir: string,
  slug: string,
  entry: MemoryJournalEntry,
): Promise<void> {
  for (const f of entry.files) {
    const bytes = f.beforeBase64 === null ? null : Buffer.from(f.beforeBase64, 'base64');
    if (bytes === null) await deleteMemoryFile(workspacesDir, slug, f.name);
    else await restoreMemoryFile(workspacesDir, slug, f.name, bytes);
  }
  const restored = await currentFileHashes(workspacesDir, slug, entry);
  for (const f of entry.files) {
    if ((restored.get(f.name) ?? null) !== f.beforeSha256)
      throw new Error('memory write journal restore did not restore the baseline bytes');
  }
}

export async function commitWithMemoryJournal<R>(options: {
  workspacesDir: string;
  slug: string;
  operation: MemoryJournalEntry['operation'];
  operationId: string;
  businessId: string;
  target: AgentMemoryTarget;
  ordered: string[];
  after: MemoryContentSnapshot;
  logger?: MemoryWriteLogger;
  commit: () => Promise<R>;
}): Promise<R> {
  const { workspacesDir, slug, operation, operationId, target, ordered, after, logger } = options;
  const entry: MemoryJournalEntry = {
    operation,
    operationId,
    businessId: options.businessId,
    target,
    files: await Promise.all(
      ordered.map(async (name) => {
        const beforeBytes = await readMemoryFileBytes(workspacesDir, slug, name);
        return {
          name,
          beforeSha256: bufferSha256(beforeBytes),
          afterSha256: bufferSha256(contentBytes(fileContent(target, after, name))),
          beforeBase64: beforeBytes?.toString('base64') ?? null,
        };
      }),
    ),
  };
  await writeMemoryJournal(workspacesDir, slug, entry);
  try {
    for (const name of ordered) {
      const content = fileContent(target, after, name);
      if (content === null) await deleteMemoryFile(workspacesDir, slug, name);
      else await writeMemoryFile(workspacesDir, slug, name, content);
    }
    const result = await options.commit();
    await deleteMemoryJournal(workspacesDir, slug, operationId, logger ?? 'quiet');
    return result;
  } catch (error) {
    try {
      await restoreJournalFiles(workspacesDir, slug, entry);
      await deleteMemoryJournal(workspacesDir, slug, operationId, logger ?? 'quiet');
    } catch (restoreError) {
      throw new AggregateError(
        [error, restoreError],
        'memory write failed and the original files could not be restored; journal kept',
      );
    }
    throw error;
  }
}

function assertAgentMemoryTarget(raw: unknown, invalidMessage: string): AgentMemoryTarget {
  const parsed = memoryReviewTargetSchema.safeParse(raw);
  if (!parsed.success || parsed.data.kind !== 'agent_memory') fail('INVALID_INPUT', invalidMessage);
  return parsed.data;
}

export async function discardReviewWriteJournal(
  db: Database,
  workspacesDir: string,
  review: { runId: string; target: MemoryReviewTarget },
  logger?: MemoryWriteLogger,
): Promise<void> {
  if (review.target.kind !== 'agent_memory') return;
  try {
    await deleteMemoryJournal(
      workspacesDir,
      await requireAgentSlug(db, review.target.agentId),
      review.runId,
    );
  } catch (error) {
    logger?.warn({ err: error }, 'failed to remove settled memory write journal');
  }
}

function journalState(entry: MemoryJournalEntry, hashes: Map<string, string | null>) {
  let [before, after] = [0, 0];
  for (const f of entry.files) {
    const hash = hashes.get(f.name) ?? null;
    if (hash === f.beforeSha256) before += 1;
    else if (hash === f.afterSha256) after += 1;
    else return 'conflict' as const;
  }
  return before === entry.files.length
    ? ('all-before' as const)
    : after === entry.files.length
      ? ('all-after' as const)
      : ('mixed' as const);
}

function assertJournalMatchesSnapshot(
  entry: MemoryJournalEntry,
  target: AgentMemoryTarget,
  snapshot: MemoryContentSnapshot,
  side: 'before' | 'after',
) {
  for (const f of entry.files) {
    const expected = bufferSha256(contentBytes(fileContent(target, snapshot, f.name)));
    if (expected !== (side === 'before' ? f.beforeSha256 : f.afterSha256)) {
      throw new Error(`memory write journal does not match the ${side} snapshot`);
    }
  }
}

async function finalizeJournalEntry(
  db: Database,
  workspacesDir: string,
  slug: string,
  entry: MemoryJournalEntry,
): Promise<repo.memoryChanges.MemoryChangeRow> {
  const commit = (input: Parameters<typeof recordMemoryChange>[1]) =>
    db.transaction((tx: DbHandle) => recordMemoryChange(tx, input));

  if (entry.operation === 'review') {
    const review = await repo.memoryReviews.find(db, entry.operationId);
    if (!review) fail('NOT_FOUND', MEMORY_REVIEW_NOT_FOUND_MESSAGE);
    const agentTarget = assertAgentMemoryTarget(review.target, INVALID_REVIEW_RECORD_MESSAGE);
    const before = memoryContentSnapshotSchema.safeParse(review.before);
    const proposal = memoryReviewProposalSchema.safeParse(review.proposal);
    if (!before.success || !proposal.success) fail('INVALID_INPUT', INVALID_REVIEW_RECORD_MESSAGE);
    if (!journalMatchesTarget(entry, agentTarget))
      throw new Error('memory write journal target does not match the review');
    if (review.decision === 'rejected') fail('CONFLICT', MEMORY_REVIEW_REJECTED_MESSAGE);
    if (review.decision === 'applied') {
      const existing = review.appliedChangeId
        ? await repo.memoryChanges.find(db, review.appliedChangeId)
        : null;
      return (
        existing ??
        (() => {
          throw new Error('applied memory review has no change row');
        })()
      );
    }
    const after = memoryReviewAfter(agentTarget, before.data, proposal.data.proposedContent);
    assertJournalMatchesSnapshot(entry, agentTarget, before.data, 'before');
    assertJournalMatchesSnapshot(entry, agentTarget, after, 'after');
    return commit({
      businessId: review.businessId,
      agentId: agentTarget.agentId,
      target: agentTarget,
      before: before.data,
      after,
      sourceReviewRunId: review.runId,
      reversesChangeId: null,
    });
  }

  if (entry.operation === 'rollback') {
    const existing = await repo.memoryChanges.findByReverses(db, entry.operationId);
    if (existing) return existing;
    const change = await repo.memoryChanges.find(db, entry.operationId);
    if (!change) fail('NOT_FOUND', MEMORY_VERSION_NOT_FOUND_MESSAGE);
    const agentTarget = assertAgentMemoryTarget(change.target, '记忆版本的目标非法，无法恢复');
    if (!journalMatchesTarget(entry, agentTarget))
      throw new Error('memory write journal target does not match the rolled back change');
    assertJournalMatchesSnapshot(entry, agentTarget, change.before, 'after');
    return commit({
      businessId: change.businessId,
      agentId: agentTarget.agentId,
      target: agentTarget,
      before: change.after,
      after: change.before,
      sourceReviewRunId: null,
      reversesChangeId: change.id,
    });
  }

  const existing = await repo.memoryChanges.find(db, entry.operationId);
  if (existing) return existing;
  const target: AgentMemoryTarget = entry.target;
  const targetFile = entry.files.find((f) => f.name === target.name);
  const afterContent = (await readMemoryFile(workspacesDir, slug, target.name))?.content ?? null;
  const beforeContent =
    targetFile?.beforeBase64 != null
      ? Buffer.from(targetFile.beforeBase64, 'base64').toString('utf8')
      : targetFile
        ? null
        : afterContent;
  const isIndex = target.name === INDEX_FILE_NAME;
  const indexFile = isIndex ? undefined : entry.files.find((f) => f.name === INDEX_FILE_NAME);
  const afterIndex = isIndex
    ? null
    : ((await readMemoryFile(workspacesDir, slug, INDEX_FILE_NAME))?.content ?? null);
  const beforeIndex = isIndex
    ? null
    : indexFile?.beforeBase64 != null
      ? Buffer.from(indexFile.beforeBase64, 'base64').toString('utf8')
      : indexFile
        ? null
        : afterIndex;
  const snap = (content: string | null, idx: string | null): MemoryContentSnapshot => ({
    content,
    globs: null,
    index: isIndex ? null : { content: idx },
  });
  const [before, after] = [snap(beforeContent, beforeIndex), snap(afterContent, afterIndex)];
  assertJournalMatchesSnapshot(entry, target, before, 'before');
  assertJournalMatchesSnapshot(entry, target, after, 'after');
  return repo.memoryChanges.insert(db, {
    id: entry.operationId,
    businessId: entry.businessId,
    agentId: target.agentId,
    target,
    before,
    after,
  });
}

async function settledJournal(
  db: Database,
  entry: MemoryJournalEntry,
): Promise<{ change: repo.memoryChanges.MemoryChangeRow | null } | null> {
  if (entry.operation === 'manual') {
    const change = await repo.memoryChanges.find(db, entry.operationId);
    return change ? { change } : null;
  }
  if (entry.operation === 'rollback') {
    const change = await repo.memoryChanges.findByReverses(db, entry.operationId);
    return change ? { change } : null;
  }
  const review = await repo.memoryReviews.find(db, entry.operationId);
  if (!review || review.decision === 'pending') return null;
  if (review.decision === 'rejected') return { change: null };
  const change = review.appliedChangeId
    ? await repo.memoryChanges.find(db, review.appliedChangeId)
    : null;
  return change ? { change } : null;
}

export async function resolveJournalsForWrite(
  db: Database,
  workspacesDir: string,
  slug: string,
  operation: MemoryJournalEntry['operation'],
  ownOperationId: string | undefined,
  logger?: MemoryWriteLogger,
): Promise<repo.memoryChanges.MemoryChangeRow | null> {
  let resolved: repo.memoryChanges.MemoryChangeRow | null = null;
  for (const entry of await listMemoryJournals(workspacesDir, slug)) {
    const own =
      ownOperationId !== undefined &&
      entry.operationId === ownOperationId &&
      entry.operation === operation;
    const settled = await settledJournal(db, entry);
    if (settled) {
      await deleteMemoryJournal(workspacesDir, slug, entry.operationId, logger ?? 'quiet');
      if (own && settled.change) resolved = settled.change;
      continue;
    }
    const state = journalState(entry, await currentFileHashes(workspacesDir, slug, entry));
    if (state === 'conflict')
      fail('CONFLICT', '目标记忆文件已被修改，存在未完成的写入，请重新生成或重试原操作');
    if (
      !own &&
      state !== 'all-before' &&
      !(operation === 'manual' && entry.operation === 'manual')
    ) {
      fail('CONFLICT', UNFINISHED_MEMORY_WRITE_MESSAGE);
    }
    if (state === 'all-before') {
      await deleteMemoryJournal(workspacesDir, slug, entry.operationId);
      continue;
    }
    if (state === 'mixed') {
      try {
        await restoreJournalFiles(workspacesDir, slug, entry);
      } catch (error) {
        logger?.warn({ err: error }, 'failed to restore a partially written memory journal');
        throw error;
      }
      await deleteMemoryJournal(workspacesDir, slug, entry.operationId);
      continue;
    }
    const change = await finalizeJournalEntry(db, workspacesDir, slug, entry);
    await deleteMemoryJournal(workspacesDir, slug, entry.operationId, logger ?? 'quiet');
    if (own) resolved = change;
  }
  return resolved;
}

export async function assertNoPendingReviewWrite(
  db: Database,
  workspacesDir: string,
  review: { runId: string; target: MemoryReviewTarget; businessId: string },
): Promise<void> {
  const target = review.target;
  if (target.kind !== 'agent_memory') return;
  const slug = await requireAgentSlug(db, target.agentId);
  for (const entry of await listMemoryJournals(workspacesDir, slug)) {
    if (await settledJournal(db, entry)) {
      await deleteMemoryJournal(workspacesDir, slug, entry.operationId, 'quiet');
      continue;
    }
    if (entry.operationId !== review.runId || !journalMatchesTarget(entry, target))
      fail('CONFLICT', UNFINISHED_MEMORY_WRITE_MESSAGE);
    if (journalState(entry, await currentFileHashes(workspacesDir, slug, entry)) !== 'all-before') {
      fail('CONFLICT', '目标写入未完成，请先重试采用或重新生成');
    }
    await deleteMemoryJournal(workspacesDir, slug, review.runId);
  }
}
