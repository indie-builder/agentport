import type { createServiceLogger } from '@agentport/core/logger';
import { repo, type schema } from '@agentport/db';
import {
  KNOWLEDGE_JOB_TIMEOUT_MS,
  KNOWLEDGE_JOBS_QUEUE,
  type KnowledgeJobQueuePayload,
  knowledgeCancelKey,
  knowledgeEnqueueOptions,
} from '@agentport/shared';
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { createBunRedisClient, DelayedError, type Job, Queue, Worker } from 'bullmq';
import { RedisClient } from 'bun';
import type { Config } from '../config.js';
import type { OneShotQueryFn } from '../one-shot-sdk.js';
import {
  type ConnectorNetwork,
  describeKnowledgeError,
  isRetryableKnowledgeError,
  KnowledgeCancelled,
  type KnowledgeConnector,
  type KnowledgeDeps,
  runKnowledgeJob,
  type SourceItem,
} from './ingestion.js';
import type { WikiQueryFn } from './knowledge-sdk.js';
import { createParsingAdapter } from './parsing.js';
import {
  type SourceItem as LeafSourceItem,
  type SourceConfig,
  sourceNetworkOptions,
} from './source-connector-kit.js';
import { probeSource, readSource } from './sources.js';

type RangeInput = {
  id?: string;
  kind: string;
  externalId: string;
  ref: string | null;
  paths: string[];
};
type ConfigBuilder = (
  config: Record<string, unknown>,
  range: RangeInput,
) => Omit<SourceConfig, 'credentials' | 'trustedHosts' | 'allowLoopback' | 'nodeEnv'>;

const PATH_KEYED_TYPES = new Set(['gitlab', 'github', 'seafile']);
const MAX_SOURCE_ID_LENGTH = 500;
const str = (value: unknown, fallback = '') => (typeof value === 'string' ? value : fallback);

const feishuBuilder =
  (region: 'feishu' | 'lark', kind: 'wiki' | 'drive'): ConfigBuilder =>
  (config, range) => ({
    type: 'feishu',
    url:
      region === 'lark'
        ? 'https://open.larksuite.com'
        : str(config.baseUrl, 'https://open.feishu.cn'),
    settings: {
      appId: config.appId,
      ...(region === 'lark' ? { region: 'lark', exportFiles: true } : {}),
      ...(kind === 'wiki'
        ? { [range.kind === 'wiki_node' ? 'nodeToken' : 'spaceId']: range.externalId }
        : { folderToken: range.externalId }),
    },
  });

const gitBuilder =
  (type: 'gitlab' | 'github'): ConfigBuilder =>
  (config, range) => {
    const ref = type === 'github' ? range.ref?.trim() : (range.ref ?? config.ref);
    return {
      type,
      url: str(config.baseUrl),
      settings: {
        project: range.externalId || config.projectId,
        ...(ref ? { ref } : {}),
        paths: range.paths,
      },
    };
  };

