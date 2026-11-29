import type { ProviderErrorKind } from '@agentport/shared';
import type { Logger } from 'pino';
import type { ProxyRequestContext } from './model-proxy-auth.js';

const MAX_SSE_PREFIX_BYTES = 32 * 1024 * 1024;
const FIRST_SSE_EVENTS = new Set([
  'error',
  'content_block_start',
  'content_block_delta',
  'message_delta',
  'message_stop',
]);

export interface SseInspector {
  inspectChunk(chunk: Uint8Array): void;
  firstEvent(): string | undefined;
  incomplete(): boolean;
}

export function createSseInspector(): SseInspector {
  const decoder = new TextDecoder();
  let firstEvent: string | undefined;
  let messageStopped = false;
  let streamError = false;
  let partialLine = '';
  let previousCR = false;
  let event = '';
  let hasData = false;

  return {
    inspectChunk(chunk) {
      const text = decoder.decode(chunk, { stream: true });
      if (!text) return;
      const lines = (previousCR ? text.replace(/^\n/, '') : text).split(/\r\n?|\n/);
      previousCR = text.endsWith('\r');
      const tail = lines.pop() ?? '';
      for (const segment of lines) {
        const line = partialLine + segment;
        partialLine = '';
        if (line === '') {
          if (hasData || event === 'error') {
            if (FIRST_SSE_EVENTS.has(event)) firstEvent ??= event;
            if (event === 'message_stop') messageStopped = true;
            if (event === 'error') streamError = true;
          }
          event = '';
          hasData = false;
        } else if (line === 'event' || line.startsWith('event:')) {
          event = line.slice(6).replace(/^ /, '');
        } else if (line === 'data' || line.startsWith('data:')) {
          hasData = true;
        }
      }
      partialLine = (partialLine + tail).slice(0, 32);
    },
    firstEvent: () => firstEvent,
    incomplete: () => streamError || !messageStopped,
  };
}

export async function readSsePrefix(
  upstreamBody: ReadableStream<Uint8Array> | null,
  inspector: SseInspector,
): Promise<{ prefix: Uint8Array[]; readFailed: boolean }> {
  const prefix: Uint8Array[] = [];
  const reader = upstreamBody?.getReader();
  let prefixBytes = 0;
  let readFailed = false;
  if (reader) {
    try {
      while (inspector.firstEvent() === undefined && prefixBytes < MAX_SSE_PREFIX_BYTES) {
        const { done, value } = await reader.read();
        if (done) break;
        prefix.push(value);
        prefixBytes += value.byteLength;
        inspector.inspectChunk(value);
      }
    } catch {
      readFailed = true;
    } finally {
      reader.releaseLock();
    }
  }
  return { prefix, readFailed };
}

export function createProxyResponseStream(input: {
  upstreamBody: ReadableStream<Uint8Array>;
  prefix: Uint8Array[];
  inspector: SseInspector | undefined;
  abort: AbortController;
  statusCode: number;
  providerId: string | undefined;
  ctx: ProxyRequestContext;
  logger: Logger;
  finalize: () => Promise<void>;
  recordInterrupted: (errorKind: ProviderErrorKind, error: string) => Promise<void>;
}): ReadableStream<Uint8Array> {
  const reader = input.upstreamBody.getReader();
  let downstreamCancelled = false;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of input.prefix) controller.enqueue(chunk);
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          if (!downstreamCancelled) {
            await input.finalize();
            controller.close();
          }
          return;
        }
        input.inspector?.inspectChunk(value);
        if (!downstreamCancelled) controller.enqueue(value);
      } catch (err) {
        if (downstreamCancelled) return;
        if (input.abort.signal.aborted) {
          controller.close();
          return;
        }
        await input.recordInterrupted('network', '上游响应中断');
        input.logger.warn(
          { err, ...input.ctx, providerId: input.providerId, status: input.statusCode },
          'model upstream response interrupted',
        );
        controller.error(err);
      }
    },
    cancel() {
      downstreamCancelled = true;
      input.abort.abort();
      void reader.cancel().catch(() => undefined);
    },
  });
}
