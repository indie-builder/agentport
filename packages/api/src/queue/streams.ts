import type * as S from '@agentport/shared';
import {
  channelEventSchema,
  channelEventsConnectionName,
  channelStreamKey,
  chatEventSchema,
  isRedisStreamId,
  liveWebhookEventSchema,
  parseJsonAs,
  runEventsConnectionName,
  runStreamKey,
  SERVER_SHUTDOWN_MESSAGE,
  STREAM_INTERRUPTED_MESSAGE,
  STREAM_TERMINAL_TTL_SECONDS,
  webhookLiveConnectionName,
  webhookLiveStreamKey,
} from '@agentport/shared';
import { RedisClient } from 'bun';

import { getChannelClient, getCommandClient, logQueueErr, requireRedisUrl } from './queues.js';

type StreamEntry = [string, string[]];
const subscriptions = new Set<() => void>();
const READ_PAGE_SIZE = 128;
const MAX_PENDING_ENTRIES = 1_024;
const isRedisServerError = (err: unknown): boolean =>
  err instanceof Error && 'code' in err && err.code === 'ERR_REDIS_SERVER_ERROR';

const compareStreamIds = (a: string, b: string) => {
  const [aMs = 0, aSeq = 0] = a.split('-').map(Number);
  const [bMs = 0, bSeq = 0] = b.split('-').map(Number);
  return aMs !== bMs ? aMs - bMs : aSeq - bSeq;
};

type ParsedPayload<T> = { event: T; rawJson?: string };

const optStr = (v: unknown): boolean => v === undefined || typeof v === 'string';
const optNonNegInt = (v: unknown): boolean =>
  v === undefined || (typeof v === 'number' && Number.isInteger(v) && v >= 0);
const isNonNegInt = (v: unknown): boolean => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const onlyKeys = (rec: Record<string, unknown>, allowed: ReadonlySet<string>): boolean => {
  for (const k in rec) if (!allowed.has(k)) return false;
  return true;
};

const TEXT_DELTA_KEYS = new Set(['type', 'text', 'blockIndex', 'sdkUuid', 'parentToolUseId', 'streamBlockId']);
const TOOL_INPUT_KEYS = new Set(['type', 'toolUseId', 'json', 'parentToolUseId']);
const BLOCK_START_KEYS = new Set(['type', 'blockIndex', 'kind', 'sdkUuid', 'parentToolUseId', 'streamBlockId']);
const BLOCK_STOP_KEYS = new Set(['type', 'blockIndex', 'parentToolUseId']);

