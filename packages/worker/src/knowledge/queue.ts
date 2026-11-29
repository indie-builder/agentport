import type { createServiceLogger } from '@agentport/core/logger';
import { repo, type schema } from '@agentport/db';
import {
  KNOWLEDGE_JOB_TIMEOUT_MS,
  KNOWLEDGE_JOBS_QUEUE,
  type KnowledgeJobQueuePayload,
  knowledgeCancelKey,
  knowledgeEnqueueOptions,
} from '@agentport/shared';
import { createBunRedisClient, DelayedError, type Job, Queue, Worker } from 'bullmq';
import { RedisClient } from 'bun';
import type { Config } from '../config.js';
import { knowledgeConnectors } from './connector-adapter.js';
import type { ImageQueryFn } from './image-processing.js';
import {
  describeKnowledgeError,
  isRetryableKnowledgeError,
  KnowledgeCancelled,
  type KnowledgeDeps,
  runKnowledgeJob,
} from './ingestion.js';
import { createParsingAdapter } from './parsing-adapter.js';
import { sourceNetworkOptions } from './source-http.js';
import type { WikiQueryFn } from './wiki.js';

type Logger = ReturnType<typeof createServiceLogger>;
type KnowledgeJobRow = typeof schema.knowledgeJobs.$inferSelect;

const CANCEL_POLL_MS = 1_000;
const REDELIVERY_DELAY_MS = 60_000;

function dispatchKnowledgeJob(job: KnowledgeJobRow, deps: KnowledgeDeps & { signal: AbortSignal }) {
  return runKnowledgeJob(deps, job, deps.signal);
}

interface KnowledgeWorkerConfig {
  db: KnowledgeDeps['db'];
  logger: Logger;
  redisUrl: string;
  knowledgeDir: string;
  decrypt: (payload: string) => Record<string, string> | Promise<Record<string, string>>;
  wikiModel?: string | undefined;
  summaryModel?: string | undefined;
  anthropicBaseUrl: string | undefined;
  parser?: { url?: string | undefined; key?: string | undefined } | undefined;
  trustedHosts?: readonly string[] | undefined;
  allowLoopback?: boolean | undefined;
  nodeEnv?: Config['NODE_ENV'] | undefined;
  queryFn?: WikiQueryFn | undefined;
  imageQueryFn?: ImageQueryFn | undefined;
  prefix?: string | undefined;
  parse?: KnowledgeDeps['parse'] | undefined;
  chunkMarkdown?: KnowledgeDeps['chunkMarkdown'] | undefined;
  connectors?: KnowledgeDeps['connectors'] | undefined;
}

