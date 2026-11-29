import { fail, notFound } from '@agentport/core';
import { type Database, type DbHandle, repo } from '@agentport/db';
import {
  INDEX_FILE_NAME,
  MEMORY_REVIEW_NOT_FOUND_MESSAGE,
  MEMORY_REVIEW_REJECTED_MESSAGE,
  MEMORY_VERSION_NOT_FOUND_MESSAGE,
  type MemoryContentSnapshot,
  type MemoryReviewTarget,
  memoryContentSnapshotSchema,
  memoryReviewAfter,
  memoryReviewProposalSchema,
  memoryReviewTargetSchema,
} from '@agentport/shared';
import {
  bufferSha256,
  contentBytes,
  currentFileHashes,
  deleteMemoryJournal,
  discardJournalQuietly,
  fileContent,
  journalMatchesTarget,
  listMemoryJournals,
  type MemoryJournalEntry,
  type MemoryWriteLogger,
  restoreJournalFiles,
} from './journal.js';
import { type AgentMemoryTarget, recordMemoryChange } from './ledger.js';
import { readMemoryFile } from './memory-files.js';

const INVALID_REVIEW_RECORD_MESSAGE = '记忆审核记录非法，无法恢复到账本';
const UNFINISHED_MEMORY_WRITE_MESSAGE = '存在未完成的记忆写入，请先重试原操作或重新生成';

export async function requireAgentSlug(db: Database, agentId: string): Promise<string> {
  const slug = await repo.agents.findAgentSlug(db, agentId);
  if (slug === null) notFound('agent');
  return slug;
}

function decodeBase64(value: string | null): string | null {
  return value === null ? null : Buffer.from(value, 'base64').toString('utf8');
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

type JournalState = 'all-before' | 'all-after' | 'mixed' | 'conflict';

function journalState(entry: MemoryJournalEntry, hashes: Map<string, string | null>): JournalState {
  let before = 0;
  let after = 0;
  for (const file of entry.files) {
    const hash = hashes.get(file.name) ?? null;
    if (hash === file.beforeSha256) before += 1;
    else if (hash === file.afterSha256) after += 1;
    else return 'conflict';
  }
  if (before === entry.files.length) return 'all-before';
  if (after === entry.files.length) return 'all-after';
  return 'mixed';
}

function assertJournalMatchesSnapshot(
  entry: MemoryJournalEntry,
  target: AgentMemoryTarget,
  snapshot: MemoryContentSnapshot,
  side: 'before' | 'after',
): void {
  for (const file of entry.files) {
    const expected = bufferSha256(contentBytes(fileContent(target, snapshot, file.name)));
    const journaled = side === 'before' ? file.beforeSha256 : file.afterSha256;
    if (expected !== journaled) {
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
    if (!before.success || !proposal.success) {
      fail('INVALID_INPUT', INVALID_REVIEW_RECORD_MESSAGE);
    }
    if (!journalMatchesTarget(entry, agentTarget)) {
      throw new Error('memory write journal target does not match the review');
    }
    if (review.decision === 'rejected') fail('CONFLICT', MEMORY_REVIEW_REJECTED_MESSAGE);
    if (review.decision === 'applied') {
      const existing = review.appliedChangeId
        ? await repo.memoryChanges.find(db, review.appliedChangeId)
        : null;
      if (!existing) throw new Error('applied memory review has no change row');
      return existing;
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
    if (!journalMatchesTarget(entry, agentTarget)) {
      throw new Error('memory write journal target does not match the rolled back change');
    }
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
  const targetFile = entry.files.find((file) => file.name === target.name);
  const afterContent = (await readMemoryFile(workspacesDir, slug, target.name))?.content ?? null;
  const beforeContent = targetFile ? decodeBase64(targetFile.beforeBase64) : afterContent;
  let beforeIndex: string | null = null;
  let afterIndex: string | null = null;
  if (target.name !== INDEX_FILE_NAME) {
    const indexFile = entry.files.find((file) => file.name === INDEX_FILE_NAME);
    afterIndex = (await readMemoryFile(workspacesDir, slug, INDEX_FILE_NAME))?.content ?? null;
    beforeIndex = indexFile ? decodeBase64(indexFile.beforeBase64) : afterIndex;
  }
  const before: MemoryContentSnapshot = {
    content: beforeContent,
    globs: null,
    index: target.name === INDEX_FILE_NAME ? null : { content: beforeIndex },
  };
  const after: MemoryContentSnapshot = {
    content: afterContent,
    globs: null,
    index: target.name === INDEX_FILE_NAME ? null : { content: afterIndex },
  };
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
  if (!review.appliedChangeId) return null;
  const change = await repo.memoryChanges.find(db, review.appliedChangeId);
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
      await discardJournalQuietly(workspacesDir, slug, entry.operationId, logger);
      if (own && settled.change) resolved = settled.change;
      continue;
    }
    const state = journalState(entry, await currentFileHashes(workspacesDir, slug, entry));
    if (state === 'conflict') {
      fail('CONFLICT', '目标记忆文件已被修改，存在未完成的写入，请重新生成或重试原操作');
    }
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
    await discardJournalQuietly(workspacesDir, slug, entry.operationId, logger);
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
      await discardJournalQuietly(workspacesDir, slug, entry.operationId);
      continue;
    }
    if (entry.operationId !== review.runId || !journalMatchesTarget(entry, target)) {
      fail('CONFLICT', UNFINISHED_MEMORY_WRITE_MESSAGE);
    }
    const state = journalState(entry, await currentFileHashes(workspacesDir, slug, entry));
    if (state !== 'all-before') {
      fail('CONFLICT', '目标写入未完成，请先重试采用或重新生成');
    }
    await deleteMemoryJournal(workspacesDir, slug, review.runId);
  }
}
