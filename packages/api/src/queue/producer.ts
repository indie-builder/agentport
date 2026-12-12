import { closeQueueClients, closeWakeAndChannelPool, detachAllQueues } from './queues.js';
import { shutdownStreamSubscriptions, stopStreamHub } from './streams.js';

export {
  closeQueue,
  configureQueueProducer,
  enqueueWithCompensation,
  getDataDomainBuildQueue,
  getDataDomainEnrichmentQueue,
  getEvalQueue,
  getKnowledgeQueue,
  getMonitoringQueue,
  getQueue,
  getRuntimeEnvironmentBuildQueue,
  isRunCancelRequested,
  lazyQueue,
  openApprovalWake,
  openRunCancelWake,
  publishApprovalWake,
  publishChannelEventSafely,
  publishKnowledgeCancel,
  publishRun,
  publishRunWake,
  requestRunCancel,
} from './queues.js';
export {
  expireRunStream,
  type RunSubscription,
  subscribeChannel,
  subscribeRun,
  subscribeWebhookLive,
} from './streams.js';

export async function closeProducer(): Promise<void> {
  stopStreamHub();
  closeWakeAndChannelPool();
  const closingQueues = Promise.allSettled(detachAllQueues().map((q) => q.close()));
  shutdownStreamSubscriptions();
  await closingQueues;
  await closeQueueClients();
}