export async function startKnowledgeWorker(
  config: KnowledgeWorkerConfig,
): Promise<{ close: () => Promise<void> }> {
  const parsing = createParsingAdapter({
    parserUrl: config.parser?.url,
    parserKey: config.parser?.key,
  });
  const connection = createBunRedisClient(new RedisClient(config.redisUrl));
  const followups = new Queue<KnowledgeJobQueuePayload>(KNOWLEDGE_JOBS_QUEUE, {
    connection,
    ...(config.prefix === undefined ? {} : { prefix: config.prefix }),
  });
  followups.on('error', (err) => config.logger.warn({ err }, 'knowledge follow-up enqueue error'));
  const enqueueFollowups = async ({ jobIds }: { jobIds: string[] }) => {
    for (const jobId of jobIds) {
      await followups.add('knowledge', { jobId }, knowledgeEnqueueOptions(jobId));
    }
  };

  const deps: KnowledgeDeps = {
    db: config.db,
    logger: config.logger,
    knowledgeDir: config.knowledgeDir,
    parse: config.parse ?? parsing.parse,
    chunkMarkdown: config.chunkMarkdown ?? parsing.chunkMarkdown,
    connectors: config.connectors ?? knowledgeConnectors,
    decrypt: config.decrypt,
    onWikiUpdate: enqueueFollowups,
    wikiModel: config.wikiModel,
    summaryModel: config.summaryModel,
    onSummaryJobs: enqueueFollowups,
    ...sourceNetworkOptions(config),
    ...(config.queryFn === undefined ? {} : { queryFn: config.queryFn }),
    ...(config.imageQueryFn === undefined ? {} : { imageQueryFn: config.imageQueryFn }),
    anthropicBaseUrl: config.anthropicBaseUrl,
  };
  const scanner = new RedisClient(config.redisUrl);
  scanner.onclose = (err) => config.logger.warn({ err }, 'knowledge cancel watch error');
  const activeJobs = new Set<AbortController>();
  let closing = false;

  const finish = async (job: KnowledgeJobRow, input: repo.knowledge.FinishJobInput) =>
    (await repo.knowledge.finishJob(config.db, job.id, input)) !== null;

  const worker = new Worker(
    KNOWLEDGE_JOBS_QUEUE,
    async (job: Job<KnowledgeJobQueuePayload>, token?: string) => {
      const row = await repo.knowledge.claimJob(config.db, job.data.jobId);
      if (!row) {
        // 行仍是 running：崩溃 worker 已认领过，BullMQ 把同一个 job 重投了。
        // 直接返回会把它记 completed，任务再也不会执行；官方延后交还执行权，
        // 由 reconcile 把超期 running 退回 queued 后再认领（DelayedError 不消耗失败次数）。
        const existing = await repo.knowledge.getJob(config.db, job.data.jobId);
        if (existing?.status === 'running') {
          await job.moveToDelayed(Date.now() + REDELIVERY_DELAY_MS, token);
          throw new DelayedError();
        }
        return;
      }

      const controller = new AbortController();
      activeJobs.add(controller);
      let timedOut = false;
      const timeout = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, KNOWLEDGE_JOB_TIMEOUT_MS[row.type]);
      const cancelWatch = setInterval(() => {
        void scanner
          .get(knowledgeCancelKey(row.id))
          .then((value) => {
            if (value !== null) controller.abort();
          })
          .catch(() => undefined);
      }, CANCEL_POLL_MS);

      let terminal = false;
      const requeue = async (error: string, err: unknown): Promise<never> => {
        await repo.knowledge.requeueKnowledgeJob(config.db, row.id, { error, keepStartedAt: true });
        throw err;
      };
      try {
        if (closing || controller.signal.aborted) throw new KnowledgeCancelled();
        if ((await scanner.get(knowledgeCancelKey(row.id))) !== null) {
          throw new KnowledgeCancelled();
        }
        const result = await dispatchKnowledgeJob(row, { ...deps, signal: controller.signal });
        if (controller.signal.aborted || (await scanner.get(knowledgeCancelKey(row.id))) !== null) {
          throw new KnowledgeCancelled();
        }
        terminal = await finish(row, { status: 'succeeded', ...result });
      } catch (err) {
        if (closing) return await requeue('worker shutting down', err);
        if (controller.signal.aborted || err instanceof KnowledgeCancelled) {
          terminal = await finish(row, {
            status: timedOut ? 'failed' : 'cancelled',
            error: timedOut ? '任务超时' : 'cancelled',
          });
          return;
        }
        const error = describeKnowledgeError(err);
        const lastAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
        if (isRetryableKnowledgeError(err) && !lastAttempt) return await requeue(error, err);
        terminal = await finish(row, { status: 'failed', error });
      } finally {
        activeJobs.delete(controller);
        clearTimeout(timeout);
        clearInterval(cancelWatch);
        if (terminal) await scanner.del(knowledgeCancelKey(row.id)).catch(() => undefined);
      }
    },
    {
      connection,
      ...(config.prefix === undefined ? {} : { prefix: config.prefix }),
      concurrency: 2,
      autorun: false,
    },
  );
  worker.on('failed', (job, err) => {
    config.logger.warn({ jobId: job?.id, err }, 'knowledge job failed');
  });
  await worker.waitUntilReady();
  worker
    .run()
    .catch((err: unknown) => config.logger.error({ err }, 'knowledge worker loop failed'));

  return {
    close: async () => {
      closing = true;
      for (const controller of activeJobs) controller.abort();
      await worker.close();
      await followups.close();
      await connection.quit();
      scanner.onclose = () => undefined;
      scanner.close();
    },
  };
}
