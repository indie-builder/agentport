import { type Database, repo } from '@agentport/db';
import { getQueue, publishRun, requestRunCancel } from '../../queue/producer.js';

export type CancelAgentRunResult = 'queued' | 'running' | null;
export async function cancelAgentRun(
  c: { db: Database },
  id: string,
): Promise<CancelAgentRunResult> {
  if (await repo.runs.cancelQueuedRun(c.db, id)) {
    await publishRun(id, { type: 'run_finished', status: 'cancelled' });
    await getQueue()
      .getJob(id)
      .then((j) => j?.remove())
      .catch(() => undefined);
    return 'queued';
  }
  const run = await repo.chat.getRun(c.db, id);
  return run?.status === 'running' && (await requestRunCancel(id)) ? 'running' : null;
}
