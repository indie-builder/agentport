export type SseEvent = {
  id?: string | undefined;
  event?: string | undefined;
  retry?: number | undefined;
  data: string;
};

export interface ParseSseOptions {
  onRetry?: ((retryMs: number) => void) | undefined;
  onActivity?: (() => void) | undefined;
  signal?: AbortSignal | undefined;
}

export async function* parseSseStream(
  body: ReadableStream<Uint8Array>,
  opts?: ParseSseOptions,
): AsyncGenerator<SseEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let id: string | undefined;
  let event: string | undefined;
  let retry: number | undefined;
  let data: string[] = [];

  const flush = (): SseEvent | null => {
    const out = data.length
      ? {
          ...(id !== undefined ? { id } : {}),
          ...(event !== undefined ? { event } : {}),
          ...(retry !== undefined ? { retry } : {}),
          data: data.join('\n'),
        }
      : null;
    id = event = undefined;
    if (out) retry = undefined;
    data = [];
    return out;
  };

  const onLine = (raw: string): SseEvent | null => {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (!line) return flush();
    if (line.startsWith(':')) return null;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    const rest = colon === -1 ? '' : line.slice(colon + 1);
    const val = rest.startsWith(' ') ? rest.slice(1) : rest;
    if (field === 'data') data.push(val);
    else if (field === 'event') event = val;
    else if (field === 'id' && !val.includes('\0')) id = val;
    else if (field === 'retry' && /^\d+$/.test(val)) {
      const ms = Number(val);
      if (Number.isSafeInteger(ms)) {
        retry = ms;
        opts?.onRetry?.(ms);
      }
    }
    return null;
  };

  const abortErr = () => opts?.signal?.reason ?? new DOMException('Aborted', 'AbortError');
  const onAbort = () => {
    void reader.cancel(opts?.signal?.reason).catch(() => undefined);
  };
  let completed = false;
  try {
    if (opts?.signal) {
      if (opts.signal.aborted) {
        onAbort();
        throw abortErr();
      }
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }
    for (;;) {
      const { value, done } = await reader.read();
      if (opts?.signal?.aborted) throw abortErr();
      if (done) break;
      opts?.onActivity?.();
      const lines = (buffer + decoder.decode(value, { stream: true })).split('\n');
      buffer = lines.pop() ?? '';
      for (const raw of lines) {
        const ev = onLine(raw);
        if (ev) yield ev;
      }
    }
    buffer += decoder.decode();
    const tail = (buffer ? onLine(buffer) : null) ?? flush();
    if (tail) yield tail;
    completed = true;
  } finally {
    opts?.signal?.removeEventListener('abort', onAbort);
    if (!completed) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
