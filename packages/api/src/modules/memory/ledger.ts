import { type DbHandle, repo } from '@agentport/db';

export async function recordMemoryChange(
  db: DbHandle,
  insert: Parameters<typeof repo.memory.insertChange>[1],
): Promise<repo.memory.MemoryChangeRow> {
  const change = await repo.memory.insertChange(db, insert);
  if (change.sourceReviewRunId) {
    const decided = await repo.memory.updateReviewDecisionIfPending(
      db,
      change.sourceReviewRunId,
      'applied',
      change.id,
    );
    if (!decided) throw new Error('review decision changed under memory lock');
  }
  return change;
}
