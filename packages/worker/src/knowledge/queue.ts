import { logEvent, type Logger } from '@agentport/core/logger';
import { repo } from '@agentport/db';
import {
  KNOWLEDGE_JOB_TIMEOUT_MS,
  KNOWLEDGE_JOBS_QUEUE,
  knowledgeCancelKey,
  knowledgeEnqueueOptions,
  type KnowledgeJobQueuePayload,
} from '@agentport/shared';
import { DelayedError, type Job, Worker } from 'bullmq';
import { RedisClient } from 'bun';

import type { Config } from '../config.js';
import { openQueue } from '../queue-worker.js';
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
  scanner.onclose = (err) => logger.warn({ err }, 'knowledge cancel watch error');
  const active = new Set<AbortController>();
  const delayedLong = new Set<string>();
  let [activeLong, closing] = [0, false];
  const finish = async (id: string, inp: repo.knowledge.FinishJobInput) => (await kr.finishJob(db, id, inp)) !== null;
  const deferLong = async (job: Job<KnowledgeJobQueuePayload>, token?: string): Promise<never> => {
    await job.moveToDelayed(Date.now() + 1_000, token);
    delayedLong.add(job.id ?? job.data.jobId);
    throw new DelayedError();
  };

  const worker = new Worker(
    KNOWLEDGE_JOBS_QUEUE,
    async (job: Job<KnowledgeJobQueuePayload>, token?: string) => {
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
      const watch = setInterval(() => {
        void scanner
          .get(cancelKey)
          .then((v) => v !== null && ac.abort())
          .catch(() => undefined);
      }, 1_000);
      try {
        if (closing || (await scanner.get(cancelKey)) !== null || ac.signal.aborted) throw new KnowledgeCancelled();
        const sdk = row.type in sdkHandlers ? sdkHandlers[row.type as keyof typeof sdkHandlers] : undefined;
        const result = sdk
          ? await sdk(row, { db, config: sdkCfg, signal: ac.signal }).then(() => undefined)
          : await runKnowledgeJob(deps, row, ac.signal);
        if ((await scanner.get(cancelKey)) !== null || ac.signal.aborted) throw new KnowledgeCancelled();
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
        clearInterval(watch);
        if (terminal) await scanner.del(cancelKey).catch(() => undefined);
      }
    },
    { connection: qh.connection, concurrency: 4, autorun: false },
  );
  worker.on('error', (err) => logEvent(logger, 'queue error', { queue: KNOWLEDGE_JOBS_QUEUE }, 'error', { err }));
  worker.on('failed', (job, err) => logger.warn({ jobId: job?.id, err }, 'knowledge job failed'));
  const closeResources = async () => {
    await worker.close().catch(() => undefined);
    await qh.close();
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
