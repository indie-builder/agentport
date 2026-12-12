import type { ErrorCode } from '@agentport/shared';
import pino, { type Logger } from 'pino';

export type { Logger } from 'pino';

const REDACT_KEYS = 'token,apiKey,secret,accessToken,refreshToken,idToken,runToken,password,authorization,cookie'.split(
  ',',
);
const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  ...REDACT_KEYS,
  ...REDACT_KEYS.map((k) => `*.${k}`),
  '*.headers.authorization',
  '*.headers.cookie',
];

export const createServiceLogger = (
  i: Record<'env' | 'version' | 'level', string> & { service: 'api' | 'worker'; pretty?: boolean | undefined },
): Logger =>
  pino({
    level: i.level,
    base: { service: i.service, env: i.env, version: i.version },
    redact: { paths: [...REDACT_PATHS], censor: '[REDACTED]' },
    ...(i.pretty === true ? { transport: { target: 'pino-pretty', options: { translateTime: 'SYS:HH:MM:ss' } } } : {}),
  });

export type LogEventMap = {
  'request completed': { route: string; statusCode: number; responseTime: number };
  'slow request': { route: string; statusCode: number; responseTime: number };
  'request failed': { route: string; statusCode: number; responseTime: number; code: ErrorCode };
  'unhandled error': { code: ErrorCode };
  'run enqueued': { runId: string; queue: string };
  'run failed': { runId: string; attemptsMade: number; code?: ErrorCode };
  'queue error': { queue: string };
  'worker started': Record<string, never>;
  'worker stopped': Record<string, never>;
};

export function logEvent<K extends keyof LogEventMap>(
  log: Logger,
  event: K,
  fields: LogEventMap[K],
  level: 'info' | 'warn' | 'error' = 'info',
  extraFields?: Record<string, unknown>,
): void {
  log[level](
    (extraFields === undefined ? fields : { ...extraFields, ...fields }) as Record<string, unknown>,
    event as string,
  );
}

export const runScopedLogger = (
  base: Logger,
  fields: { runId: string } & Partial<Record<'requestId' | 'agentId' | 'conversationId', string | undefined>>,
): Logger => base.child(Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)));

export const requestScopedLogger = (base: Logger, requestId: string): Logger => base.child({ requestId });
