import { type ChatEvent, STREAM_INTERRUPTED_MESSAGE } from '@agentport/shared';
import type { SSEStreamingApi } from 'hono/streaming';
import type { Logger } from 'pino';
import { subscribeRun } from '../../queue/producer.js';
import { terminalRunEvent, writeChatEvent } from './events.js';

const RECHECK_MS = 2000;
type TRun = Parameters<typeof terminalRunEvent>[0];
type LoadRes<T extends TRun> =
  | { kind: 'run'; run: T }
  | { kind: 'unavailable'; reason: 'missing' | 'forbidden' };
export interface RelayRunEventsOptions<TR extends TRun> {
  stream: SSEStreamingApi;
  signal: AbortSignal;
  runId: string;
  initialRun: TR;
  log: Logger;
  domain: {
    load: () => Promise<LoadRes<TR>>;
    unavailableMsg: (reason: 'missing' | 'forbidden') => string;
    guard?: () => Promise<'ok' | 'forbidden' | 'error'>;
    prefix: string;
  };
}
export async function openSse(stream: SSEStreamingApi, signal: AbortSignal) {
  await stream.write('retry: 3000\n\n');
  const { promise: ended, resolve: done } = Promise.withResolvers<void>();
  const subAbort = new AbortController();
  const s = {
    ended,
    subAbort,
    closed: false,
    timer: undefined as ReturnType<typeof setTimeout> | undefined,
    sub: undefined as { close: () => void } | undefined,
    cleanup() {
      if (s.closed) return;
      s.closed = true;
      done();
      signal.removeEventListener('abort', s.cleanup);
      clearTimeout(s.timer);
      subAbort.abort();
      s.sub?.close();
    },
    finish() {
      s.cleanup();
      void stream.close();
    },
  };
  stream.onAbort(s.cleanup);
  if (signal.aborted) s.cleanup();
  else signal.addEventListener('abort', s.cleanup, { once: true });
  return s;
}
export async function relayRunEvents<TR extends TRun>(o: RelayRunEventsOptions<TR>): Promise<void> {
  const { stream, signal, runId, initialRun, domain: d, log } = o;
  const s = await openSse(stream, signal);
  let finishing = false;
  const writeSafe = async (...events: ChatEvent[]) => {
    try {
      for (const e of events) await writeChatEvent(stream, e);
      return true;
    } catch (err) {
      log.error({ err, runId }, `${d.prefix} write failed`);
      return false;
    }
  };
  const stopWith = async (fn: () => Promise<unknown>) => {
    finishing = true;
    await fn();
    s.finish();
  };
  const unavail = (r: 'missing' | 'forbidden') => {
    const warn = (err: unknown) => log.warn({ err, runId }, `${d.prefix} unavailable write failed`);
    return writeChatEvent(stream, { type: 'run_unavailable', message: d.unavailableMsg(r) }).catch(
      warn,
    );
  };
  const emitTerm = (ev: ChatEvent) =>
    stopWith(() => writeSafe({ type: 'replay_truncated', reason: 'terminal_missing' }, ev));
  const sched = () => {
    if (!s.closed && !finishing) s.timer = setTimeout(() => void recheck(), RECHECK_MS);
  };
  const recheck = async () => {
    s.timer = undefined;
    const cur = await d.load().catch(() => null);
    if (!cur) {
      log.warn({ runId }, `${d.prefix} recheck failed`);
      return sched();
    }
    if (s.closed || finishing) return;
    if (cur.kind === 'unavailable') return stopWith(() => unavail(cur.reason));
    const missed = terminalRunEvent(cur.run);
    return missed ? emitTerm(missed) : sched();
  };
  const errEv: ChatEvent = { type: 'error', message: STREAM_INTERRUPTED_MESSAGE };
  const onEvent = async (ev: ChatEvent) => {
    if (s.closed || finishing) return;
    if (d.guard) {
      const v = await d.guard().catch(() => 'error' as const);
      if (v === 'error') {
        log.error({ runId }, `${d.prefix} membership check failed`);
        return stopWith(() => writeSafe(errEv));
      }
      if (s.closed || finishing) return;
      if (v === 'forbidden') return stopWith(() => unavail('forbidden'));
    }
    const term = ev.type === 'run_finished' || ev.type === 'error' || ev.type === 'run_unavailable';
    if (term) finishing = true;
    if (!(await writeSafe(ev)) || term) s.finish();
  };
  try {
    s.sub = await subscribeRun(runId, onEvent, s.subAbort.signal);
  } catch (err) {
    log.error({ err, runId }, `${d.prefix} subscribe failed`);
    await writeChatEvent(stream, errEv).catch(() => {});
    return s.finish();
  }
  if (s.closed) return s.sub.close();
  const fin = terminalRunEvent(initialRun);
  if (fin) return emitTerm(fin);
  sched();
  await s.ended;
}
