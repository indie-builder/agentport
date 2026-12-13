import type { Logger } from '@agentport/core/logger';
import type { repo } from '@agentport/db';
import {
  type ChatEvent,
  isTerminalRunStatus,
  SSE_HEARTBEAT_MS,
  STREAM_INTERRUPTED_MESSAGE,
  wireFailureKind,
} from '@agentport/shared';
import { type SSEStreamingApi, streamSSE } from 'hono/streaming';

import type { HttpContext, NativeHttpDependencies } from '../../http/context.js';
import { beginSse } from '../../http/sse.js';
import { expireRunStream, type RunSubscription, subscribeRun } from '../../queue/producer.js';

const RECHECK_MS = 2000;
type TRun = Pick<
  NonNullable<Awaited<ReturnType<typeof repo.chat.getRun>>>,
  'status' | 'costUsd' | 'turns' | 'error' | 'errorKind'
>;
type LoadRes<T extends TRun> = { kind: 'run'; run: T } | { kind: 'unavailable'; reason: 'missing' | 'forbidden' };
export const sseUnavail = (reason: 'missing' | 'forbidden') => ({ kind: 'unavailable' as const, reason });

export function terminalRunEvent(r: TRun): ChatEvent | null {
  if (!isTerminalRunStatus(r.status)) return null;
  return {
    type: 'run_finished',
    status: r.status,
    ...(r.costUsd !== null && { costUsd: Number(r.costUsd) }),
    ...(r.turns !== null && { turns: r.turns }),
    ...(r.error !== null && { error: r.error }),
    ...(r.errorKind !== null && { failureKind: wireFailureKind(r.errorKind) }),
  };
}
const writeChatEvent = (s: SSEStreamingApi, e: ChatEvent, id?: string, rawJson?: string) =>
  s.writeSSE({ data: rawJson ?? JSON.stringify(e), ...(id ? { id } : {}) });

export interface RelayRunEventsOptions<TR extends TRun> {
  stream: SSEStreamingApi;
  signal: AbortSignal;
  runId: string;
  initialRun: TR;
  log: Logger;
  lastEventId?: string | undefined;
  heartbeatMs?: number | undefined;
  domain: {
    load: () => Promise<LoadRes<TR>>;
    unavailableMsg: (reason: 'missing' | 'forbidden') => string;
    guard?: () => Promise<'ok' | 'forbidden' | 'error'>;
    prefix: string;
  };
}
export function streamRunSse<TR extends TRun>(
  c: HttpContext,
  deps: NativeHttpDependencies,
  runId: string,
  initialRun: TR,
  domain: RelayRunEventsOptions<TR>['domain'],
) {
  beginSse(c, deps.timeout);
  const [signal, log, lastEventId] = [c.req.raw.signal, c.get('context').log, c.req.header('last-event-id')];
  return streamSSE(c, (stream) => relayRunEvents({ signal, runId, initialRun, log, domain, lastEventId, stream }));
}
export async function openSse(stream: SSEStreamingApi, signal: AbortSignal, heartbeatMs = SSE_HEARTBEAT_MS) {
  await stream.write('retry: 3000\n\n');
  const { promise: ended, resolve: done } = Promise.withResolvers<void>();
  const subAbort = new AbortController();
  const s = {
    ended,
    subAbort,
    closed: false,
    timer: undefined as ReturnType<typeof setTimeout> | undefined,
    heartbeatTimer: undefined as ReturnType<typeof setInterval> | undefined,
    sub: undefined as RunSubscription | undefined,
    cleanup: () => {
      if (s.closed) return;
      s.closed = true;
      done();
      signal.removeEventListener('abort', s.cleanup);
      clearTimeout(s.timer);
      clearInterval(s.heartbeatTimer);
      subAbort.abort();
      s.sub?.close();
    },
    finish: () => {
      s.cleanup();
      void stream.close();
    },
  };
  stream.onAbort(s.cleanup);
  if (signal.aborted) return (s.cleanup(), s);
  signal.addEventListener('abort', s.cleanup, { once: true });
  let inFlight = false;
  if (heartbeatMs > 0) {
    s.heartbeatTimer = setInterval(() => {
      if (s.closed || inFlight) return;
      if (stream.aborted || stream.closed) return s.cleanup();
      inFlight = true;
      void Promise.resolve(stream.write(': keep-alive\n\n'))
        .catch(() => s.cleanup())
        .finally(() => (inFlight = false));
    }, heartbeatMs);
  }
  return s;
}
async function relayRunEvents<TR extends TRun>(o: RelayRunEventsOptions<TR>): Promise<void> {
  const { stream, signal, runId, initialRun, domain: d, log, lastEventId, heartbeatMs } = o;
  const s = await openSse(stream, signal, heartbeatMs);
  let finishing = false;
  const writeSafe = async (...events: Array<ChatEvent | [ChatEvent, string | undefined, string | undefined]>) => {
    try {
      for (const item of events)
        await (Array.isArray(item) ? writeChatEvent(stream, item[0], item[1], item[2]) : writeChatEvent(stream, item));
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
  const unavail = (r: 'missing' | 'forbidden') =>
    writeChatEvent(stream, { type: 'run_unavailable', message: d.unavailableMsg(r) }).catch((err) =>
      log.warn({ err, runId }, `${d.prefix} unavailable write failed`),
    );
  const emitTerm = (ev: ChatEvent) => {
    void expireRunStream(runId);
    return stopWith(() => writeSafe({ type: 'replay_truncated', reason: 'terminal_missing' }, ev));
  };
  const sched = () => {
    if (!s.closed && !finishing) s.timer = setTimeout(() => void recheck(), RECHECK_MS);
  };
  const recheck = async () => {
    s.timer = undefined;
    const cur = await d.load().catch(() => null);
    if (!cur) return (log.warn({ runId }, `${d.prefix} recheck failed`), sched());
    if (s.closed || finishing) return;
    if (cur.kind === 'unavailable') return stopWith(() => unavail(cur.reason));
    const missed = terminalRunEvent(cur.run);
    return missed ? emitTerm(missed) : sched();
  };
  const errEv: ChatEvent = { type: 'error', message: STREAM_INTERRUPTED_MESSAGE };
  const onEvent = async (ev: ChatEvent, streamId?: string, rawJson?: string) => {
    if (s.closed || finishing) return;
    if (d.guard) {
      const v = await d.guard().catch(() => 'error' as const);
      if (v === 'error')
        return (log.error({ runId }, `${d.prefix} membership check failed`), stopWith(() => writeSafe(errEv)));
      if (s.closed || finishing) return;
      if (v === 'forbidden') return stopWith(() => unavail('forbidden'));
    }
    const term = ev.type === 'run_finished' || ev.type === 'error' || ev.type === 'run_unavailable';
    if (term) {
      finishing = true;
      if (ev.type === 'run_finished') void expireRunStream(runId);
    }
    if (!(await writeSafe([ev, streamId, rawJson])) || term) s.finish();
  };
  try {
    s.sub = await subscribeRun(runId, onEvent, s.subAbort.signal, lastEventId);
  } catch (err) {
    log.error({ err, runId }, `${d.prefix} subscribe failed`);
    await writeChatEvent(stream, errEv).catch(() => {});
    return s.finish();
  }
  if (s.closed) return s.sub.close();
  if (s.sub.atTerminalTail) return s.finish();
  const fin = terminalRunEvent(initialRun);
  if (fin) return emitTerm(fin);
  sched();
  await s.ended;
}
