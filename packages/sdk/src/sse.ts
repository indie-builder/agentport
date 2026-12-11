export interface SseEvent {
  id?: string | undefined;
  event?: string | undefined;
  data: string;
}

function parseSseField(line: string): { field: string; value: string } {
  const colon = line.indexOf(':');
  if (colon === -1) return { field: line, value: '' };
  const field = line.slice(0, colon);
  const raw = line.slice(colon + 1);
  return { field, value: raw.startsWith(' ') ? raw.slice(1) : raw };
}

/**
 * Parses a standard Server-Sent Events byte stream into discrete event objects.
 */
export async function* parseSseStream(body: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let currentId: string | undefined;
  let currentEvent: string | undefined;
  let dataLines: string[] = [];

  const flushEvent = (): SseEvent | null => {
    if (dataLines.length === 0) {
      currentId = undefined;
      currentEvent = undefined;
      return null;
    }
    const event: SseEvent = {
      ...(currentId !== undefined ? { id: currentId } : {}),
      ...(currentEvent !== undefined ? { event: currentEvent } : {}),
      data: dataLines.join('\n'),
    };
    currentId = undefined;
    currentEvent = undefined;
    dataLines = [];
    return event;
  };

  const processLine = (rawLine: string): SseEvent | null => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') return flushEvent();
    if (line.startsWith(':')) return null;

    const { field, value } = parseSseField(line);
    if (field === 'data') {
      dataLines.push(value);
    } else if (field === 'event') {
      currentEvent = value;
    } else if (field === 'id' && !value.includes('\0')) {
      currentId = value;
    }
    return null;
  };

  let completed = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      for (let start = 0; start < buffer.length;) {
        const nl = buffer.indexOf('\n', start);
        if (nl === -1) {
          buffer = buffer.slice(start);
          start = buffer.length;
          break;
        }
        const ev = processLine(buffer.slice(start, nl));
        if (ev) yield ev;
        start = nl + 1;
        if (start === buffer.length) {
          buffer = '';
        }
      }
    }
    buffer += decoder.decode();
    if (buffer.length > 0) {
      const ev = processLine(buffer);
      if (ev) yield ev;
    }
    const trailing = flushEvent();
    if (trailing) yield trailing;
    completed = true;
  } finally {
    if (!completed) {
      await reader.cancel().catch(() => undefined);
    }
    reader.releaseLock();
  }
}
