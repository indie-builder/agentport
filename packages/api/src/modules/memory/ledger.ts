import { type Database, type DbHandle, repo } from '@agentport/db';
import {
  INDEX_FILE_NAME,
  type MemoryContentSnapshot,
  type MemoryReviewTarget,
} from '@agentport/shared';

export type AgentMemoryTarget = Extract<MemoryReviewTarget, { kind: 'agent_memory' }>;

export async function recordMemoryChange(
  db: DbHandle,
  insert: Parameters<typeof repo.memoryChanges.insert>[1],
): Promise<repo.memoryChanges.MemoryChangeRow> {
  const change = await repo.memoryChanges.insert(db, insert);
  if (change.sourceReviewRunId) {
    const decided = await repo.memoryReviews.updateDecisionIfPending(
      db,
      change.sourceReviewRunId,
      'applied',
      change.id,
    );
    if (!decided) throw new Error('review decision changed under memory lock');
  }
  return change;
}

const sameIndex = (a: MemoryContentSnapshot['index'], b: MemoryContentSnapshot['index']) =>
  !a || !b ? !a && !b : a.content === b.content;

export const sameMemorySnapshot = (a: MemoryContentSnapshot, b: MemoryContentSnapshot) =>
  a.content === b.content && (a.globs ?? '') === (b.globs ?? '') && sameIndex(a.index, b.index);

export async function recordManualSameContent(
  db: Database,
  businessId: string,
  target: AgentMemoryTarget,
  current: MemoryContentSnapshot,
): Promise<repo.memoryChanges.MemoryChangeRow | null> {
  const [latest] = await repo.memoryChanges.listFiltered(db, {
    agentId: target.agentId,
    kind: 'agent_memory',
    name: target.name,
    includeIndexChanges: target.name === INDEX_FILE_NAME,
    limit: 1,
  });
  const latestTarget = latest?.target;
  const latestIndexContent =
    latestTarget?.kind === 'agent_memory' && latestTarget.name === INDEX_FILE_NAME
      ? (latest?.after.content ?? null)
      : (latest?.after.index?.content ?? null);
  const same =
    latest !== undefined &&
    (target.name === INDEX_FILE_NAME
      ? latestIndexContent === current.content
      : sameMemorySnapshot(latest.after, current));
  if (same) return null;
  return repo.memoryChanges.insert(db, {
    businessId,
    agentId: target.agentId,
    target,
    before: current,
    after: current,
  });
}
