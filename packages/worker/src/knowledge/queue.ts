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
import { createParsingAdapter } from './parsing.js';
import {
  type ImageQueryFn,
  runKnowledgeSummary,
  runKnowledgeTagging,
  runWikiGenerate,
  type SdkQueryFn,
} from './sdk-jobs.js';
import { knowledgeConnectors } from './sources.js';
import { runKnowledgeJob } from './sync-jobs.js';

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
  queryFn?: SdkQueryFn | undefined;
  imageQueryFn?: ImageQueryFn | undefined;
  prefix?: string | undefined;
  parse?: KnowledgeDeps['parse'] | undefined;
  chunkMarkdown?: KnowledgeDeps['chunkMarkdown'] | undefined;
  connectors?: KnowledgeDeps['connectors'] | undefined;
}

const sdkHandlers = {
  wiki_generate: runWikiGenerate,
  summary: runKnowledgeSummary,
  tag_generate: runKnowledgeTagging,
} as const;
const LONG_JOB_TYPES = new Set(['reindex', 'sync']);
const [LONG_JOB_LIMIT, LONG_DEFER_MS] = [2, 1_000];

export async function startKnowledgeWorker(config: KnowledgeWorkerConfig) {
  const parsing = createParsingAdapter({ parserUrl: config.parser?.url, parserKey: config.parser?.key });
  const qh = openQueue<KnowledgeJobQueuePayload>(config.redisUrl, KNOWLEDGE_JOBS_QUEUE, {
    ...(config.prefix !== undefined ? { prefix: config.prefix } : {}),
    onError: (err) => logEvent(config.logger, 'queue error', { queue: KNOWLEDGE_JOBS_QUEUE }, 'warn', { err }),
  });
  const followups = qh.queue;
  const enqueue = async ({ jobIds }: { jobIds: string[] }) => {
    for (const jobId of jobIds) await followups.add('knowledge', { jobId }, knowledgeEnqueueOptions(jobId));
  };
  const deps: KnowledgeDeps = {
    db: config.db,
    logger: config.logger,
    knowledgeDir: config.knowledgeDir,
    parse: config.parse ?? parsing.parse,
    chunkMarkdown: config.chunkMarkdown ?? parsing.chunkMarkdown,
    connectors: config.connectors ?? knowledgeConnectors,
    decrypt: config.decrypt,
    onWikiUpdate: enqueue,
    summaryModel: config.summaryModel,
    onSummaryJobs: enqueue,
    ...netOpts(config),
    ...(config.imageQueryFn ? { imageQueryFn: config.imageQueryFn } : {}),
    anthropicBaseUrl: config.anthropicBaseUrl,
  };
  const sdkCfg = {
    KNOWLEDGE_DIR: config.knowledgeDir,
    KNOWLEDGE_WIKI_MODEL: config.wikiModel,
    KNOWLEDGE_SUMMARY_MODEL: config.summaryModel,
    ANTHROPIC_BASE_URL: config.anthropicBaseUrl,
  };
  const scanner = new RedisClient(config.redisUrl);
  scanner.onclose = (err) => config.logger.warn({ err }, 'knowledge cancel watch error');
  const [active, delayedLong] = [new Set<AbortController>(), new Set<string>()];
  let [activeLong, closing] = [0, false];
  const finish = async (id: string, inp: repo.knowledge.FinishJobInput) =>
    (await repo.knowledge.finishJob(config.db, id, inp)) !== null;
  const deferLong = async (job: Job<KnowledgeJobQueuePayload>, token?: string): Promise<never> => {
    await job.moveToDelayed(Date.now() + LONG_DEFER_MS, token);
    delayedLong.add(job.id ?? job.data.jobId);
    throw new DelayedError();
  };

  const worker = new Worker(
    KNOWLEDGE_JOBS_QUEUE,
    async (job: Job<KnowledgeJobQueuePayload>, token?: string) => {
      delayedLong.delete(job.id ?? job.data.jobId);
      if (activeLong >= LONG_JOB_LIMIT) {
        const peek = await repo.knowledge.getJob(config.db, job.data.jobId);
        if (peek?.status === 'queued' && LONG_JOB_TYPES.has(peek.type) && activeLong >= LONG_JOB_LIMIT)
          return deferLong(job, token);
      }
      const row = await repo.knowledge.claimJob(config.db, job.data.jobId);
      if (!row) {
        if ((await repo.knowledge.getJob(config.db, job.data.jobId))?.status === 'running') {
          await job.moveToDelayed(Date.now() + 60_000, token);
          throw new DelayedError();
        }
        return;
      }
      let holdsLong = false;
      if (LONG_JOB_TYPES.has(row.type)) {
        if (activeLong >= LONG_JOB_LIMIT) {
          await repo.knowledge.requeueKnowledgeJob(config.db, row.id);
          return deferLong(job, token);
        }
        [activeLong, holdsLong] = [activeLong + 1, true];
      }
      const ac = new AbortController();
      active.add(ac);
      let [timedOut, terminal] = [false, false];
      const timer = setTimeout(() => {
        timedOut = true;
        ac.abort();
      }, KNOWLEDGE_JOB_TIMEOUT_MS[row.type]);
      const cancelKey = knowledgeCancelKey(row.id);
      const watch = setInterval(() => {
        void scanner
          .get(cancelKey)
          .then((v) => {
            if (v !== null) ac.abort();
          })
          .catch(() => undefined);
      }, 1_000);
      try {
        if (closing || (await scanner.get(cancelKey)) !== null || ac.signal.aborted) throw new KnowledgeCancelled();
        const sdk = row.type in sdkHandlers ? sdkHandlers[row.type as keyof typeof sdkHandlers] : undefined;
        const result = sdk
          ? await sdk(row, {
              db: config.db,
              config: sdkCfg,
              signal: ac.signal,
              ...(config.queryFn ? { queryFn: config.queryFn } : {}),
            }).then(() => undefined)
          : await runKnowledgeJob(deps, row, ac.signal);
        if ((await scanner.get(cancelKey)) !== null || ac.signal.aborted) throw new KnowledgeCancelled();
        terminal = await finish(row.id, { status: 'succeeded', ...result });
      } catch (err) {
        if (closing) {
          await repo.knowledge.requeueKnowledgeJob(config.db, row.id, {
            error: 'worker shutting down',
            keepStartedAt: true,
          });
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
          await repo.knowledge.requeueKnowledgeJob(config.db, row.id, { error, keepStartedAt: true });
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
    {
      connection: qh.connection,
      ...(config.prefix !== undefined ? { prefix: config.prefix } : {}),
      concurrency: 4,
      autorun: false,
    },
  );
  worker.on('error', (err) =>
    logEvent(config.logger, 'queue error', { queue: KNOWLEDGE_JOBS_QUEUE }, 'error', { err }),
  );
  worker.on('failed', (job, err) => config.logger.warn({ jobId: job?.id, err }, 'knowledge job failed'));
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
  worker.run().catch((err: unknown) => config.logger.error({ err }, 'knowledge worker loop failed'));

  return {
    close: async () => {
      closing = true;
      for (const c of active) c.abort();
      await closeResources();
    },
  };
}
