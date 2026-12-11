import type { Logger } from '@agentport/core/logger';
import { SCHEDULE_TRIGGERS_QUEUE, type ScheduleTriggerJob } from '@agentport/shared';
import type { Queue } from 'bullmq';

import type { Config } from '../config.js';
import { closeQueue, configureQueueProducer, lazyQueue } from './producer.js';

let logger: Logger | undefined;

export function configureScheduleLogger(log: Logger): void {
  logger = log;
}

export function getScheduleQueue(
  redisUrl: string,
  _nodeEnv: Config['NODE_ENV'] = 'development',
): Queue<ScheduleTriggerJob> {
  configureQueueProducer(redisUrl, logger);
  return lazyQueue<ScheduleTriggerJob>(SCHEDULE_TRIGGERS_QUEUE);
}

export const closeScheduleQueue = () => closeQueue(SCHEDULE_TRIGGERS_QUEUE);