const SOURCE_CONFIG_BUILDERS: Record<string, ConfigBuilder | undefined> = {
  feed: (config, range) => ({
    type: 'rss',
    url: range.externalId || str(config.url),
    settings: {},
  }),
  gitlab: gitBuilder('gitlab'),
  github: gitBuilder('github'),
  feishu_wiki: feishuBuilder('feishu', 'wiki'),
  feishu_drive: feishuBuilder('feishu', 'drive'),
  lark_wiki: feishuBuilder('lark', 'wiki'),
  lark_drive: feishuBuilder('lark', 'drive'),
  notion: (_config, range) => ({
    type: 'notion',
    url: 'https://api.notion.com',
    settings: { rangeKind: range.kind, resourceId: range.externalId },
  }),
  confluence: (config, range) => {
    const siteUrl = str(config.baseUrl);
    return {
      type: 'confluence',
      url: siteUrl,
      settings: {
        authMode: config.authMode,
        ...(config.email === undefined ? {} : { email: config.email }),
        ...(config.cloudId === undefined ? {} : { cloudId: config.cloudId }),
        rangeKind: range.kind,
        resourceId: range.externalId,
        siteUrl,
      },
    };
  },
  yuque: (_config, range) => ({
    type: 'yuque',
    url: 'https://www.yuque.com',
    settings: { repoId: range.externalId },
  }),
  dingtalk: (config, range) => ({
    type: 'dingtalk',
    url: 'https://api.dingtalk.com',
    settings: {
      clientId: config.clientId,
      operatorUnionId: config.operatorUnionId,
      rangeKind: range.kind,
      resourceId: range.externalId,
    },
  }),
  ima: (config, range) => ({
    type: 'ima',
    url: 'https://ima.qq.com',
    settings: { clientId: config.clientId, knowledgeBaseId: range.externalId },
  }),
  seafile: (config, range) => ({
    type: 'seafile',
    url: str(config.baseUrl),
    settings: { repoId: range.externalId, paths: range.paths },
  }),
  nextcloud: (config, range) => ({
    type: 'nextcloud',
    url: str(config.baseUrl),
    settings: { username: config.username, path: range.externalId },
  }),
};

function toSourceConfig(
  type: string,
  config: Record<string, unknown>,
  secrets: Record<string, string>,
  range: RangeInput,
  network: ConnectorNetwork = {},
): SourceConfig {
  const builder = SOURCE_CONFIG_BUILDERS[type];
  if (!builder) throw new Error(`不支持的来源类型 ${type}`);
  return { ...builder(config, range), credentials: secrets, ...sourceNetworkOptions(network) };
}

const toItem = (
  item: LeafSourceItem,
  connectionId: string,
  rangeId: string | undefined,
): SourceItem => ({
  sourceId: `${connectionId}:${item.externalId}`,
  sourceUrl: item.sourceUrl || null,
  sourcePath: item.path || null,
  title: item.title,
  mimeType: item.mimeType,
  revision: item.revision ?? item.externalId,
  content: item.bytes ? Buffer.from(item.bytes) : { markdown: item.content },
  ...(item.deleted === true ? { deleted: true } : {}),
  ...(item.completeness ? { completeness: item.completeness } : {}),
  ...(rangeId ? { rangeId } : {}),
});

const toFailure = (
  failure: { externalId: string; title: string; code: string; message: string; retryable: boolean },
  connectionId: string,
  rangeId: string | undefined,
): SourceItem => ({
  sourceId: `${connectionId}:${failure.externalId}`,
  sourceUrl: null,
  sourcePath: null,
  title: failure.title,
  mimeType: 'application/octet-stream',
  revision: failure.externalId,
  content: { markdown: '' },
  ...(rangeId ? { rangeId } : {}),
  failure: { code: failure.code, message: failure.message, retryable: failure.retryable },
});

function createConnector(type: string): KnowledgeConnector {
  return {
    probe: (input) =>
      probeSource(
        toSourceConfig(type, input.config, input.secrets, input.range, input.network ?? {}),
        input.signal,
      ),
    async *sync(input) {
      const network = input.network ?? {};
      const cursors: Record<string, unknown> = {};
      let complete = true;
      for (const range of input.ranges) {
        const parts = [type, range.kind, range.externalId, range.ref ?? ''];
        if (PATH_KEYED_TYPES.has(type)) parts.push(range.paths.join(','));
        const key = parts.join('|');
        const snapshot = await readSource(
          toSourceConfig(type, input.config, input.secrets, range, network),
          input.cursor[key] as Record<string, unknown> | undefined,
          input.signal,
        );
        cursors[key] = snapshot.cursor;
        let rangeComplete = snapshot.complete;
        for (const item of snapshot.items) {
          if (`${input.connectionId}:${item.externalId}`.length > MAX_SOURCE_ID_LENGTH) {
            rangeComplete = false;
            yield toFailure(
              {
                externalId: item.externalId,
                title: item.title,
                code: 'invalid_response',
                message: `来源条目标识超过 ${MAX_SOURCE_ID_LENGTH} 字符，无法生成可移植的来源 ID`,
                retryable: false,
              },
              input.connectionId,
              range.id,
            );
            continue;
          }
          yield toItem(item, input.connectionId, range.id);
        }
        for (const failure of snapshot.failures ?? [])
          yield toFailure(failure, input.connectionId, range.id);
        complete &&= rangeComplete;
        await input.onCheckpoint({ ...cursors }, { complete: false });
      }
      await input.onCheckpoint({ ...cursors }, { complete });
    },
  };
}