function parseChatEventPayload(payload: string): ParsedPayload<S.ChatEvent> | null {
  let raw: unknown;
  try {
    raw = JSON.parse(payload);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const t = rec.type;
  if (
    t === 'text_delta' &&
    typeof rec.text === 'string' &&
    optNonNegInt(rec.blockIndex) &&
    optStr(rec.sdkUuid) &&
    optStr(rec.parentToolUseId) &&
    optStr(rec.streamBlockId) &&
    onlyKeys(rec, TEXT_DELTA_KEYS)
  ) {
    return { event: rec as S.ChatEvent, rawJson: payload };
  }
  if (
    t === 'tool_input' &&
    typeof rec.toolUseId === 'string' &&
    typeof rec.json === 'string' &&
    optStr(rec.parentToolUseId) &&
    onlyKeys(rec, TOOL_INPUT_KEYS)
  ) {
    return { event: rec as S.ChatEvent, rawJson: payload };
  }
  if (
    t === 'assistant_block_start' &&
    isNonNegInt(rec.blockIndex) &&
    (rec.kind === 'text' || rec.kind === 'tool_use') &&
    optStr(rec.sdkUuid) &&
    optStr(rec.parentToolUseId) &&
    optStr(rec.streamBlockId) &&
    onlyKeys(rec, BLOCK_START_KEYS)
  ) {
    return { event: rec as S.ChatEvent, rawJson: payload };
  }
  if (
    t === 'assistant_block_stop' &&
    isNonNegInt(rec.blockIndex) &&
    optStr(rec.parentToolUseId) &&
    onlyKeys(rec, BLOCK_STOP_KEYS)
  ) {
    return { event: rec as S.ChatEvent, rawJson: payload };
  }
  const parsed = chatEventSchema.safeParse(raw);
  return parsed.success ? { event: parsed.data } : null;
}

const parseStreamEntry = <T>(
  entry: StreamEntry,
  parse: (p: string) => ParsedPayload<T> | null,
): ParsedPayload<T> | null => {
  const idx = entry[1].indexOf('payload');
  return parse((idx >= 0 ? entry[1][idx + 1] : undefined) ?? '');
};

export const expireRunStream = (runId: string): Promise<void> =>
  getCommandClient()
    .expire(runStreamKey(runId), STREAM_TERMINAL_TTL_SECONDS)
    .then(
      () => undefined,
      () => undefined,
    );

function isStreamTrimmed(info: unknown): boolean {
  if (!info || typeof info !== 'object') return false;
  const r = info as Record<string, unknown>;
  const [added, len] = [Number(r['entries-added']), Number(r.length)];
  return Number.isFinite(added) && Number.isFinite(len) && added > len;
}

export interface RunSubscription {
  close: () => void;
  atTerminalTail?: boolean;
}

const ERR_SHUTDOWN = { type: 'error' as const, message: SERVER_SHUTDOWN_MESSAGE };
const ERR_INTERRUPTED = { type: 'error' as const, message: STREAM_INTERRUPTED_MESSAGE };

export const subscribeRun = (
  runId: string,
  cb: (e: S.ChatEvent, streamId?: string, rawJson?: string) => void | Promise<void>,
  signal?: AbortSignal,
  lastEventId?: string,
) =>
  subscribeStream<S.ChatEvent>({
    key: runStreamKey(runId),
    connName: runEventsConnectionName(runId),
    parse: parseChatEventPayload,
    shutdownEvent: ERR_SHUTDOWN,
    errorEvent: ERR_INTERRUPTED,
    cb,
    signal,
    lastEventId,
    retentionEvent: { type: 'replay_truncated', reason: 'retention' },
    isTerminalEvent: (ev) => ev.type === 'run_finished' || ev.type === 'error' || ev.type === 'run_unavailable',
  });

export const subscribeChannel = (
  channelId: string,
  cb: (e: S.ChannelEvent, streamId?: string) => void | Promise<void>,
  signal?: AbortSignal,
  lastEventId?: string,
) =>
  subscribeStream<S.ChannelEvent>({
    key: channelStreamKey(channelId),
    connName: channelEventsConnectionName(channelId),
    parse: (p) => {
      const event = parseJsonAs(p, channelEventSchema);
      return event ? { event } : null;
    },
    shutdownEvent: ERR_SHUTDOWN,
    errorEvent: ERR_INTERRUPTED,
    cb,
    signal,
    getReplayClient: getChannelClient,
    lastEventId,
  });

export const subscribeWebhookLive = (
  ownerBusinessId: string,
  cb: (e: S.LiveWebhookEvent, streamId?: string) => void | Promise<void>,
  signal?: AbortSignal,
  lastEventId?: string,
  onDisconnect?: () => void,
) =>
  subscribeStream<S.LiveWebhookEvent>({
    key: webhookLiveStreamKey(ownerBusinessId),
    connName: webhookLiveConnectionName(ownerBusinessId),
    parse: (p) => {
      const event = parseJsonAs(p, liveWebhookEventSchema);
      return event ? { event } : null;
    },
    cb,
    signal,
    lastEventId: lastEventId ?? '$',
    onDisconnect,
  });

interface SubscribeStreamOptions<T> {
  key: string;
  connName: string;
  parse: (payload: string) => ParsedPayload<T> | null;
  shutdownEvent?: T | undefined;
  errorEvent?: T | undefined;
  onDisconnect?: ((reason: 'shutdown' | 'error' | 'backpressure') => void | Promise<void>) | undefined;
  cb: (event: T, streamId?: string, rawJson?: string) => void | Promise<void>;
  signal?: AbortSignal | undefined;
  getReplayClient?: (() => Promise<RedisClient>) | undefined;
  lastEventId?: string | undefined;
  retentionEvent?: T | undefined;
  isTerminalEvent?: ((event: T) => boolean) | undefined;
}

type StreamListener = {
  push: (entries: StreamEntry[]) => void;
  onError: () => void;
};
type HubStream = {
  key: string;
  connName: string;
  lastId: string;
  listeners: Set<StreamListener>;
};

const streamHub = (() => {
  let wakeKey = `api:stream-hub:wake:${crypto.randomUUID()}`;
  const streams = new Map<string, HubStream>();
  let wakeId = '0-0';
  let reader: RedisClient | undefined;
  let currentConnName = '';
  let loopPromise: Promise<void> | undefined;
  let wakeSent = false;
  let closing = false;
  let consecutiveUnisolatedErrors = 0;

  const openReader = () => {
    const c = new RedisClient(requireRedisUrl());
    c.onclose = (err) => {
      if (!closing && streams.size > 0) logQueueErr('redis')(err);
    };
    return c;
  };

  const resetReader = () => {
    if (!reader) return;
    reader.onclose = () => undefined;
    reader.close();
    reader = undefined;
    currentConnName = '';
  };

  const sendWake = () => {
    if (closing || wakeSent || !loopPromise) return;
    wakeSent = true;
    const cmd = getCommandClient();
    void Promise.all([cmd.send('XADD', [wakeKey, 'MAXLEN', '~', '16', '*', '_', '1']), cmd.expire(wakeKey, 60)]).catch(
      (err) => {
        wakeSent = false;
        if (!closing) logQueueErr('redis')(err);
      },
    );
  };

  const isolateServerError = async (entries: HubStream[]): Promise<boolean> => {
    const probeClient = getCommandClient();
    const [wakeProbe, ...streamProbes] = await Promise.allSettled([
      probeClient.send('XREAD', ['COUNT', '1', 'STREAMS', wakeKey, wakeId]),
      ...entries.map((e) => probeClient.send('XREAD', ['COUNT', '1', 'STREAMS', e.key, e.lastId])),
    ]);
    let isolated = false;
    if (wakeProbe?.status === 'rejected' && isRedisServerError(wakeProbe.reason)) {
      wakeKey = `api:stream-hub:wake:${crypto.randomUUID()}`;
      wakeId = '0-0';
      isolated = true;
    }
    for (const [i, res] of streamProbes.entries()) {
      const entry = entries[i];
      if (!entry || res.status !== 'rejected' || !isRedisServerError(res.reason)) continue;
      isolated = true;
      if (streams.get(entry.key) === entry) streams.delete(entry.key);
      for (const listener of entry.listeners) listener.onError();
    }
    return isolated;
  };

  const runLoop = async () => {
    while (!closing) {
      wakeSent = false;
      if (streams.size === 0) break;
      const entries = [...streams.values()];
      const desiredName = entries.length === 1 && entries[0] ? entries[0].connName : 'stream-hub';
      let reply: Record<string, StreamEntry[]> | null;
      let activeReader: RedisClient | undefined;
      try {
        reader ??= openReader();
        activeReader = reader;
        if (!reader.connected) {
          await reader.connect();
          currentConnName = '';
        }
        if (currentConnName !== desiredName) {
          await reader.send('CLIENT', ['SETNAME', desiredName]);
          currentConnName = desiredName;
        }
        if (closing || streams.size === 0 || reader !== activeReader) break;
        if (wakeSent) continue;
        const keys = [wakeKey, ...entries.map((e) => e.key)];
        const ids = [wakeId, ...entries.map((e) => e.lastId)];
        reply = (await reader.send('XREAD', [
          'COUNT',
          String(READ_PAGE_SIZE),
          'BLOCK',
          '0',
          'STREAMS',
          ...keys,
          ...ids,
        ])) as Record<string, StreamEntry[]> | null;
        consecutiveUnisolatedErrors = 0;
      } catch (err) {
        if (closing || streams.size === 0 || reader !== activeReader) break;
        logQueueErr('redis')(err);
        if (isRedisServerError(err)) {
          const isolated = await isolateServerError(entries).catch(() => false);
          if (closing || streams.size === 0 || reader !== activeReader) break;
          if (isolated || entries.some((e) => streams.get(e.key) !== e)) {
            consecutiveUnisolatedErrors = 0;
            continue;
          }
          consecutiveUnisolatedErrors += 1;
          if (consecutiveUnisolatedErrors >= 3) {
            consecutiveUnisolatedErrors = 0;
            for (const entry of entries) {
              if (streams.get(entry.key) !== entry) continue;
              streams.delete(entry.key);
              for (const listener of entry.listeners) listener.onError();
            }
            resetReader();
            continue;
          }
        }
        resetReader();
        await Bun.sleep(500);
        continue;
      }
      if (!reply) continue;
      const wakeBatch = reply[wakeKey];
      const lastWake = wakeBatch?.at(-1)?.[0];
      if (lastWake !== undefined) wakeId = lastWake;
      for (const [k, batch] of Object.entries(reply)) {
        if (k === wakeKey || batch.length === 0) continue;
        const st = streams.get(k);
        if (!st) continue;
        const newest = batch.at(-1)?.[0];
        if (newest !== undefined && compareStreamIds(newest, st.lastId) > 0) st.lastId = newest;
        for (const listener of st.listeners) listener.push(batch);
      }
    }
  };

  const ensureLoop = () => {
    if (loopPromise || closing || streams.size === 0) return;
    loopPromise = runLoop().finally(() => {
      loopPromise = undefined;
      if (!closing && streams.size > 0) ensureLoop();
    });
  };

  return {
    attach(key: string, connName: string, initialLastId: string, listener: StreamListener) {
      const existing = streams.get(key);
      if (existing) {
        existing.listeners.add(listener);
      } else {
        streams.set(key, { key, connName, lastId: initialLastId, listeners: new Set([listener]) });
        if (loopPromise) sendWake();
        else ensureLoop();
      }
    },
    detach(key: string, listener: StreamListener) {
      const existing = streams.get(key);
      if (!existing) return;
      existing.listeners.delete(listener);
      if (existing.listeners.size === 0) {
        streams.delete(key);
        sendWake();
      }
    },
    close() {
      closing = true;
      streams.clear();
      resetReader();
      wakeId = '0-0';
      wakeSent = false;
      consecutiveUnisolatedErrors = 0;
      closing = false;
    },
  };
})();

async function subscribeStream<T>(opts: SubscribeStreamOptions<T>): Promise<RunSubscription> {
  const {
    key,
    connName,
    parse,
    shutdownEvent,
    errorEvent,
    onDisconnect,
    cb,
    signal,
    getReplayClient,
    lastEventId,
    retentionEvent,
    isTerminalEvent,
  } = opts;
  if (signal?.aborted) return { close: () => undefined };
  let closed = false;
  let attached = false;
  let bridging = true;
  let draining = false;
  const pending: StreamEntry[] = [];

  const liveOnly = lastEventId === '$';
  const resumeId = !liveOnly && lastEventId !== undefined && isRedisStreamId(lastEventId) ? lastEventId : undefined;
  let lastId = resumeId ?? '0-0';

  const emit = async (entries: StreamEntry[]) => {
    for (const entry of entries) {
      if (closed) return;
      if (compareStreamIds(entry[0], lastId) <= 0) continue;
      lastId = entry[0];
      const parsed = parseStreamEntry(entry, parse);
      if (parsed) await cb(parsed.event, entry[0], parsed.rawJson);
    }
  };

  const release = () => {
    if (closed) return;
    closed = true;
    pending.length = 0;
    signal?.removeEventListener('abort', release);
    subscriptions.delete(shutdown);
    if (attached) {
      attached = false;
      streamHub.detach(key, listener);
    }
  };

  const disconnect = (reason: 'shutdown' | 'error' | 'backpressure') => {
    if (closed) return;
    release();
    if (onDisconnect) {
      void Promise.resolve(onDisconnect(reason)).catch(logQueueErr('redis'));
      return;
    }
    const ev = reason === 'shutdown' ? shutdownEvent : errorEvent;
    if (ev !== undefined) void Promise.resolve(cb(ev)).catch(logQueueErr('redis'));
  };

  const drain = async () => {
    draining = true;
    try {
      while (!closed && pending.length > 0) {
        const batch = pending.splice(0, READ_PAGE_SIZE);
        await emit(batch);
      }
    } catch (err) {
      if (!closed) {
        logQueueErr('redis')(err);
        disconnect('error');
      }
    } finally {
      draining = false;
      if (!closed && !bridging && pending.length > 0) void drain();
    }
  };

  const listener: StreamListener = {
    push: (entries) => {
      if (closed) return;
      if (pending.length + entries.length > MAX_PENDING_ENTRIES) {
        logQueueErr('redis')(new Error(`stream subscriber buffer exceeded (${MAX_PENDING_ENTRIES}) for ${key}`));
        disconnect('backpressure');
        return;
      }
      pending.push(...entries);
      if (!bridging && !draining) void drain();
    },
    onError: () => disconnect('error'),
  };

  const shutdown = () => disconnect('shutdown');
  signal?.addEventListener('abort', release, { once: true });
  subscriptions.add(shutdown);

  const readClient = () => (getReplayClient ? getReplayClient() : Promise.resolve(getCommandClient()));
  const replayFrom = async (startCursor: string) => {
    let cursor = startCursor;
    while (!closed) {
      const page: StreamEntry[] = await (
        await readClient()
      ).send('XRANGE', [key, cursor, '+', 'COUNT', String(READ_PAGE_SIZE)]);
      await emit(page);
      const newest = page.at(-1)?.[0];
      if (closed || page.length < READ_PAGE_SIZE || newest === undefined) break;
      cursor = `(${newest}`;
    }
  };

  let atTerminalTail = false;
  try {
    const reader = await readClient();
    if (liveOnly) {
      const tailPage = (await reader.send('XREVRANGE', [key, '+', '-', 'COUNT', '1'])) as StreamEntry[];
      lastId = tailPage[0]?.[0] ?? '0-0';
    } else {
      const [headPage, tailPage] = (await Promise.all([
        reader.send('XRANGE', [key, '-', '+', 'COUNT', '1']),
        reader.send('XREVRANGE', [key, '+', '-', 'COUNT', '1']),
      ])) as [StreamEntry[], StreamEntry[]];
      const [headEntry, tailEntry] = [headPage[0], tailPage[0]];
      if (headEntry && retentionEvent !== undefined) {
        const truncated =
          resumeId !== undefined && resumeId !== '0-0'
            ? compareStreamIds(resumeId, headEntry[0]) < 0
            : isStreamTrimmed(await reader.send('XINFO', ['STREAM', key]).catch(() => null));
        if (truncated) {
          await cb(retentionEvent);
          if (closed) return { close: release, atTerminalTail: false };
        }
      }
      if (resumeId !== undefined && tailEntry && isTerminalEvent) {
        const tailEvent = parseStreamEntry(tailEntry, parse);
        if (tailEvent !== null && isTerminalEvent(tailEvent.event) && compareStreamIds(resumeId, tailEntry[0]) >= 0)
          atTerminalTail = true;
      }
      if (!atTerminalTail) await replayFrom(resumeId ? `(${resumeId}` : '0-0');
    }
    if (closed || atTerminalTail) {
      release();
      return { close: release, atTerminalTail };
    }
    // Attach to shared fanout hub BEFORE catch-up XRANGE so live events arriving during handoff buffer losslessly.
    attached = true;
    streamHub.attach(key, connName, lastId, listener);
    await replayFrom(`(${lastId}`);
    while (!closed && pending.length > 0) {
      const batch = pending.splice(0, READ_PAGE_SIZE);
      await emit(batch);
    }
    bridging = false;
    if (closed) {
      release();
      return { close: release, atTerminalTail: false };
    }
    if (pending.length > 0 && !draining) void drain();
  } catch (err) {
    release();
    throw err;
  }
  return { close: release, atTerminalTail: false };
}

export function stopStreamHub(): void {
  streamHub.close();
}

export function shutdownStreamSubscriptions(): void {
  for (const close of subscriptions) close();
  subscriptions.clear();
}
