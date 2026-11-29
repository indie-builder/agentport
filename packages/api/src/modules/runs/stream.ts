import { STREAM_INTERRUPTED_MESSAGE } from '@agentport/shared';
import type { SSEStreamingApi } from 'hono/streaming';
import type { Logger } from 'pino';
import { subscribeRun } from '../../queue/producer.js';
import { terminalRunEvent, writeChatEvent } from './events.js';

const TERMINAL_RECHECK_MS = 2000;
type TerminalRun = Parameters<typeof terminalRunEvent>[0];
type RelayLoadResult<TRun extends TerminalRun> =
  | { kind: 'run'; run: TRun }
  | { kind: 'unavailable'; reason: 'missing' | 'forbidden' };

export interface RelayRunEventsOptions<TRun extends TerminalRun> {
  stream: SSEStreamingApi;
  signal: AbortSignal;
  runId: string;
  initialRun: TRun;
  domain: {
    load: () => Promise<RelayLoadResult<TRun>>;
    writeUnavailable: (reason: 'missing' | 'forbidden') => Promise<void>;
    guard?: () => Promise<'ok' | 'forbidden' | 'error'>;
    labels: {
      recheckFailed: string;
      writeFailed: string;
      subscribeFailed: string;
      guardFailed?: string;
    };
  };
  log: Logger;
}

export async function relayRunEvents<TRun extends TerminalRun>(
  opts: RelayRunEventsOptions<TRun>,
): Promise<void> {
  const { stream, signal, runId, initialRun, domain, log } = opts;
  await stream.write('retry: 3000\n\n');
  let resolveClosed!: () => void;
  const ended = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  let closed = false;
  let finishing = false;
  let recheckTimer: ReturnType<typeof setTimeout> | undefined;
  const subscriptionAbort = new AbortController();
  let subscription: { close: () => void } | undefined;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    resolveClosed();
    signal.removeEventListener('abort', cleanup);
    if (recheckTimer !== undefined) clearTimeout(recheckTimer);
    subscriptionAbort.abort();
    subscription?.close();
  };
  const finish = () => {
    cleanup();
    void stream.close();
  };
  const finishWith = async (fn: () => Promise<void>) => {
    finishing = true;
    await fn();
    finish();
  };
  const writeTerminal = async (event: NonNullable<ReturnType<typeof terminalRunEvent>>) => {
    await finishWith(async () => {
      try {
        await writeChatEvent(stream, { type: 'replay_truncated', reason: 'terminal_missing' });
        await writeChatEvent(stream, event);
      } catch (err) {
        log.error({ err, runId }, domain.labels.writeFailed);
      }
    });
  };
  const scheduleRecheck = () => {
    if (closed || finishing) return;
    recheckTimer = setTimeout(() => {
      recheckTimer = undefined;
      void recheck();
    }, TERMINAL_RECHECK_MS);
  };
  const recheck = async () => {
    let current: RelayLoadResult<TRun>;
    try {
      current = await domain.load();
    } catch {
      log.warn({ runId }, domain.labels.recheckFailed);
      return scheduleRecheck();
    }
    if (closed || finishing) return;
    if (current.kind === 'unavailable')
      return finishWith(() => domain.writeUnavailable(current.reason));
    const missed = terminalRunEvent(current.run);
    if (!missed) return scheduleRecheck();
    await writeTerminal(missed);
  };

  stream.onAbort(cleanup);
  if (signal.aborted) cleanup();
  else signal.addEventListener('abort', cleanup, { once: true });

  try {
    subscription = await subscribeRun(
      runId,
      async (event) => {
        if (closed || finishing) return;
        if (domain.guard) {
          const verdict = await domain.guard().catch(() => 'error' as const);
          if (verdict === 'error') {
            return finishWith(async () => {
              log.error({ runId }, domain.labels.guardFailed ?? domain.labels.subscribeFailed);
              try {
                await writeChatEvent(stream, {
                  type: 'error',
                  message: STREAM_INTERRUPTED_MESSAGE,
                });
              } catch (writeErr) {
                log.error({ err: writeErr, runId }, domain.labels.writeFailed);
              }
            });
          }
          if (closed || finishing) return;
          if (verdict === 'forbidden') {
            return finishWith(() => domain.writeUnavailable('forbidden'));
          }
        }
        const terminal =
          event.type === 'run_finished' ||
          event.type === 'error' ||
          event.type === 'run_unavailable';
        if (terminal) finishing = true;
        try {
          await writeChatEvent(stream, event);
        } catch (err) {
          log.error({ err, runId }, domain.labels.writeFailed);
          return finish();
        }
        if (terminal) finish();
      },
      subscriptionAbort.signal,
    );
  } catch (err) {
    log.error({ err, runId }, domain.labels.subscribeFailed);
    try {
      await writeChatEvent(stream, { type: 'error', message: STREAM_INTERRUPTED_MESSAGE });
    } catch {}
    return finish();
  }
  if (closed) return subscription.close();
  const finished = terminalRunEvent(initialRun);
  if (finished) return writeTerminal(finished);
  scheduleRecheck();
  await ended;
}