const knowledgeConnectors = Object.fromEntries(
  Object.keys(SOURCE_CONFIG_BUILDERS).map((type) => [type, createConnector(type)]),
) as Record<string, KnowledgeConnector>;

type KnowledgeJobRow = typeof schema.knowledgeJobs.$inferSelect;

export async function startKnowledgeWorker(config: {
  db: KnowledgeDeps['db'];
  logger: ReturnType<typeof createServiceLogger>;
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
  imageQueryFn?: OneShotQueryFn<string | AsyncIterable<SDKUserMessage>> | undefined;
  prefix?: string | undefined;
  parse?: KnowledgeDeps['parse'] | undefined;
  chunkMarkdown?: KnowledgeDeps['chunkMarkdown'] | undefined;
  connectors?: KnowledgeDeps['connectors'] | undefined;
}): Promise<{ close: () => Promise<void> }> {
  const parsing = createParsingAdapter({
    parserUrl: config.parser?.url,
    parserKey: config.parser?.key,
  });
  const connection = createBunRedisClient(new RedisClient(config.redisUrl));
  const prefixOpt = config.prefix === undefined ? {} : { prefix: config.prefix };
  const followups = new Queue<KnowledgeJobQueuePayload>(KNOWLEDGE_JOBS_QUEUE, {
    connection,
    ...prefixOpt,
  });
  followups.on('error', (err) => config.logger.warn({ err }, 'knowledge follow-up enqueue error'));
  const enqueueFollowups = async ({ jobIds }: { jobIds: string[] }) => {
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
        // 行仍是 running：崩溃 worker 已认领过，BullMQ 把同一个 job 重投了；延后交还执行权，由 reconcile 回收。
        if ((await repo.knowledge.getJob(config.db, job.data.jobId))?.status === 'running') {
          await job.moveToDelayed(Date.now() + 60_000, token);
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
      }, 1_000);

      let terminal = false;
      const requeue = async (error: string, err: unknown): Promise<never> => {
        await repo.knowledge.requeueKnowledgeJob(config.db, row.id, { error, keepStartedAt: true });
        throw err;
      };
      try {
        if (
          closing ||
          controller.signal.aborted ||
          (await scanner.get(knowledgeCancelKey(row.id))) !== null
        )
          throw new KnowledgeCancelled();
        const result = await runKnowledgeJob(deps, row, controller.signal);
        if (controller.signal.aborted || (await scanner.get(knowledgeCancelKey(row.id))) !== null)
          throw new KnowledgeCancelled();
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
        if (isRetryableKnowledgeError(err) && job.attemptsMade + 1 < (job.opts.attempts ?? 1))
          return await requeue(error, err);
        terminal = await finish(row, { status: 'failed', error });
      } finally {
        activeJobs.delete(controller);
        clearTimeout(timeout);
        clearInterval(cancelWatch);
        if (terminal) await scanner.del(knowledgeCancelKey(row.id)).catch(() => undefined);
      }
    },
    { connection, ...prefixOpt, concurrency: 2, autorun: false },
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
      for (const controller of activeJobs) controller.abort();
      await worker.close();
      await followups.close();
      await connection.quit();
      scanner.onclose = () => undefined;
      scanner.close();
    },
  };
}
