import { RUNTIME_ENVIRONMENT_BUILD_LOG_LIMIT } from '@agentport/shared';
import type { Logger } from 'pino';
import { keepTail } from './command.js';

const BUILD_LOG_FLUSH_BYTES = 16 * 1024;
const BUILD_LOG_FLUSH_MS = 1_000;

export interface BuildLogStore {
  appendBuildLog(versionId: string, chunk: string): Promise<void>;
}

export interface BuildLogStream {
  append: (chunk: string) => void;
  flush: () => Promise<void>;
  close: () => void;
}

export function createBuildLogStream(
  store: BuildLogStore,
  versionId: string,
  logger: Logger,
): BuildLogStream {
  let pending = '';
  let appendError: unknown;
  let draining: Promise<void> | null = null;
  const drain = (): Promise<void> => {
    if (draining !== null) return draining;
    if (pending === '') return Promise.resolve();
    const owned = Promise.resolve()
      .then(async () => {
        while (pending !== '') {
          const chunk = pending;
          pending = '';
          await store.appendBuildLog(versionId, chunk);
        }
      })
      .catch((err) => {
        if (appendError === undefined) {
          appendError = err;
          logger.warn({ err, versionId }, 'runtime environment build log append failed');
        }
      })
      .finally(() => {
        draining = null;
      });
    draining = owned;
    return owned;
  };
  const timer = setInterval(() => {
    void drain();
  }, BUILD_LOG_FLUSH_MS);
  timer.unref();
  return {
    append: (chunk) => {
      pending += chunk;
      if (pending.length >= BUILD_LOG_FLUSH_BYTES) void drain();
    },
    flush: async () => {
      while (draining !== null || pending !== '') await drain();
      if (appendError !== undefined) throw appendError;
    },
    close: () => clearInterval(timer),
  };
}

export function createInMemoryBuildLog() {
  let text = '';
  let truncated = false;
  return {
    append: (chunk: string) => {
      const next = text + chunk;
      if (next.length > RUNTIME_ENVIRONMENT_BUILD_LOG_LIMIT) {
        text = keepTail(next);
        truncated = true;
      } else {
        text = next;
      }
    },
    text: () => text,
    truncated: () => truncated,
  };
}
