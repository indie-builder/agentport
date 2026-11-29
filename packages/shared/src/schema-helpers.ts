import { type ZodType, z } from 'zod';

export const MARKDOWN_FILE_MAX_BYTES = 131_072;
export const MARKDOWN_FILE_MAX_CODE_POINTS = 131_072;
export const AGENT_PACKAGE_MAX_UNCOMPRESSED_BYTES = 4_194_304;
export const AGENT_PACKAGE_MAX_ENTRIES = 6_000;

export const idParams = z.object({ id: z.string().min(1) });
export const expectedUpdatedAtSchema = z.iso.datetime().optional();
export const slugSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9-_]*$/, '仅允许小写字母、数字、- 和 _');

export function utf8Bytes(value: string): number {
  let bytes = 0;
  for (const ch of value) {
    const cp = ch.codePointAt(0) ?? 0;
    bytes += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
  }
  return bytes;
}

export interface ParsedUrl {
  username: string;
  password: string;
  hostname: string;
  protocol: string;
  toString(): string;
}
export const hasEmbeddedCredentials = (url: ParsedUrl) => Boolean(url.username || url.password);
declare const URL: new (value: string) => ParsedUrl;
export function parseUrl(value: string): ParsedUrl | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}
export function parseJsonAs<T>(text: string, schema: ZodType<T>): T | null {
  try {
    const parsed = schema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export const str = z.string();
export const bool = z.boolean();
export const num = z.number();
export const reqStr = str.min(1);
export const nullStr = str.nullable();
export const optStr = str.optional();
export const strList = z.array(str);
export const int = num.int();
export const nonNegInt = int.nonnegative();
export const posInt = int.positive();
export const nonNegSafeInt = nonNegInt.safe();
export const nullNum = num.nullable();
export const ns0 = nullStr.default(null);
export const sl0 = strList.default([]);
export const nos = nullStr.optional();
export const bF = bool.default(false);
export const bT = bool.default(true);
export const isoTimestamp = z.iso.datetime();
export const sha256Schema = str.regex(/^[a-f0-9]{64}$/);
export const jsonRecord = z.record(str, z.unknown());
export const stringMap = z.record(str, str);
export const sm0 = stringMap.default({});
export const decisionSchema = z.enum(['approve', 'reject']);
export const httpMethodSchema = z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
export const obj = z.object;
export const strictObj = z.strictObject;
export const arr = z.array;
export const en = z.enum;
export const lit = z.literal;
export const timestamps = { createdAt: str, updatedAt: str };
export const entityMeta = { id: str, ...timestamps };

type SplitKeys<S extends string> = S extends `${infer H} ${infer T}`
  ? (H extends '' ? never : H) | SplitKeys<T>
  : S extends ''
    ? never
    : S;
const fieldsOf = <const S extends string, const T>(keys: S, val: T) =>
  Object.fromEntries(
    keys
      .split(' ')
      .filter(Boolean)
      .map((k) => [k, val]),
  ) as { [K in SplitKeys<S>]: T };
export const sf = <const S extends string>(keys: S) => fieldsOf(keys, str);
export const rsf = <const S extends string>(keys: S) => fieldsOf(keys, reqStr);
export const nsf = <const S extends string>(keys: S) => fieldsOf(keys, nullStr);
export const ns0f = <const S extends string>(keys: S) => fieldsOf(keys, ns0);
export const nosf = <const S extends string>(keys: S) => fieldsOf(keys, nos);
export const osf = <const S extends string>(keys: S) => fieldsOf(keys, optStr);
export const sl0f = <const S extends string>(keys: S) => fieldsOf(keys, sl0);
export const bf = <const S extends string>(keys: S) => fieldsOf(keys, bool);
export const bFf = <const S extends string>(keys: S) => fieldsOf(keys, bF);
export const nf = <const S extends string>(keys: S) => fieldsOf(keys, num);
export const nmf = <const S extends string>(keys: S) => fieldsOf(keys, nullNum);
export const tsf = <const S extends string>(keys: S) => fieldsOf(keys, isoTimestamp);
export const intf = <const S extends string>(keys: S) => fieldsOf(keys, int);
export const nnf = <const S extends string>(keys: S) => fieldsOf(keys, nonNegInt);
export const optf = <const S extends string, T extends ZodType>(keys: S, schema: T) =>
  fieldsOf(keys, schema.optional());
export const nullf = <const S extends string, T extends ZodType>(keys: S, schema: T) =>
  fieldsOf(keys, schema.nullable());
export const keysMask = <const S extends string>(keys: S) => fieldsOf(keys, true as const);
export const desc = <T extends ZodType>(schema: T, text: string) => schema.describe(text);
export const boolQuery = (fallback: 'true' | 'false') =>
  en(['true', 'false'])
    .default(fallback)
    .transform((v) => v === 'true');
export const intLimit = (min: number, max: number, def?: number) => {
  const s = z.coerce.number().int().min(min).max(max);
  return def !== undefined ? s.default(def) : s;
};

export const trimmedStr = (max: number) => str.trim().min(1).max(max);
export const nonBlankStr = (max: number, message = '不能为空') =>
  reqStr.max(max).refine((v) => v.trim().length > 0, { message });
export const noNewlineStr = (max: number) =>
  reqStr.max(max).refine((v) => !/[\r\n]/.test(v), '显示名不能包含换行');
export const relativePathSchema = (max: number, message: string) =>
  reqStr
    .max(max)
    .regex(/^(?!.*(?:^|\/)\.{1,2}(?:\/|$))[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/, message);
export const maxUtf8Bytes = (limit: number) => (value: string) => utf8Bytes(value) <= limit;
export const hasNoUrlCredentials = (value: string) => {
  const url = parseUrl(value);
  return url !== null && !hasEmbeddedCredentials(url);
};

type UnwrapDefault<T extends z.core.SomeType> = T extends z.ZodDefault<infer Inner> ? Inner : T;
type OptionalPatchField<T extends z.core.SomeType> =
  UnwrapDefault<T> extends z.ZodOptional<infer _>
    ? UnwrapDefault<T>
    : z.ZodOptional<UnwrapDefault<T>>;
export function patchSchema<Shape extends z.ZodRawShape>(schema: z.ZodObject<Shape>) {
  return z.object(
    Object.fromEntries(
      Object.entries(schema.shape).map(([key, field]) => {
        const u = field instanceof z.ZodDefault ? field.unwrap() : field;
        return [key, u instanceof z.ZodOptional ? u : z.optional(u)];
      }),
    ) as { [K in keyof Shape]: OptionalPatchField<Shape[K]> },
  );
}

export const PAGE_LIMIT_DEFAULT = 50;
export const PAGE_LIMIT_MAX = 100;
export const ADMIN_PAGE_LIMIT_MAX = 200;
export const CURSOR_MAX_LENGTH = 16384;
const limitField = (max = PAGE_LIMIT_MAX, fallback = PAGE_LIMIT_DEFAULT) =>
  z.coerce.number().int().min(1).max(max).default(fallback);
export const cursorQuerySchema = (options?: { max?: number; default?: number }) =>
  z.object({
    cursor: str.min(1).max(CURSOR_MAX_LENGTH).optional(),
    limit: limitField(options?.max, options?.default),
  });
export const pageQuerySchema = cursorQuerySchema();
export const adminPageQuerySchema = cursorQuerySchema({ max: ADMIN_PAGE_LIMIT_MAX });
export const offsetQuerySchema = (options?: { max?: number }) =>
  z.object({ limit: limitField(options?.max), offset: z.coerce.number().int().min(0).default(0) });
export const cursorPageSchema = <T extends ZodType>(itemSchema: T) =>
  z.object({ items: z.array(itemSchema), nextCursor: nullStr });
export const offsetPageSchema = <T extends ZodType>(itemSchema: T) =>
  z.object({ items: z.array(itemSchema), total: int });
export type CursorPage<T> = z.infer<ReturnType<typeof cursorPageSchema<ZodType<T>>>>;

declare const TextEncoder: new () => { encode: (input: string) => Uint8Array };
declare const TextDecoder: new () => { decode: (input: Uint8Array) => string };
declare function btoa(input: string): string;
declare function atob(input: string): string;
function toBase64Url(text: string): string {
  const binary = Array.from(new TextEncoder().encode(text), (byte) =>
    String.fromCharCode(byte),
  ).join('');
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export const encodeCursor = (parts: readonly string[]) => toBase64Url(JSON.stringify(parts));
export function decodeCursor(cursor: string, expectedParts: number): string[] | null {
  try {
    const b64 = cursor.replace(/-/g, '+').replace(/_/g, '/');
    const bytes = Uint8Array.from(atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4)), (c) =>
      c.charCodeAt(0),
    );
    const text = new TextDecoder().decode(bytes);
    if (toBase64Url(text) !== cursor) return null;
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed) &&
      parsed.length === expectedParts &&
      parsed.every((p) => typeof p === 'string')
      ? (parsed as string[])
      : null;
  } catch {
    return null;
  }
}

export const RUNS_QUEUE = 'agent-runs';
export const EVAL_RUNS_QUEUE = 'eval-runs';
export const RUN_CANCEL_PAYLOAD = '1';
export const STREAM_TTL_SECONDS = 3600;
export const STREAM_INTERRUPTED_MESSAGE = '事件流中断，请刷新页面或重试';
export const SERVER_SHUTDOWN_MESSAGE = 'Server shutting down';
export const RUN_QUEUE_MAX_WAITING = 100;
export const DEFAULT_JOB_RETENTION = { removeOnComplete: 100, removeOnFail: 200 } as const;
export const SHORT_JOB_RETENTION = { removeOnComplete: 50, removeOnFail: 50 } as const;
export const RUN_TRANSIENT_MAX_EVENTS = 2_000;
export const RUN_TRANSIENT_MAX_BYTES = 32 * 1024 * 1024;
export const RUN_PERSISTED_MAX_EVENTS = 2_000;
export const RUN_PERSISTED_MAX_BYTES = 32 * 1024 * 1024;

const ACTIVE_JOB_STATES: ReadonlySet<string> = new Set(
  'waiting active delayed prioritized waiting-children'.split(' '),
);
export const isActiveJobState = (state: string) => ACTIVE_JOB_STATES.has(state);
export const runStreamKey = (runId: string) => `run:${runId}:events`;
export const runEventsConnectionName = (runId: string) => `run-events:${runId}`;
export const runCancelKey = (runId: string) => `run:${runId}:cancel`;
export const jobEnqueueOptions = (jobId: string, attempts = 1, backoffDelay?: number) => ({
  jobId,
  attempts,
  ...(backoffDelay !== undefined && {
    backoff: { type: 'exponential' as const, delay: backoffDelay },
  }),
  ...DEFAULT_JOB_RETENTION,
});
export const runEnqueueOptions = (jobId: string) => jobEnqueueOptions(jobId, 2, 5_000);

export const runStatusSchema = en([
  'queued',
  'running',
  'succeeded',
  'failed',
  'cancelled',
  'timeout',
]);
export type RunStatus = z.infer<typeof runStatusSchema>;
export const terminalRunStatusSchema = runStatusSchema.extract([
  'succeeded',
  'failed',
  'cancelled',
  'timeout',
]);
export type TerminalRunStatus = z.infer<typeof terminalRunStatusSchema>;
export const ACTIVE_RUN_STATUSES = ['queued', 'running'] as const;
export type ActiveRunStatus = (typeof ACTIVE_RUN_STATUSES)[number];
export const TERMINAL_RUN_STATUSES = terminalRunStatusSchema.options;
export const FINISHED_RUN_STATUSES = terminalRunStatusSchema.exclude(['cancelled']).options;
export const FAILED_RUN_STATUSES = terminalRunStatusSchema.extract(['failed', 'timeout']).options;

export const runWebhookSourceId = (runId: string, status: TerminalRunStatus) =>
  `run:${runId}:${status}`;
export const buildRunWebhookEvent = (
  input: { status: TerminalRunStatus; error?: string | null | undefined },
  row: { id: string; agentId: string; conversationId: string },
) =>
  ({
    eventType: input.status === 'succeeded' ? 'run.completed' : 'run.failed',
    sourceId: runWebhookSourceId(row.id, input.status),
    payload: JSON.stringify({
      runId: row.id,
      agentId: row.agentId,
      conversationId: row.conversationId,
      status: input.status,
      error: input.status === 'succeeded' ? null : (input.error ?? null),
    }),
  }) as const;

export const isActiveRunStatus = (status: string | null | undefined): status is ActiveRunStatus =>
  status != null && (ACTIVE_RUN_STATUSES as readonly string[]).includes(status);
export const isTerminalRunStatus = (
  status: string | null | undefined,
): status is TerminalRunStatus =>
  status != null && (TERMINAL_RUN_STATUSES as readonly string[]).includes(status);

export const runErrorKindSchema = en(['cancelled', 'timeout', 'sandbox', 'agent', 'infra']);
export type RunErrorKind = z.infer<typeof runErrorKindSchema>;
export const wireFailureKindSchema = runErrorKindSchema.extract(['agent', 'infra', 'cancelled']);
export type WireFailureKind = z.infer<typeof wireFailureKindSchema>;
