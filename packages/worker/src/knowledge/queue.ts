import { repo } from '@agentport/db';
import {
  KNOWLEDGE_JOB_TIMEOUT_MS,
  KNOWLEDGE_JOBS_QUEUE,
  type KnowledgeJobQueuePayload,
  knowledgeCancelKey,
  knowledgeEnqueueOptions,
} from '@agentport/shared';
import { createBunRedisClient, DelayedError, type Job, Queue, Worker } from 'bullmq';
import { RedisClient } from 'bun';
import type { Logger } from 'pino';
import type { Config } from '../config.js';
import { netOpts } from './connector-kit.js';
import {
  describeKnowledgeError,
  isRetryableKnowledgeError,
  KnowledgeCancelled,
  type KnowledgeDeps,
} from './ingestion.js';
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

export async function startKnowledgeWorker(config: KnowledgeWorkerConfig) {
  const parsing = createParsingAdapter({
    parserUrl: config.parser?.url,
    parserKey: config.parser?.key,
  });
  const connection = createBunRedisClient(new RedisClient(config.redisUrl));
  const qOpts = { connection, ...(config.prefix !== undefined ? { prefix: config.prefix } : {}) };
  const followups = new Queue<KnowledgeJobQueuePayload>(KNOWLEDGE_JOBS_QUEUE, qOpts);
  followups.on('error', (err) => config.logger.warn({ err }, 'knowledge follow-up enqueue error'));
  const enqueue = async ({ jobIds }: { jobIds: string[] }) => {
    for (const jobId of jobIds)
      await followups.add('knowledge', { jobId }, knowledgeEnqueueOptions(jobId));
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
  const active = new Set<AbortController>();
  let closing = false;
  const finish = async (id: string, inp: repo.knowledge.FinishJobInput) =>
    (await repo.knowledge.finishJob(config.db, id, inp)) !== null;

  const worker = new Worker(
    KNOWLEDGE_JOBS_QUEUE,
    async (job: Job<KnowledgeJobQueuePayload>, token?: string) => {
      const row = await repo.knowledge.claimJob(config.db, job.data.jobId);
      if (!row) {
        if ((await repo.knowledge.getJob(config.db, job.data.jobId))?.status === 'running') {
          await job.moveToDelayed(Date.now() + 60_000, token);
          throw new DelayedError();
        }
        return;
      }
      const ac = new AbortController();
      active.add(ac);
      let timedOut = false;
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
      let terminal = false;
      try {
        if (closing || (await scanner.get(cancelKey)) !== null || ac.signal.aborted)
          throw new KnowledgeCancelled();
        const sdk =
          row.type in sdkHandlers ? sdkHandlers[row.type as keyof typeof sdkHandlers] : undefined;
        const sdkDeps = {
          db: config.db,
          config: sdkCfg,
          signal: ac.signal,
          ...(config.queryFn ? { queryFn: config.queryFn } : {}),
        };
        const result = sdk
          ? await sdk(row, sdkDeps).then(() => undefined)
          : await runKnowledgeJob(deps, row, ac.signal);
        if ((await scanner.get(cancelKey)) !== null || ac.signal.aborted)
          throw new KnowledgeCancelled();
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
          await repo.knowledge.requeueKnowledgeJob(config.db, row.id, {
            error,
            keepStartedAt: true,
          });
          throw err;
        }
        terminal = await finish(row.id, { status: 'failed', error });
      } finally {
        active.delete(ac);
        clearTimeout(timer);
        clearInterval(watch);
        if (terminal) await scanner.del(cancelKey).catch(() => undefined);
      }
    },
    { ...qOpts, concurrency: 2, autorun: false },
  );
  worker.on('failed', (job, err) =>
    config.logger.warn({ jobId: job?.id, err }, 'knowledge job failed'),
  );
  await worker.waitUntilReady();
  worker
    .run()
    .catch((err: unknown) => config.logger.error({ err }, 'knowledge worker loop failed'));

  return {
    close: async () => {
      closing = true;
      for (const c of active) c.abort();
      await worker.close();
      await followups.close();
      await connection.quit();
      scanner.onclose = () => undefined;
      scanner.close();
    },
  };
}
