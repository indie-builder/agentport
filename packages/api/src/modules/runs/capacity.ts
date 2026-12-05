import { fail } from '@agentport/core';
import { RUN_QUEUE_MAX_WAITING } from '@agentport/shared';

import { getQueue } from '../../queue/producer.js';

type WaitingQueue = { getWaitingCount(): Promise<number> };
export async function requireRunQueueCapacity(
  msg = '运行队列已满，请稍后重试',
  queues: readonly WaitingQueue[] = [getQueue()],
) {
  const counts = await Promise.all(queues.map((q) => q.getWaitingCount()));
  if (counts.some((n) => n > RUN_QUEUE_MAX_WAITING)) fail('SERVICE_UNAVAILABLE', msg);
}
