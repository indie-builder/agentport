import { resolve } from 'node:path';
import { createNdjsonReader, SUPERVISOR_INPUT_MAX_BYTES } from '@agentport/shared';
import * as Bun from 'bun';

export function createAsyncQueue<T>() {
  const items: T[] = [];
  const waiters: Array<(value: T | null) => void> = [];
  let ended = false;
  const finish = (): void => {
    if (ended) return;
    ended = true;
    for (const waiter of waiters.splice(0)) waiter(null);
  };
  return {
    push(value: T): boolean {
      if (ended) return false;
      const waiter = waiters.shift();
      if (waiter === undefined) items.push(value);
      else waiter(value);
      return true;
    },
    finish,
    close: () => {
      items.length = 0;
      finish();
    },
    hasPending: () => items.length > 0,
    next: (): Promise<T | null> => {
      const item = items.shift();
      if (item !== undefined) return Promise.resolve(item);
      return ended ? Promise.resolve(null) : new Promise((r) => waiters.push(r));
    },
  };
}

export function streamChunks(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  let released = false;
  return {
    cancel: () => {
      if (!released) void reader.cancel().catch(() => undefined);
    },
    chunks: {
      async *[Symbol.asyncIterator]() {
        try {
          for (let n = await reader.read(); !n.done; n = await reader.read()) yield n.value;
        } finally {
          released = true;
          reader.releaseLock();
        }
      },
    },
  };
}

export function createNdjsonStream(
  input: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array | string>,
  options: {
    maxBytes?: number;
    signal?: AbortSignal;
    onOverflow?: (maxBytes: number) => void;
  } = {},
) {
  const source = 'getReader' in input ? streamChunks(input) : { chunks: input, cancel: undefined };
  const queue = createAsyncQueue<string>();
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    source.cancel?.();
    queue.close();
  };
  const parser = createNdjsonReader({
    maxBytes: options.maxBytes ?? SUPERVISOR_INPUT_MAX_BYTES,
    onLine: (line) => !closed && queue.push(line),
    ...(options.onOverflow && { onOversize: (limit) => !closed && options.onOverflow?.(limit) }),
  });
  if (options.signal?.aborted) close();
  else options.signal?.addEventListener('abort', close, { once: true });

  void (async () => {
    const decoder = new TextDecoder();
    try {
      for await (const chunk of source.chunks) {
        if (closed) break;
        parser.push(typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true }));
      }
      if (!closed) {
        parser.push(decoder.decode());
        parser.flush();
      }
    } catch {
    } finally {
      queue.finish();
    }
  })();

  return { next: queue.next, close };
}

export function createStdinLines() {
  process.stdin.unref?.();
  let stop = (): void => {};
  const stream = createNdjsonStream(Bun.stdin.stream(), {
    onOverflow: (maxBytes) => {
      process.stderr.write(`[stdin] input line exceeds ${maxBytes} bytes\n`);
      stop();
    },
  });
  stop = stream.close;
  return stream;
}

export function isEntryPoint(metaUrl: string): boolean {
  const entry = process.argv[1];
  return entry !== undefined && resolve(entry) === Bun.fileURLToPath(metaUrl);
}
