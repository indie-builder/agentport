import { resolve } from 'node:path';

import { createNdjsonReader, errorText, SUPERVISOR_INPUT_MAX_BYTES } from '@agentport/shared';

type StreamSrc = AsyncIterable<Uint8Array | string> | ReadableStream<Uint8Array>;

export function pumpStream(
  source: StreamSrc,
  onText: (text: string) => void,
  onFlush?: () => void,
  onError?: (err: unknown) => void,
) {
  const reader = source instanceof ReadableStream ? source.getReader() : null;
  const it = reader ? null : (source as AsyncIterable<Uint8Array | string>)[Symbol.asyncIterator]();
  const pull = reader ? () => reader.read() : () => (it as AsyncIterator<Uint8Array | string>).next();
  let stopped = false;
  let finished = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (!finished) void reader?.cancel().catch(() => {});
  };
  const done = (async () => {
    const dec = new TextDecoder();
    try {
      for (let r = await pull(); !r.done && !stopped; r = await pull())
        onText(typeof r.value === 'string' ? r.value : dec.decode(r.value, { stream: true }));
      if (!stopped) {
        const rest = dec.decode();
        if (rest) onText(rest);
        onFlush?.();
      }
    } catch (err) {
      if (!stopped) {
        if (onError) onError(err);
        else console.error('[sandbox] stream read error:', errorText(err));
      }
    } finally {
      finished = true;
      reader?.releaseLock();
    }
  })();
  return { done, stop };
}

export function pumpNdjson(
  source: StreamSrc,
  opts: {
    maxBytes?: number;
    onLine: (line: string) => void;
    onOverflow?: (m: number) => void;
    onError?: (err: unknown) => void;
  },
) {
  let stopped = false;
  const parser = createNdjsonReader({
    maxBytes: opts.maxBytes ?? Number.POSITIVE_INFINITY,
    onLine: (line) => !stopped && opts.onLine(line),
    ...(opts.onOverflow ? { onOversize: (m) => !stopped && opts.onOverflow?.(m) } : {}),
  });
  const pump = pumpStream(
    source,
    (t) => !stopped && parser.push(t),
    () => !stopped && parser.flush(),
    (err) => {
      if (stopped) return;
      if (opts.onError) opts.onError(err);
      else console.error('[sandbox] ndjson stream error:', errorText(err));
    },
  );
  return { done: pump.done, stop: () => ((stopped = true), pump.stop()) };
}

export const writeJson = (v: unknown) => void process.stdout.write(`${JSON.stringify(v)}\n`);
export async function readTask<T>(
  label: string,
  schema: { safeParse(v: unknown): { success: true; data: T } | { success: false } },
  invalidMessage: string,
): Promise<T> {
  process.stdin.unref?.();
  const line = await new Promise<string>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      p.stop();
      fn();
    };
    const p = pumpNdjson(Bun.stdin.stream(), {
      maxBytes: SUPERVISOR_INPUT_MAX_BYTES,
      onLine: (l) => finish(() => resolve(l)),
      onOverflow: (max) => finish(() => reject(new Error(`${label} exceeds ${max} byte limit`))),
      onError: (err) => finish(() => reject(err instanceof Error ? err : new Error(errorText(err)))),
    });
    void p.done.then(() => finish(() => reject(new Error(`stdin closed before the ${label} arrived`))));
  });
  const parsed = schema.safeParse(JSON.parse(line));
  if (!parsed.success) throw new Error(invalidMessage);
  return parsed.data;
}
export const isEntry = (url: string) =>
  process.argv[1] !== undefined && resolve(process.argv[1]) === Bun.fileURLToPath(url);
