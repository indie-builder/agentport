import { resolve } from 'node:path';

import { createNdjsonReader } from '@agentport/shared';

export function cancelableStream(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  let done = false;
  const chunks = (async function* () {
    try {
      for (let r = await reader.read(); !r.done; r = await reader.read()) yield r.value;
    } finally {
      done = true;
      reader.releaseLock();
    }
  })();
  return { chunks, cancel: () => (done ? undefined : void reader.cancel().catch(() => {})) };
}

export function openNdjson(
  source: AsyncIterable<Uint8Array | string> | ReadableStream<Uint8Array>,
  opts: {
    maxBytes?: number;
    signal?: AbortSignal | undefined;
    onOverflow?: (m: number) => void;
  } = {},
) {
  const src = source instanceof ReadableStream ? cancelableStream(source) : { chunks: source };
  const [lines, waiters] = [[] as string[], [] as Array<(line: string | null) => void>];
  let closed = false;
  const end = () => {
    if (!closed) {
      closed = true;
      for (const w of waiters.splice(0)) w(null);
    }
  };
  const close = () => {
    lines.length = 0;
    if ('cancel' in src) src.cancel();
    end();
  };
  const parser = createNdjsonReader({
    maxBytes: opts.maxBytes ?? Number.POSITIVE_INFINITY,
    onLine: (line) => {
      if (closed) return;
      const w = waiters.shift();
      if (w) w(line);
      else lines.push(line);
    },
    ...(opts.onOverflow ? { onOversize: (m) => !closed && opts.onOverflow?.(m) } : {}),
  });
  if (opts.signal?.aborted) close();
  else opts.signal?.addEventListener('abort', close, { once: true });
  void (async () => {
    const dec = new TextDecoder();
    try {
      for await (const c of src.chunks)
        if (!closed) parser.push(typeof c === 'string' ? c : dec.decode(c, { stream: true }));
      if (!closed) {
        parser.push(dec.decode());
        parser.flush();
      }
    } catch {}
    end();
  })();
  const next = () => {
    const line = lines.shift();
    if (line !== undefined) return Promise.resolve(line);
    return closed ? Promise.resolve(null) : new Promise<string | null>((r) => waiters.push(r));
  };
  return { next, close };
}

export const openStdinLines = () => {
  process.stdin.unref?.();
  return openNdjson(Bun.stdin.stream());
};
export async function readTask(label: string): Promise<unknown> {
  const line = await openStdinLines().next();
  if (line === null) throw new Error(`stdin closed before the ${label} arrived`);
  return JSON.parse(line);
}
export const isEntry = (url: string) =>
  process.argv[1] !== undefined && resolve(process.argv[1]) === Bun.fileURLToPath(url);
