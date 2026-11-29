import { z } from 'zod';
import { chatEventSchema, sandboxInputCommandSchema, sandboxTaskSchema } from './chat.js';
import * as h from './schema-helpers.js';

const {
  obj: o,
  str: s,
  bool: b,
  int: i,
  reqStr: rs,
  posInt: pi,
  arr: a,
  en,
  lit,
  stringMap: sm,
} = h;

export const WORKSPACE_CONTAINER_DIR = '/workspace';
export const PLUGIN_CACHE_CONTAINER_DIR = '/mnt/plugin-cache';
export const OUTPUTS_CONTAINER_DIR = '/mnt/outputs';
export const INPUTS_CONTAINER_DIR = '/mnt/inputs';
export const CONFIG_CONTAINER_DIR = '/home/node/.claude';
export const MEMORY_CONTAINER_DIR = '/mnt/agent-memory';
export const USER_CONTAINER_DIR = '/mnt/user';
export const SUBAGENT_MEMORY_CONTAINER_DIR = '/workspace/.claude/agent-memory';
export const DEFAULT_SANDBOX_API_URL = 'http://host.docker.internal:3000';
export const DEFAULT_SANDBOX_MAX_FIELD_BYTES = 1024 * 1024;

export const commonEnvSchema = o({
  NODE_ENV: en(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: en(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  REDIS_URL: rs.default('redis://localhost:6379'),
});
export const serviceEnvShape = {
  DATABASE_URL: rs,
  APP_SECRET_KEY: s.min(32),
  ANTHROPIC_BASE_URL: s.optional(),
  WREN_RUNTIME_URL: z.preprocess((v) => (v === '' ? undefined : v), s.url().default('')),
  SANDBOX_IMAGE: rs.default('agentport/sandbox:dev'),
  /** 与宿主机同一路径：worker 把该目录挂进沙盒，路径必须对宿主 daemon 有效。 */
  WORKSPACES_DIR: rs.default('./data/workspaces'),
  KNOWLEDGE_DIR: rs.default('./data/knowledge'),
  KNOWLEDGE_PRIVATE_HOST_ALLOWLIST: s.default(''),
  MODEL_PROVIDER_PRIVATE_HOST_ALLOWLIST: s.default(''),
  WEBHOOK_PRIVATE_HOST_ALLOWLIST: s.default(''),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
};

export function parseEnv<S extends z.ZodType>(
  schema: S,
  env: Record<string, string | undefined>,
): z.output<S> {
  const parsed = schema.safeParse(env);
  if (!parsed.success)
    throw new Error(
      `Invalid environment:\n${parsed.error.issues.map((x) => `${x.path.join('.')}: ${x.message}`).join('\n')}`,
    );
  return parsed.data;
}

export const SUPERVISOR_INPUT_MAX_BYTES = 8 * 1024 * 1024;
export const SUPERVISOR_CANCEL_GRACE_MS = 5_000;
export const APPROVAL_RUN_ID_HEADER = 'x-agentport-run-id';
export const supervisorInputSchema = z.discriminatedUnion('type', [
  o({ type: lit('start'), runId: rs, task: sandboxTaskSchema, env: sm }),
  o({ type: lit('input'), runId: rs, command: sandboxInputCommandSchema }),
  o({ type: lit('cancel'), runId: rs }),
]);
export type SupervisorInput = z.infer<typeof supervisorInputSchema>;
export type SupervisorInputFrame = z.input<typeof supervisorInputSchema>;

export const supervisorOutputSchema = z.discriminatedUnion('type', [
  o({ type: lit('ready') }),
  o({ type: lit('started'), runId: rs }),
  o({ type: lit('event'), runId: rs, event: chatEventSchema }),
  o({ type: lit('stderr'), runId: rs, text: s }),
  o({
    type: lit('settled'),
    runId: rs,
    code: i.nullable(),
    signal: s.nullable(),
    stopped: b,
    error: s.optional(),
  }),
  o({
    type: lit('rejected'),
    runId: s,
    code: en(['BUSY', 'NOT_ACTIVE', 'INVALID_COMMAND', 'SPAWN_FAILED']),
    message: s,
  }),
]);
export type SupervisorOutput = z.infer<typeof supervisorOutputSchema>;

export const SESSION_CLEANUP_REQUEST_CHANNEL = 'session-cleanup:requests';
const SESSION_CLEANUP_ACK_PREFIX = 'session-cleanup:ack:';
export const SESSION_CLEANUP_TIMEOUT_MS = 10_000;
export const sessionCleanupAckChannel = (requestId: string) =>
  `${SESSION_CLEANUP_ACK_PREFIX}${requestId}`;
export const sessionCleanupTargetSchema = o({ conversationId: rs, sandboxIds: a(rs) });
export type SessionCleanupTarget = z.infer<typeof sessionCleanupTargetSchema>;
export const sessionCleanupRequestSchema = o({
  requestId: rs,
  deadline: pi,
  targets: a(sessionCleanupTargetSchema).min(1),
});
export type SessionCleanupRequest = z.infer<typeof sessionCleanupRequestSchema>;
export const sessionCleanupAckSchema = z.discriminatedUnion('ok', [
  o({ requestId: rs, ok: lit(true) }),
  o({ requestId: rs, ok: lit(false), error: s }),
]);
export type SessionCleanupAck = z.infer<typeof sessionCleanupAckSchema>;

export type ExecutionSettlement =
  | { state: 'stopped'; code: number | null; signal: string | null }
  | { state: 'unconfirmed'; error: string };
export interface NdjsonReaderOptions {
  maxBytes?: number;
  onLine: (line: string) => void;
  onOversize?: (maxBytes: number) => void;
}
export interface NdjsonReader {
  push(chunk: string): void;
  flush(): void;
}

export function createNdjsonReader(options: NdjsonReaderOptions): NdjsonReader {
  const maxBytes = options.maxBytes ?? SUPERVISOR_INPUT_MAX_BYTES;
  let [pending, pendingBytes, discarding] = ['', 0, false];
  const reset = () => {
    pending = '';
    pendingBytes = 0;
  };
  const emit = (line: string) => {
    const trimmed = line.trim();
    if (trimmed.length > 0) options.onLine(trimmed);
  };
  const push = (chunk: string) => {
    for (let start = 0; start < chunk.length; ) {
      const nl = chunk.indexOf('\n', start);
      const piece = nl === -1 ? chunk.slice(start) : chunk.slice(start, nl);
      if (discarding) {
        if (nl === -1) return;
        discarding = false;
        reset();
      } else {
        const nextBytes = pendingBytes + h.utf8Bytes(piece);
        const line = pending + piece;
        if (nextBytes > maxBytes) {
          reset();
          if (nl === -1) discarding = true;
          options.onOversize?.(maxBytes);
          if (nl === -1) return;
        } else if (nl === -1) {
          pending = line;
          pendingBytes = nextBytes;
          return;
        } else {
          reset();
          emit(line);
        }
      }
      start = nl + 1;
    }
  };
  const flush = () => {
    const line = discarding ? '' : pending;
    discarding = false;
    reset();
    if (line.length > 0) emit(line);
  };
  return { push, flush };
}
