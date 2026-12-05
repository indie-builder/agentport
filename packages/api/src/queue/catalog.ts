import {
  DATA_DOMAIN_BUILDS_QUEUE,
  DATA_DOMAIN_ENRICHMENTS_QUEUE,
  EVAL_RUNS_QUEUE,
  KNOWLEDGE_JOBS_QUEUE,
  QUEUE_REGISTRY,
  RUNS_QUEUE,
  RUNTIME_ENVIRONMENT_BUILDS_QUEUE,
  SCHEDULE_TRIGGERS_QUEUE,
} from '@agentport/shared';
import type { Queue } from 'bullmq';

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
import { getScheduleQueue } from './schedule.js';

const PRODUCERS: Record<string, (url: string, env: Config['NODE_ENV']) => Queue> = {
  [RUNS_QUEUE]: getQueue,
  [EVAL_RUNS_QUEUE]: getEvalQueue,
  [KNOWLEDGE_JOBS_QUEUE]: getKnowledgeQueue,
  [RUNTIME_ENVIRONMENT_BUILDS_QUEUE]: getRuntimeEnvironmentBuildQueue,
  [DATA_DOMAIN_BUILDS_QUEUE]: getDataDomainBuildQueue,
  [DATA_DOMAIN_ENRICHMENTS_QUEUE]: getDataDomainEnrichmentQueue,
  [SCHEDULE_TRIGGERS_QUEUE]: getScheduleQueue,
};

export function getQueues(redisUrl: string, nodeEnv: Config['NODE_ENV'] = 'development'): Queue[] {
  return QUEUE_REGISTRY.map((entry) =>
    entry.apiMonitored !== null
      ? getMonitoringQueue(entry.name)
      : (PRODUCERS[entry.name]?.(redisUrl, nodeEnv) ?? getMonitoringQueue(entry.name as never)),
  );
}
