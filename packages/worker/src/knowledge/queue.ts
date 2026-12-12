import { logEvent, type Logger } from '@agentport/core/logger';
import { repo } from '@agentport/db';
import {
  KNOWLEDGE_JOB_TIMEOUT_MS,
  KNOWLEDGE_JOBS_QUEUE,
  knowledgeCancelKey,
  knowledgeEnqueueOptions,
  type KnowledgeJobQueuePayload,
} from '@agentport/shared';
import { DelayedError, type Job } from 'bullmq';
import { RedisClient } from 'bun';

import type { Config } from '../config.js';
import { LONG_JOB_LOCK_OPTIONS, openQueue, startRedisWorker } from '../queue-worker.js';
import { KnowledgeCancelled, netOpts } from './connector-kit.js';
import { describeKnowledgeError, isRetryableKnowledgeError, type KnowledgeDeps } from './ingestion.js';
import { runKnowledgeSummary, runKnowledgeTagging, runWikiGenerate } from './sdk-jobs.js';
import { runKnowledgeJob } from './sync-jobs.js';

interface KnowledgeWorkerConfig {
  db: KnowledgeDeps['db'];
  logger: Logger;
  redisUrl: string;
  knowledgeDir: string;
  decrypt: KnowledgeDeps['decrypt'];
  wikiModel?: string | undefined;
  summaryModel?: string | undefined;
  anthropicBaseUrl: string | undefined;
  parser?: KnowledgeDeps['parser'];
  trustedHosts?: readonly string[] | undefined;
  nodeEnv?: Config['NODE_ENV'] | undefined;
}

const kr = repo.knowledge;
const sdkHandlers = {
  wiki_generate: runWikiGenerate,
  summary: runKnowledgeSummary,
  tag_generate: runKnowledgeTagging,
} as const;
const LONG_JOB_TYPES = new Set(['reindex', 'sync']);

