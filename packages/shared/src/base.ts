import { z } from 'zod';

import * as Z from './z.js';

const { T, E, F, arr, i, iso, ne, obj, s, sn, tr } = Z;
type Inf<T extends z.ZodType> = Z.Inf<T>;

export {
  ADMIN_PAGE_LIMIT_MAX,
  ERROR_META,
  type ErrorCode,
  PAGE_LIMIT_DEFAULT,
  runErrorKindSchema,
  runStatusSchema,
} from './z.js';

export const MARKDOWN_FILE_MAX_BYTES = 131_072;
export const MARKDOWN_FILE_MAX_CODE_POINTS = 131_072;
export function parseJsonAs<T>(text: string, schema: z.ZodType<T>): T | null {
  try {
    const parsed = schema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export const idParams = T('id:ne');
export const expectedUpdatedAtSchema = iso.optional();
export const slugSchema = ne.max(64).regex(/^[a-z0-9][a-z0-9-_]*$/, '仅允许小写字母、数字、- 和 _');
export const cronSchema = tr.refine((v) => v.split(/\s+/).length === 5, 'cron 需要 5 段：分 时 日 月 周');
export const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
export const hasErrorCode = (error: unknown, code: string): boolean =>
  error instanceof Error && 'code' in error && error.code === code;
export const HTTP_URL_ONLY_MESSAGE = '仅支持 http/https 地址';
export const URL_CREDENTIALS_MESSAGE = 'URL不能包含账号密码，请通过加密headers配置凭证';
export const IDEMPOTENCY_KEY_MAX_LENGTH = 200;
export const IDEMPOTENCY_KEY_INVALID_MESSAGE = 'Idempotency-Key 长度须在 1 到 200 个字符之间且不能包含控制字符';
export const IDEMPOTENCY_CONFLICT_MESSAGE = '同一幂等键已用于不同的请求';
export const IDEMPOTENCY_IN_PROGRESS_MESSAGE = '同一幂等键的请求仍在处理中，请稍后重试';
export function isValidIdempotencyKey(value: string): boolean {
  if (value.length < 1 || value.length > IDEMPOTENCY_KEY_MAX_LENGTH) return false;
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}
export const idempotencyKeySchema = s
  .min(1, IDEMPOTENCY_KEY_INVALID_MESSAGE)
  .max(IDEMPOTENCY_KEY_MAX_LENGTH, IDEMPOTENCY_KEY_INVALID_MESSAGE)
  .refine(isValidIdempotencyKey, IDEMPOTENCY_KEY_INVALID_MESSAGE);

export const METADATA_MAX_KEYS = 20;
const metadataKeySchema = s
  .min(1)
  .max(40)
  .regex(/^[a-zA-Z0-9_.-]+$/, 'metadata 键名仅支持字母、数字、_、. 和 -');
export const metadataSchema = z
  .record(metadataKeySchema, s.max(500))
  .refine((v) => Object.keys(v).length <= METADATA_MAX_KEYS, `metadata 最多支持 ${METADATA_MAX_KEYS} 个键`);
export type Metadata = Inf<typeof metadataSchema>;

export const problemSchema = T(
  'message,requestId,status:i,retryable:b,path:so,resource:so,resourceId:so,hint:so,docUrl:so',
  {
    code: Z.errorCodeSchema,
    errors: arr(T('path,message')).optional(),
  },
);
export type Problem = Inf<typeof problemSchema>;

export const pageQuerySchema = Z.cursorQuerySchema();
export const adminPageQuerySchema = Z.cursorQuerySchema({ max: Z.ADMIN_PAGE_LIMIT_MAX });
export const offsetQuerySchema = (options?: { max?: number }) =>
  obj({
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(options?.max ?? Z.PAGE_LIMIT_MAX)
      .default(Z.PAGE_LIMIT_DEFAULT),
    offset: z.coerce.number().int().min(0).default(0),
  });
export const cursorPageSchema = <T extends z.ZodType>(itemSchema: T) => obj({ items: arr(itemSchema), nextCursor: sn });
export const offsetPageSchema = <T extends z.ZodType>(itemSchema: T) => obj({ items: arr(itemSchema), total: i });
export type CursorPage<T> = z.infer<ReturnType<typeof cursorPageSchema<z.ZodType<T>>>>;

declare const TextEncoder: new () => { encode: (input: string) => Uint8Array };
declare const TextDecoder: new () => { decode: (input: Uint8Array) => string };
declare function btoa(input: string): string;
declare function atob(input: string): string;
const toBase64Url = (text: string): string =>
  btoa(Array.from(new TextEncoder().encode(text), (byte) => String.fromCharCode(byte)).join(''))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
export const encodeCursor = (parts: readonly string[]): string => toBase64Url(JSON.stringify(parts));
export function decodeCursor(cursor: string, expectedParts: number): string[] | null {
  try {
    const b64 = cursor.replace(/-/g, '+').replace(/_/g, '/');
    const binary = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
    const text = new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
    if (toBase64Url(text) !== cursor) return null;
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed) && parsed.length === expectedParts && parsed.every((p) => typeof p === 'string')
      ? (parsed as string[])
      : null;
  } catch {
    return null;
  }
}

export const DEFAULT_SANDBOX_API_URL = 'http://host.docker.internal:3000';
export const DEFAULT_SANDBOX_MAX_FIELD_BYTES = 1024 * 1024;
export const SUPERVISOR_INPUT_MAX_BYTES = 8 * 1024 * 1024;
export const commonEnvSchema = T(
  'NODE_ENV:e=development:development|test|production,LOG_LEVEL:e=info:fatal|error|warn|info|debug|trace',
  {
    REDIS_URL: ne.default('redis://localhost:6379'),
  },
);
export const serviceEnvShape = {
  DATABASE_URL: ne,
  APP_SECRET_KEY: s.min(32),
  ANTHROPIC_BASE_URL: s.optional(),
  WREN_RUNTIME_URL: z.preprocess((v) => (v === '' ? undefined : v), s.url().default('')),
  SANDBOX_IMAGE: ne.default('agentport/sandbox:dev'),
  WORKSPACES_DIR: ne.default('./data/workspaces'),
  KNOWLEDGE_DIR: ne.default('./data/knowledge'),
  ...F(
    'KNOWLEDGE_PRIVATE_HOST_ALLOWLIST,MODEL_PROVIDER_PRIVATE_HOST_ALLOWLIST,WEBHOOK_PRIVATE_HOST_ALLOWLIST',
    s.default(''),
  ),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
};
export function parseEnv<S extends z.ZodType>(schema: S, env: Record<string, string | undefined>): z.output<S> {
  const parsed = schema.safeParse(env);
  if (!parsed.success)
    throw new Error(
      `Invalid environment:\n${parsed.error.issues.map((x) => `${x.path.join('.')}: ${x.message}`).join('\n')}`,
    );
  return parsed.data;
}

const queueCountsSchema = T('waiting:i,active:i,completed:i,failed:i,delayed:i,oldestWaitingMs:in');
export type QueueCounts = Inf<typeof queueCountsSchema>;
const healthMetricsSchema = obj({
  process: T('uptimeSeconds:n,memoryRssBytes:n,bunVersion'),
  ...F('queue,knowledgeQueue', queueCountsSchema.nullable()),
  db: T('connected:b,pingMs:nn,maxConnections:in'),
  redis: T('pingMs:n').nullable(),
});
export type HealthMetrics = Inf<typeof healthMetricsSchema>;

export type RunStatus = Inf<typeof Z.runStatusSchema>;
export type TerminalRunStatus = Inf<typeof Z.terminalRunStatusSchema>;
export const ACTIVE_RUN_STATUSES = ['queued', 'running'] as const;
export const TERMINAL_RUN_STATUSES = Z.terminalRunStatusSchema.options;
export const FINISHED_RUN_STATUSES = Z.terminalRunStatusSchema.exclude(['cancelled']).options;
export const FAILED_RUN_STATUSES = Z.terminalRunStatusSchema.extract(['failed', 'timeout']).options;
export const isActiveRunStatus = (status: string | null | undefined): status is (typeof ACTIVE_RUN_STATUSES)[number] =>
  status != null && (ACTIVE_RUN_STATUSES as readonly string[]).includes(status);
export const isTerminalRunStatus = (status: string | null | undefined): status is TerminalRunStatus =>
  status != null && (TERMINAL_RUN_STATUSES as readonly string[]).includes(status);
export type RunErrorKind = Inf<typeof Z.runErrorKindSchema>;
export type WireFailureKind = Inf<typeof Z.wireFailureKindSchema>;
export const runTriggerSchema = E('chat,mcp,schedule,event,review,channel');
export type RunTrigger = Inf<typeof runTriggerSchema>;
export const WEBHOOK_API_VERSION = '2026-06-01';
export const WEBHOOK_SIGNATURE_HEADER = 'Agentport-Signature';

const RUN_TERMINAL_WEBHOOK_EVENTS = {
  succeeded: 'run.completed',
  failed: 'run.failed',
  cancelled: 'run.cancelled',
  timeout: 'run.timeout',
} as const satisfies Record<TerminalRunStatus, string>;

export const runTerminalWebhookEventType = (status: TerminalRunStatus) => RUN_TERMINAL_WEBHOOK_EVENTS[status];

export const buildWebhookEventEnvelope = (input: {
  id: string;
  type: string;
  createdAt?: string;
  data: Record<string, unknown>;
}) => ({
  id: input.id,
  object: 'event' as const,
  type: input.type,
  apiVersion: WEBHOOK_API_VERSION,
  createdAt: input.createdAt ?? new Date().toISOString(),
  data: input.data,
});

export const runWebhookSourceId = (runId: string, status: TerminalRunStatus): string => `run:${runId}:${status}`;
export const buildRunWebhookEvent = (
  input: { status: TerminalRunStatus; error?: string | null | undefined; eventId: string; createdAt?: string },
  row: { id: string; agentId: string; conversationId: string; metadata?: Record<string, string> | null | undefined },
) => {
  const eventType = runTerminalWebhookEventType(input.status);
  return {
    eventId: input.eventId,
    eventType,
    sourceId: runWebhookSourceId(row.id, input.status),
    payload: JSON.stringify(
      buildWebhookEventEnvelope({
        id: input.eventId,
        type: eventType,
        ...(input.createdAt ? { createdAt: input.createdAt } : {}),
        data: {
          runId: row.id,
          agentId: row.agentId,
          conversationId: row.conversationId,
          status: input.status,
          error: input.status === 'succeeded' ? null : (input.error ?? null),
          metadata: row.metadata ?? {},
        },
      }),
    ),
  } as const;
};

export interface NdjsonReader {
  push(chunk: string): void;
  flush(): void;
}
export function createNdjsonReader(options: {
  maxBytes?: number;
  onLine: (line: string) => void;
  onOversize?: (maxBytes: number) => void;
}): NdjsonReader {
  const maxBytes = options.maxBytes ?? SUPERVISOR_INPUT_MAX_BYTES;
  let pending = '',
    pendingBytes = 0,
    discarding = false;
  const reset = () => {
    pending = '';
    pendingBytes = 0;
  };
  const emit = (line: string) => {
    const t = line.trim();
    if (t) options.onLine(t);
  };
  return {
    push(chunk: string) {
      for (let start = 0; start < chunk.length;) {
        const nl = chunk.indexOf('\n', start);
        if (nl === -1) {
          if (!discarding) {
            const piece = chunk.slice(start),
              next = pendingBytes + Z.utf8Bytes(piece);
            if (next > maxBytes) {
              discarding = true;
              reset();
              options.onOversize?.(maxBytes);
            } else {
              pending += piece;
              pendingBytes = next;
            }
          }
          return;
        }
        const piece = chunk.slice(start, nl);
        start = nl + 1;
        if (discarding) {
          discarding = false;
          reset();
          continue;
        }
        const total = pendingBytes + Z.utf8Bytes(piece),
          line = pending + piece;
        reset();
        if (total > maxBytes) options.onOversize?.(maxBytes);
        else emit(line);
      }
    },
    flush() {
      if (discarding) {
        discarding = false;
        reset();
        return;
      }
      if (!pending) return;
      const line = pending;
      reset();
      emit(line);
    },
  };
}

const mask = (secret: string) => (secret.length > 4 ? `${secret.slice(0, 4)}***` : '***');
const BEARER_RE = /(\bBearer\s+)(?=[A-Za-z0-9._~+/=-]{8})([A-Za-z0-9._~+/=-]+)/gi;
const PROVIDER_RES = [
  /\bsk-(?=[A-Za-z0-9_-]{10})[A-Za-z0-9_-]+/g,
  /\bghp_(?=[A-Za-z0-9_-]{16})[A-Za-z0-9_-]+/g,
  /\batk_(?=[A-Za-z0-9_-]{8})[A-Za-z0-9_-]+/g,
  /\bwhsec_(?=[A-Za-z0-9_-]{8})[A-Za-z0-9_-]+/g,
] as const;
export const SECRET_PATTERNS = { bearer: BEARER_RE, providerKeys: PROVIDER_RES } as const;
const ASSIGN_RE = /\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|KEY)[A-Za-z0-9_]*)=("[^"\n]*"|'[^'\n]*'|[^\s,;&]+)/gi;
export function redactSecrets(text: string): string {
  const s1 = text.replace(BEARER_RE, (_, p: string, tok: string) => `${p}${mask(tok)}`);
  return PROVIDER_RES.reduce((acc, re) => acc.replace(re, mask), s1)
    .replace(ASSIGN_RE, (_, key: string, value: string) => {
      const q = value[0] === '"' || value[0] === "'" ? value[0] : '';
      return `${key}=${q}${mask(q ? value.slice(1, -1) : value)}${q}`;
    })
    .replace(/[A-Za-z0-9_-]+/g, (m) =>
      m.length >= 32 && /[a-z]/.test(m) && /[A-Z]/.test(m) && /\d/.test(m) ? mask(m) : m,
    );
}
const redactVal = (v: unknown): unknown =>
  typeof v === 'string'
    ? redactSecrets(v)
    : Array.isArray(v)
      ? v.map(redactVal)
      : v !== null && typeof v === 'object'
        ? Object.fromEntries(Object.entries(v).map(([k, item]) => [k, redactVal(item)]))
        : v;
export function redactJson(json: string): string {
  try {
    return JSON.stringify(redactVal(JSON.parse(json)));
  } catch {
    return redactSecrets(json);
  }
}
