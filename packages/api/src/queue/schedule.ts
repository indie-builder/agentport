import { createServiceLogger, logEvent } from '@agentport/core/logger';
import {
  DATA_DOMAIN_BUILDS_QUEUE,
  DATA_DOMAIN_ENRICHMENTS_QUEUE,
  EVAL_RUNS_QUEUE,
  KNOWLEDGE_JOBS_QUEUE,
  QUEUE_REGISTRY,
  RUNS_QUEUE,
  RUNTIME_ENVIRONMENT_BUILDS_QUEUE,
  SCHEDULE_TRIGGERS_QUEUE,
  type ScheduleTriggerJob,
} from '@agentport/shared';
import { createBunRedisClient, Queue } from 'bullmq';
import { RedisClient } from 'bun';
import type { Logger } from 'pino';
import type { Config } from '../config.js';
import {
  getDataDomainBuildQueue,
  getDataDomainEnrichmentQueue,
  getEvalQueue,
  getKnowledgeQueue,
  getMonitoringQueue,
  getQueue,
  getRuntimeEnvironmentBuildQueue,
} from './producer.js';

const { version }: { version: string } = await Bun.file(
  new URL('../../../../package.json', import.meta.url),
).json();
let queue: Queue<ScheduleTriggerJob> | undefined;
let connection: ReturnType<typeof createBunRedisClient> | undefined;
let logger: Logger | undefined;

export function configureScheduleLogger(log: Logger): void {
  logger = log;
}

export function getScheduleQueue(
  redisUrl: string,
  nodeEnv: Config['NODE_ENV'] = 'development',
): Queue<ScheduleTriggerJob> {
  if (!queue) {
    logger ??= createServiceLogger({ service: 'api', env: nodeEnv, version, level: 'info' });
    const log = logger;
    connection = createBunRedisClient(new RedisClient(redisUrl));
    queue = new Queue<ScheduleTriggerJob>(SCHEDULE_TRIGGERS_QUEUE, { connection });
    queue.on('error', (err: Error) =>
      logEvent(log, 'queue error', { queue: SCHEDULE_TRIGGERS_QUEUE }, 'error', { err }),
    );
  }
  return queue;
}

export async function closeScheduleQueue(): Promise<void> {
  await queue?.close();
  await connection?.quit();
  queue = undefined;
  connection = undefined;
}

type RegistryEntry = (typeof QUEUE_REGISTRY)[number];
type NonMonitoredName = RegistryEntry extends infer E
  ? E extends { apiMonitored: true }
    ? never
    : E extends { name: infer N }
      ? N
      : never
  : never;

export function getQueues(redisUrl: string, nodeEnv: Config['NODE_ENV'] = 'development'): Queue[] {
  const unmonitored: Record<NonMonitoredName, () => Queue> = {
    [RUNS_QUEUE]: getQueue,
    [EVAL_RUNS_QUEUE]: getEvalQueue,
    [KNOWLEDGE_JOBS_QUEUE]: getKnowledgeQueue,
    [RUNTIME_ENVIRONMENT_BUILDS_QUEUE]: getRuntimeEnvironmentBuildQueue,
    [DATA_DOMAIN_BUILDS_QUEUE]: getDataDomainBuildQueue,
    [DATA_DOMAIN_ENRICHMENTS_QUEUE]: getDataDomainEnrichmentQueue,
    [SCHEDULE_TRIGGERS_QUEUE]: () => getScheduleQueue(redisUrl, nodeEnv),
  };
  return QUEUE_REGISTRY.map((entry) =>
    entry.apiMonitored !== null ? getMonitoringQueue(entry.name) : unmonitored[entry.name](),
  );
}
