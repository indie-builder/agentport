import { type ChatEvent, chatEventSchema, parseJsonAs } from '@agentport/shared';
import type { z } from 'zod';

import type { TextDeltaEvent } from './chat-state.js';
import { createFrameBatcher } from './raf-batch.js';

export interface SseHandle {
  readonly source: EventSource;
  close: (flush?: boolean) => void;
}

type SseOpts<T> = {
  isActive?: (() => boolean) | undefined;
  onOpen?: (() => void) | undefined;
  onMessage: (ev: T) => void;
  onError?: ((source: EventSource) => void) | undefined;
  maxNativeRetries?: number | undefined;
  onExhausted?: (() => void) | undefined;
};

export function openSse<T>(url: string, schema: z.ZodType<T>, opts: SseOpts<T>): SseHandle {
  const source = new EventSource(url);
  let closed = false;
  let retries = 0;
  const active = () => !closed && (opts.isActive?.() ?? true);
  const close = () => {
    if (closed) return;
    closed = true;
    source.close();
  };
  source.onopen = () => active() && ((retries = 0), opts.onOpen?.());
  source.onmessage = (msg) => {
    if (!active()) return;
    retries = 0;
    const ev = parseJsonAs(msg.data, schema);
    if (ev) opts.onMessage(ev);
  };
  source.onerror = () => {
    if (!active()) return;
    if (opts.onError) return opts.onError(source);
    if (opts.maxNativeRetries === undefined) return;
    if (source.readyState === EventSource.CONNECTING && retries < opts.maxNativeRetries) {
      retries += 1;
      return;
    }
    close();
    opts.onExhausted?.();
  };
  return { source, close };
}

export function openChatRunStream(
  url: string,
  opts: Omit<SseOpts<ChatEvent>, 'onMessage'> & {
    onFirstEvent?: (() => void) | undefined;
    onDeltas: (deltas: readonly TextDeltaEvent[]) => void;
    onEvent: (ev: ChatEvent) => void;
  },
): SseHandle {
  let first = true;
  const batcher = createFrameBatcher<TextDeltaEvent>((batch) => (opts.isActive?.() ?? true) && opts.onDeltas(batch));
  const { onFirstEvent, onDeltas: _, onEvent, onError, onExhausted, ...base } = opts;
  const handle = openSse(url, chatEventSchema, {
    ...base,
    onMessage: (ev) => {
      if (first) {
        first = false;
        onFirstEvent?.();
      }
      if (ev.type === 'text_delta') return batcher.enqueue(ev);
      batcher.flush();
      onEvent(ev);
    },
    ...(onError ? { onError: (src) => (batcher.flush(), onError(src)) } : {}),
    ...(onExhausted ? { onExhausted: () => (batcher.flush(), onExhausted()) } : {}),
  });
  return {
    source: handle.source,
    close: (flush = false) => {
      if (flush) batcher.flush();
      else batcher.clear();
      handle.close();
    },
  };
}
