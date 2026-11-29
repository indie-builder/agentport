import { type RunErrorKind, STREAM_TTL_SECONDS } from '@agentport/shared';
import { Effect } from 'effect';

export class DbError {
  readonly _tag = 'DbError';
  constructor(
    readonly message: string,
    readonly cause?: unknown,
  ) {}
}
export class RunFailure {
  readonly _tag = 'RunFailure';
  constructor(
    readonly reason: RunErrorKind,
    readonly message: string,
    readonly cause?: unknown,
  ) {}
}
export const isRetryableFailure = (failure: RunFailure) => failure.reason === 'infra';
export const runProgram = <A, E>(effect: Effect.Effect<A, E>, onError?: (e: E) => void) =>
  Effect.runPromise(effect.pipe(Effect.tapError((e) => Effect.sync(() => onError?.(e)))));

export const appendStreamEvent = (
  redis: {
    send(cmd: string, args: string[]): Promise<unknown>;
    expire(key: string, sec: number): Promise<unknown>;
  },
  key: string,
  event: unknown,
) =>
  Promise.all([
    redis.send('XADD', [key, '*', 'payload', JSON.stringify(event)]),
    redis.expire(key, STREAM_TTL_SECONDS),
  ]);

export function installProcessGuards(logger: { error: (obj: unknown, msg?: string) => void }) {
  let exiting = false;
  const fatal = (kind: string, err: unknown) => {
    logger.error({ err, kind }, 'fatal process error, exiting');
    if (exiting) return;
    exiting = true;
    setTimeout(() => process.exit(1), 100).unref();
  };
  process.on('unhandledRejection', (reason) => fatal('unhandledRejection', reason));
  process.on('uncaughtException', (err) => fatal('uncaughtException', err));
}

type CapOptions = {
  onExceeded?: () => never;
  checkContentLength?: boolean;
  truncate?: boolean;
  onTruncated?: () => void;
};
export async function readCappedBytes(
  response: Pick<Response, 'headers' | 'body'>,
  limit: number,
  label: string,
  options: CapOptions = {},
): Promise<Buffer> {
  const exceeded = (): never => {
    if (options.onExceeded) return options.onExceeded();
    throw new Error(`${label} response exceeds ${limit} bytes`);
  };
  if (
    options.checkContentLength !== false &&
    options.truncate !== true &&
    Number(response.headers.get('content-length') ?? '0') > limit
  ) {
    await response.body?.cancel();
    return exceeded();
  }
  if (!response.body) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of response.body) {
    if (total + chunk.byteLength > limit) {
      if (options.truncate !== true) return exceeded();
      const room = limit - total;
      if (room > 0) chunks.push(chunk.subarray(0, room));
      options.onTruncated?.();
      break;
    }
    total += chunk.byteLength;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export const readCappedText = async (
  response: Pick<Response, 'headers' | 'body'>,
  limit: number,
  label: string,
  options: CapOptions = {},
) => new TextDecoder().decode(await readCappedBytes(response, limit, label, options));
