import type { Logger } from 'pino';
import { startIntervalTicker } from '../interval-ticker.js';

const STALE_MS = 15 * 60_000;
const RECONCILE_MS = 5 * 60_000;

export function startStaleRowReconciler<Row>(input: {
  logger: Logger;
  errorLog: string;
  reconcileLog: string;
  listStale: (olderThan: Date) => Promise<Row[]>;
  failStale: (row: Row, olderThan: Date) => Promise<Record<string, unknown> | null>;
}): () => Promise<void> {
  return startIntervalTicker(
    () =>
      (async () => {
        const olderThan = new Date(Date.now() - STALE_MS);
        const stale = await input.listStale(olderThan);
        for (const row of stale) {
          const context = await input.failStale(row, olderThan);
          if (context !== null) input.logger.warn(context, input.reconcileLog);
        }
      })().catch(() => {
        input.logger.error(input.errorLog);
      }),
    RECONCILE_MS,
  );
}
