export const RUNS_QUEUE = 'agent-runs';
export const EVAL_RUNS_QUEUE = 'eval-runs';
export const RUN_CANCEL_PAYLOAD = '1';
export const RUN_WAKE_PAYLOAD = '1';
export const APPROVAL_LONG_POLL_MAX_MS = 25_000;
const ACTIVE_JOB_STATES: ReadonlySet<string> = new Set([
  'waiting',
  'active',
  'delayed',
  'prioritized',
  'waiting-children',
]);
export const isActiveJobState = (state: string): boolean => ACTIVE_JOB_STATES.has(state);
export const STREAM_TTL_SECONDS = 3600;
export const STREAM_TERMINAL_TTL_SECONDS = 60;
export const SSE_HEARTBEAT_MS = 15_000;
export const USER_EVENTS_HEARTBEAT_MS = 25_000;
export const CHAT_PREWARM_COOLDOWN_MS = 5_000;
export const STAGED_ATTACHMENT_TTL_MS = 3_600_000;
export const CHAT_PREWARM_CHANNEL = 'agentport:chat:prewarm';
export const userEventsChannel = (businessId: string): string => `agentport:user:events:${businessId}`;
export const STREAM_INTERRUPTED_MESSAGE = '事件流中断，请刷新页面或重试';
export const SERVER_SHUTDOWN_MESSAGE = 'Server shutting down';
export const RUN_QUEUE_MAX_WAITING = 100;
export const DEFAULT_JOB_RETENTION = { removeOnComplete: 100, removeOnFail: 200 } as const;
export const SHORT_JOB_RETENTION = { removeOnComplete: 50, removeOnFail: 50 } as const;
export const RUN_TRANSIENT_MAX_EVENTS = 2_000;
export const RUN_TRANSIENT_MAX_BYTES = 4 * 1024 * 1024;
export const RUN_PERSISTED_MAX_EVENTS = 2_000;
export const RUN_PERSISTED_MAX_BYTES = 32 * 1024 * 1024;
export const RUN_STREAM_MAXLEN = RUN_TRANSIENT_MAX_EVENTS + RUN_PERSISTED_MAX_EVENTS;
export const WEBHOOK_LIVE_STREAM_MAXLEN = 1_000;
const REDIS_STREAM_ID_RE = /^\d+-\d+$/;
export const isRedisStreamId = (value: string): boolean => REDIS_STREAM_ID_RE.test(value);
export const runStreamKey = (runId: string): string => `run:${runId}:events`;
export const runEventsConnectionName = (runId: string): string => `run-events:${runId}`;
export const webhookLiveStreamKey = (ownerBusinessId: string): string => `webhook:live:${ownerBusinessId}:events`;
export const webhookLiveConnectionName = (ownerBusinessId: string): string => `webhook-live:${ownerBusinessId}`;
export const runCancelKey = (runId: string): string => `run:${runId}:cancel`;
export const runWakeKey = (runId: string): string => `run:${runId}:wake`;
export const approvalWakeKey = (approvalId: string): string => `approval:${approvalId}:wake`;
export const runEnqueueOptions = (jobId: string) => ({
  jobId,
  attempts: 2,
  backoff: { type: 'exponential', delay: 5_000 },
  ...DEFAULT_JOB_RETENTION,
});