export async function startKnowledgeWorker(config: KnowledgeWorkerConfig) {
  const { db, logger, redisUrl, knowledgeDir } = config;
  const qh = openQueue<KnowledgeJobQueuePayload>(redisUrl, KNOWLEDGE_JOBS_QUEUE, {
    onError: (err) => logEvent(logger, 'queue error', { queue: KNOWLEDGE_JOBS_QUEUE }, 'warn', { err }),
  });
  const followups = qh.queue;
  const enqueue = async (jobIds: string[]) => {
    for (const jobId of jobIds) await followups.add('knowledge', { jobId }, knowledgeEnqueueOptions(jobId));
  };
  const deps: KnowledgeDeps = {
    db,
    logger,
    knowledgeDir,
    decrypt: config.decrypt,
    enqueue,
    summaryModel: config.summaryModel,
    parser: config.parser,
    ...netOpts(config),
    anthropicBaseUrl: config.anthropicBaseUrl,
  };
  const sdkCfg = {
    KNOWLEDGE_DIR: knowledgeDir,
    KNOWLEDGE_WIKI_MODEL: config.wikiModel,
    KNOWLEDGE_SUMMARY_MODEL: config.summaryModel,
    ANTHROPIC_BASE_URL: config.anthropicBaseUrl,
  };
  const scanner = new RedisClient(redisUrl);
  scanner.onclose = (err) => logger.warn({ err }, 'knowledge cancel redis error');
  const cancelSub = new RedisClient(redisUrl);
  cancelSub.onclose = (err) => logger.warn({ err }, 'knowledge cancel sub error');
  const cancelHandlers = new Map<string, Set<(msg: string, ch: string) => void>>();
  let cancelSubConnected = false;
  cancelSub.onconnect = () => {
    if (!cancelSubConnected) return void (cancelSubConnected = true);
    const onErr = (err: unknown) => logger.warn({ err }, 'knowledge cancel resubscribe failed');
    for (const [ch, set] of cancelHandlers) {
      for (const fn of set) {
        void cancelSub
          .subscribe(ch, fn)
          .then(async () => {
            if (await scanner.exists(ch)) fn('1', ch);
          })
          .catch(onErr);
      }
    }
  };
  const openKnowledgeCancel = (jobId: string, onCancel: () => void) => {
    const ch = knowledgeCancelKey(jobId);
    let closed = false;
    const trigger = () => {
      if (!closed) onCancel();
    };
    const subFn = (_m: string, got: string) => {
      if (got === ch) trigger();
    };
    cancelHandlers.set(ch, (cancelHandlers.get(ch) ?? new Set()).add(subFn));
    const ready = (async () => {
      await cancelSub.subscribe(ch, subFn);
      if (!closed && (await scanner.exists(ch))) trigger();
    })();
    ready.catch((err) => logger.warn({ err, jobId }, 'knowledge cancel subscribe failed'));
    return {
      ready,
      close() {
        if (closed) return;
        closed = true;
        const set = cancelHandlers.get(ch);
        set?.delete(subFn);
        if (set?.size === 0) cancelHandlers.delete(ch);
        void Promise.resolve()
          .then(() => cancelSub.unsubscribe(ch, subFn))
          .catch((err) => logger.warn({ err, jobId }, 'knowledge cancel unsubscribe failed'));
      },
    };
  };
  const active = new Set<AbortController>();
  const delayedLong = new Set<string>();
  let [activeLong, closing] = [0, false];
  const finish = async (id: string, inp: repo.knowledge.FinishJobInput) => (await kr.finishJob(db, id, inp)) !== null;
  const deferLong = async (job: Job<KnowledgeJobQueuePayload>, token?: string): Promise<never> => {
    await job.moveToDelayed(Date.now() + 1_000, token);
    delayedLong.add(job.id ?? job.data.jobId);
    throw new DelayedError();
  };

  const worker = startRedisWorker<KnowledgeJobQueuePayload>({
    queue: KNOWLEDGE_JOBS_QUEUE,
    redisUrl,
    logger,
    failureMessage: 'knowledge job failed',
    includeErrorInFailedLog: true,
    concurrency: 4,
    autorun: false,
    ...LONG_JOB_LOCK_OPTIONS,
    processor: () => async (job, token) => {
      delayedLong.delete(job.id ?? job.data.jobId);
      if (activeLong >= 2) {
        const peek = await kr.getJob(db, job.data.jobId);
        if (peek?.status === 'queued' && LONG_JOB_TYPES.has(peek.type) && activeLong >= 2) return deferLong(job, token);
      }
      const row = await kr.claimJob(db, job.data.jobId);
      if (!row) {
        if ((await kr.getJob(db, job.data.jobId))?.status === 'running') {
          await job.moveToDelayed(Date.now() + 60_000, token);
          throw new DelayedError();
        }
        return;
      }
      let holdsLong = false;
      if (LONG_JOB_TYPES.has(row.type)) {
        if (activeLong >= 2) {
          await kr.requeueKnowledgeJob(db, row.id);
          return deferLong(job, token);
        }
        [activeLong, holdsLong] = [activeLong + 1, true];
      }
      const ac = new AbortController();
      active.add(ac);
      let [timedOut, terminal] = [false, false];
      const timer = setTimeout(() => ((timedOut = true), ac.abort()), KNOWLEDGE_JOB_TIMEOUT_MS[row.type]);
      const cancelKey = knowledgeCancelKey(row.id);
      const cancelWatch = openKnowledgeCancel(row.id, () => ac.abort());
      try {
        await cancelWatch.ready.catch(() => undefined);
        if (closing || (await scanner.exists(cancelKey)) || ac.signal.aborted) throw new KnowledgeCancelled();
        const sdk = row.type in sdkHandlers ? sdkHandlers[row.type as keyof typeof sdkHandlers] : undefined;
        const result = sdk
          ? await sdk(row, { db, config: sdkCfg, signal: ac.signal }).then(() => undefined)
          : await runKnowledgeJob(deps, row, ac.signal);
        if ((await scanner.exists(cancelKey)) || ac.signal.aborted) throw new KnowledgeCancelled();
        terminal = await finish(row.id, { status: 'succeeded', ...result });
      } catch (err) {
        if (closing) {
          await kr.requeueKnowledgeJob(db, row.id, { error: 'worker shutting down', keepStartedAt: true });
          throw err;
        }
        if (ac.signal.aborted || err instanceof KnowledgeCancelled) {
          terminal = await finish(row.id, {
            status: timedOut ? 'failed' : 'cancelled',
            error: timedOut ? '任务超时' : 'cancelled',
          });
          return;
        }
        const error = describeKnowledgeError(err);
        if (isRetryableKnowledgeError(err) && job.attemptsMade + 1 < (job.opts.attempts ?? 1)) {
          await kr.requeueKnowledgeJob(db, row.id, { error, keepStartedAt: true });
          throw err;
        }
        terminal = await finish(row.id, { status: 'failed', error });
      } finally {
        if (holdsLong) {
          activeLong -= 1;
          const nextId = delayedLong.values().next().value;
          if (nextId !== undefined) {
            delayedLong.delete(nextId);
            if (!closing)
              void followups
                .getJob(nextId)
                .then((j) => j?.promote())
                .catch(() => undefined);
          }
        }
        active.delete(ac);
        clearTimeout(timer);
        cancelWatch.close();
        if (terminal) await scanner.del(cancelKey).catch(() => undefined);
      }
    },
  });
  const closeResources = async () => {
    cancelHandlers.clear();
    await worker.close().catch(() => undefined);
    await qh.close();
    cancelSub.onclose = () => undefined;
    cancelSub.close();
    scanner.onclose = () => undefined;
    scanner.close();
  };
  try {
    await Promise.all([followups.waitUntilReady(), worker.waitUntilReady()]);
  } catch (err) {
    await closeResources();
    throw err;
  }
  worker.run().catch((err: unknown) => logger.error({ err }, 'knowledge worker loop failed'));

  return {
    close: async () => {
      closing = true;
      for (const c of active) c.abort();
      await closeResources();
    },
  };
}
