import { z } from 'zod';
import { DATA_DOMAIN_BUILDS_QUEUE, DATA_DOMAIN_ENRICHMENTS_QUEUE } from './data-domain.js';
import { KNOWLEDGE_JOBS_QUEUE, KNOWLEDGE_SYNC_TRIGGERS_QUEUE } from './knowledge.js';
import { RUNTIME_ENVIRONMENT_BUILDS_QUEUE, SANDBOX_PROBES_QUEUE } from './mcp.js';
import { MAINTENANCE_QUEUE, SCHEDULE_TRIGGERS_QUEUE } from './ops.js';
import { NATIVE_PLUGINS_QUEUE } from './plugin.js';
import { EVAL_RUNS_QUEUE, RUNS_QUEUE } from './schema-helpers.js';

z.config(z.locales.zhCN());

export * from './access.js';
export * from './agent.js';
export * from './channels.js';
export * from './chat.js';
export * from './data-domain.js';
export * from './errors.js';
export * from './governance.js';
export * from './integrations.js';
export * from './knowledge.js';
export * from './mcp.js';
export * from './memory.js';
export * from './openui/index.js';
export * from './ops.js';
export * from './outputs.js';
export * from './plugin.js';
export * from './sandbox-session.js';
export {
  ACTIVE_RUN_STATUSES,
  type ActiveRunStatus,
  ADMIN_PAGE_LIMIT_MAX,
  adminPageQuerySchema,
  bf,
  boolQuery,
  buildRunWebhookEvent,
  CURSOR_MAX_LENGTH,
  type CursorPage,
  cursorPageSchema,
  cursorQuerySchema,
  DEFAULT_JOB_RETENTION,
  decodeCursor,
  EVAL_RUNS_QUEUE,
  encodeCursor,
  expectedUpdatedAtSchema,
  FAILED_RUN_STATUSES,
  FINISHED_RUN_STATUSES,
  idParams,
  intf,
  isActiveJobState,
  isActiveRunStatus,
  isTerminalRunStatus,
  keysMask,
  MARKDOWN_FILE_MAX_BYTES,
  MARKDOWN_FILE_MAX_CODE_POINTS,
  nf,
  nsf,
  offsetPageSchema,
  offsetQuerySchema,
  osf,
  PAGE_LIMIT_DEFAULT,
  PAGE_LIMIT_MAX,
  pageQuerySchema,
  parseJsonAs,
  patchSchema,
  RUN_CANCEL_PAYLOAD,
  RUN_PERSISTED_MAX_BYTES,
  RUN_PERSISTED_MAX_EVENTS,
  RUN_QUEUE_MAX_WAITING,
  RUN_TRANSIENT_MAX_BYTES,
  RUN_TRANSIENT_MAX_EVENTS,
  RUNS_QUEUE,
  type RunErrorKind,
  type RunStatus,
  runCancelKey,
  runEnqueueOptions,
  runErrorKindSchema,
  runEventsConnectionName,
  runStatusSchema,
  runStreamKey,
  runWebhookSourceId,
  SERVER_SHUTDOWN_MESSAGE,
  SHORT_JOB_RETENTION,
  STREAM_INTERRUPTED_MESSAGE,
  STREAM_TTL_SECONDS,
  sf,
  slugSchema,
  TERMINAL_RUN_STATUSES,
  type TerminalRunStatus,
  terminalRunStatusSchema,
  type WireFailureKind,
  wireFailureKindSchema,
} from './schema-helpers.js';
export * from './schemas.js';

export const QUEUE_REGISTRY = [
  { name: RUNS_QUEUE, apiMonitored: null },
  { name: EVAL_RUNS_QUEUE, apiMonitored: null },
  { name: KNOWLEDGE_JOBS_QUEUE, apiMonitored: null },
  { name: KNOWLEDGE_SYNC_TRIGGERS_QUEUE, apiMonitored: true },
  { name: SCHEDULE_TRIGGERS_QUEUE, apiMonitored: null },
  { name: RUNTIME_ENVIRONMENT_BUILDS_QUEUE, apiMonitored: null },
  { name: SANDBOX_PROBES_QUEUE, apiMonitored: true },
  { name: NATIVE_PLUGINS_QUEUE, apiMonitored: true },
  { name: MAINTENANCE_QUEUE, apiMonitored: true },
  { name: DATA_DOMAIN_BUILDS_QUEUE, apiMonitored: null },
  { name: DATA_DOMAIN_ENRICHMENTS_QUEUE, apiMonitored: null },
] as const;
type RegistryEntry = (typeof QUEUE_REGISTRY)[number];
export type MonitoredQueueName = Extract<RegistryEntry, { apiMonitored: true }>['name'];
