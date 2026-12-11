export type SseEvent = { id?: string | undefined; event?: string | undefined; data: string };

export async function* parseSseStream(body: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let id: string | undefined;
  let event: string | undefined;
  let data: string[] = [];

  const flush = (): SseEvent | null => {
    const out = data.length
      ? { ...(id !== undefined ? { id } : {}), ...(event !== undefined ? { event } : {}), data: data.join('\n') }
      : null;
    id = event = undefined;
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
    return null;
  };

  let completed = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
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
    if (!completed) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
