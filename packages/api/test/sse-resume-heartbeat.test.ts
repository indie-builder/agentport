import { afterAll, beforeAll, describe, expect, it, mock } from 'bun:test';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';

import { appendStreamEvent, personalMemoryDir } from '@agentport/core';
import {
  channelStreamKey,
  isRedisStreamId,
  RUN_STREAM_MAXLEN,
  RUN_TRANSIENT_MAX_EVENTS,
  runCancelKey,
  runStreamKey,
  SSE_HEARTBEAT_MS,
} from '@agentport/shared';
import { RedisClient } from 'bun';
import type { SSEStreamingApi } from 'hono/streaming';

import { writeChatEvent } from '../src/modules/runs/events.js';
import { openSse } from '../src/modules/runs/stream.js';
import { getQueue, publishChannelEventSafely, publishRun } from '../src/queue/producer.js';
import { startSuite, T, type TestSuite } from './helpers.js';

function createMockStream(onWrite?: (chunk: string | Uint8Array) => void | Promise<void>) {
  const writes: Array<string | Uint8Array> = [];
  const sseMessages: Array<{ data: string; id?: string }> = [];
  let abortListener: (() => void) | undefined;
  let closed = false;
  const stream = {
    aborted: false,
    get closed() {
      return closed;
    },
    write: mock(async (chunk: string | Uint8Array) => {
      await onWrite?.(chunk);
      writes.push(chunk);
      return stream;
    }),
    writeSSE: mock(async (msg: { data: string; id?: string }) => {
      sseMessages.push(msg);
    }),
    close: mock(async () => {
      closed = true;
    }),
    onAbort: mock((fn: () => void) => {
      abortListener = fn;
    }),
  };
  return {
    stream: stream as unknown as SSEStreamingApi,
    writes,
    sseMessages,
    triggerAbort: () => abortListener?.(),
    mocks: stream,
  };
}

function parseSseFrames(raw: string): Array<{ id?: string; data?: string }> {
  return raw
    .split(/\n\n+/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      let id: string | undefined;
      const dataLines: string[] = [];
      for (const line of block.split('\n')) {
        if (line.startsWith('id:')) id = line.slice(3).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
      }
      return { ...(id !== undefined ? { id } : {}), ...(dataLines.length > 0 ? { data: dataLines.join('\n') } : {}) };
    });
}

describe('SSE heartbeat, stream id helpers & MAXLEN unit checks', () => {
  it('validates Redis Stream IDs and keeps RUN_STREAM_MAXLEN >= RUN_TRANSIENT_MAX_EVENTS', () => {
    expect(SSE_HEARTBEAT_MS).toBe(15_000);
    expect(RUN_STREAM_MAXLEN).toBeGreaterThanOrEqual(RUN_TRANSIENT_MAX_EVENTS);
    expect(isRedisStreamId('1700000000000-0')).toBe(true);
    expect(isRedisStreamId('0-0')).toBe(true);
    expect(isRedisStreamId('')).toBe(false);
    expect(isRedisStreamId('invalid')).toBe(false);
    expect(isRedisStreamId('1700000000000')).toBe(false);
    expect(isRedisStreamId('1-2-3')).toBe(false);
    expect(isRedisStreamId('-1-0')).toBe(false);
    expect(isRedisStreamId(' 1-0')).toBe(false);
  });

  it('passes MAXLEN ~ <maxLen> to Redis XADD in appendStreamEvent', async () => {
    const send = mock(async () => '1-0');
    const expire = mock(async () => 1);
    const redis = { send, expire };

    await appendStreamEvent(redis, 'run:r1:events', { type: 'text_delta', text: 'hi' });
    expect(send).toHaveBeenCalledWith('XADD', [
      'run:r1:events',
      'MAXLEN',
      '~',
      String(RUN_STREAM_MAXLEN),
      '*',
      'payload',
      JSON.stringify({ type: 'text_delta', text: 'hi' }),
    ]);

    await appendStreamEvent(redis, 'run:r1:events', { type: 'run_started' }, { maxLen: 42, refreshTtl: false });
    expect(send).toHaveBeenLastCalledWith('XADD', [
      'run:r1:events',
      'MAXLEN',
      '~',
      '42',
      '*',
      'payload',
      JSON.stringify({ type: 'run_started' }),
    ]);
    expect(expire).toHaveBeenCalledTimes(1);
  });

  it('writes SSE id only when streamId is provided in writeChatEvent', async () => {
    const mockSse = createMockStream();
    await writeChatEvent(mockSse.stream, { type: 'text_delta', text: 'a' });
    await writeChatEvent(mockSse.stream, { type: 'text_delta', text: 'b' }, '1700000000001-0');

    expect(mockSse.sseMessages).toEqual([
      { data: JSON.stringify({ type: 'text_delta', text: 'a' }) },
      { data: JSON.stringify({ type: 'text_delta', text: 'b' }), id: '1700000000001-0' },
    ]);
  });

  it('emits periodic keep-alive heartbeats and clears interval on abort', async () => {
    const mockSse = createMockStream();
    const ac = new AbortController();
    const s = await openSse(mockSse.stream, ac.signal, 25);

    expect(mockSse.writes[0]).toBe('retry: 3000\n\n');
    await Bun.sleep(90);
    const countBeforeAbort = mockSse.writes.filter((w) => w === ': keep-alive\n\n').length;
    expect(countBeforeAbort).toBeGreaterThanOrEqual(2);

    ac.abort();
    expect(s.closed).toBe(true);
    await Bun.sleep(90);
    const countAfterAbort = mockSse.writes.filter((w) => w === ': keep-alive\n\n').length;
    expect(countAfterAbort).toBe(countBeforeAbort);
  });

  it('cleans up heartbeat timer when heartbeat write fails', async () => {
    let calls = 0;
    const mockSse = createMockStream(async (chunk) => {
      calls += 1;
      if (chunk === ': keep-alive\n\n') throw new Error('socket closed');
    });
    const ac = new AbortController();
    const s = await openSse(mockSse.stream, ac.signal, 20);

    await Bun.sleep(70);
    expect(s.closed).toBe(true);
    const callsAtStop = calls;
    await Bun.sleep(70);
    expect(calls).toBe(callsAtStop);
  });

  it('does not start heartbeat timer when signal is already aborted', async () => {
    const mockSse = createMockStream();
    const ac = new AbortController();
    ac.abort();
    const s = await openSse(mockSse.stream, ac.signal, 20);

    expect(s.closed).toBe(true);
    await Bun.sleep(60);
    expect(mockSse.writes).toEqual(['retry: 3000\n\n']);
  });
});

const ready = (await T.ready) && (await T.idle);

describe.skipIf(!ready)('SSE Last-Event-ID resume & Redis MAXLEN integration', () => {
  let s: TestSuite;
  let baseUrl: string;
  let redis: RedisClient;
  const extraKeys: string[] = [];

  beforeAll(async () => {
    s = await startSuite();
    baseUrl = s.listen();
    redis = new RedisClient(s.cfg.REDIS_URL);
  });

  afterAll(async () => {
    await T.rmJobs(getQueue(), s.tr.runs);
    const dir = s.app.config.WORKSPACES_DIR;
    const rmOpts = { recursive: true, force: true };
    for (const id of s.tr.runs) await redis.del(runStreamKey(id), runCancelKey(id)).catch(() => undefined);
    for (const k of extraKeys) await redis.del(k).catch(() => undefined);
    for (const slug of s.tr.agents) await rm(join(dir, slug), rmOpts);
    for (const b of s.tr.biz) await rm(personalMemoryDir(dir, b), rmOpts);
    await s.close();
    redis.close();
  });

  it('trims Redis stream approximately to maxLen in appendStreamEvent', async () => {
    const key = `test:maxlen:${T.u('stream')}`;
    extraKeys.push(key);
    for (let i = 0; i < 260; i += 1) {
      await appendStreamEvent(redis, key, { type: 'text_delta', text: `m-${i}` }, { maxLen: 10, refreshTtl: false });
    }
    const len = Number(await redis.send('XLEN', [key]));
    expect(len).toBeGreaterThanOrEqual(10);
    expect(len).toBeLessThan(260);
  });

  it('resumes SSE from Last-Event-ID without duplicating prior events and falls back on invalid IDs', async () => {
    const a = await s.agent();
    const { runId } = await s.run(a.id, { runId: T.u('sse-resume') });
    await publishRun(runId, { type: 'text_delta', text: 'first-part' });
    await publishRun(runId, { type: 'text_delta', text: 'second-part' });
    await publishRun(runId, { type: 'text_delta', text: 'third-part' });
    await publishRun(runId, { type: 'run_finished', status: 'succeeded' });
    await s.sql("update agent_runs set status='succeeded', ended_at=now() where id=$1", [runId]);

    const url = `${baseUrl}/api/chat/${runId}/events`;

    // 1. 全量读取，确认每条事件带合法 Redis Stream ID
    const fullRes = await fetch(url, { headers: { cookie: s.cookie } });
    expect(fullRes.status).toBe(200);
    const fullFrames = parseSseFrames(await fullRes.text()).filter((f) => f.data);
    expect(fullFrames).toHaveLength(4);
    for (const frame of fullFrames) expect(isRedisStreamId(frame.id ?? '')).toBe(true);

    const secondId = fullFrames[1]!.id!;

    // 2. 携带 secondId 断点续传：只推 third-part 与 run_finished，不重推前两条
    const resumeRes = await fetch(url, {
      headers: { cookie: s.cookie, 'Last-Event-ID': secondId },
    });
    expect(resumeRes.status).toBe(200);
    const resumeText = await resumeRes.text();
    expect(resumeText).not.toContain('first-part');
    expect(resumeText).not.toContain('second-part');
    expect(resumeText).toContain('third-part');
    expect(resumeText).toContain('"type":"run_finished"');
    const resumeFrames = parseSseFrames(resumeText).filter((f) => f.data);
    expect(resumeFrames).toHaveLength(2);

    // 3. 携带非法 Last-Event-ID：安全回退全量重放
    const badRes = await fetch(url, {
      headers: { cookie: s.cookie, 'Last-Event-ID': 'not-a-valid-id' },
    });
    expect(badRes.status).toBe(200);
    const badText = await badRes.text();
    expect(badText).toContain('first-part');
    expect(badText).toContain('second-part');
    expect(badText).toContain('third-part');
    expect(badText).toContain('"type":"run_finished"');
  });

  it('continues live XREAD after Last-Event-ID when no buffered tail events exist yet', async () => {
    const a = await s.agent();
    const { runId } = await s.run(a.id, { runId: T.u('sse-live-resume') });
    await publishRun(runId, { type: 'text_delta', text: 'already-seen-1' });
    await publishRun(runId, { type: 'text_delta', text: 'already-seen-2' });

    const entries = (await redis.send('XRANGE', [runStreamKey(runId), '-', '+'])) as Array<[string, string[]]>;
    expect(entries).toHaveLength(2);
    const lastSeenId = entries[1]![0];

    const resPromise = fetch(`${baseUrl}/api/chat/${runId}/events`, {
      headers: { cookie: s.cookie, 'Last-Event-ID': lastSeenId },
    });

    // 等订阅进入 XREAD 阻塞后发布后续事件并结束运行
    await Bun.sleep(100);
    await publishRun(runId, { type: 'text_delta', text: 'live-delta-3' });
    await s.sql("update agent_runs set status='succeeded', ended_at=now() where id=$1", [runId]);
    await publishRun(runId, { type: 'run_finished', status: 'succeeded' });

    const res = await resPromise;
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).not.toContain('already-seen-1');
    expect(body).not.toContain('already-seen-2');
    expect(body).toContain('live-delta-3');
    expect(body).toContain('"type":"run_finished"');
  });

  it('closes cleanly without terminal_missing or duplicate run_finished when Last-Event-ID is at or past terminal tail', async () => {
    const a = await s.agent();
    const { runId } = await s.run(a.id, { runId: T.u('sse-terminal-tail') });
    await publishRun(runId, { type: 'text_delta', text: 'part-1' });
    await publishRun(runId, { type: 'run_finished', status: 'succeeded' });
    await s.sql("update agent_runs set status='succeeded', ended_at=now() where id=$1", [runId]);

    const entries = (await redis.send('XRANGE', [runStreamKey(runId), '-', '+'])) as Array<[string, string[]]>;
    const terminalId = entries[1]![0];
    const [ms, seq] = terminalId.split('-').map(Number);
    const futureId = `${ms! + 1000}-${seq}`;

    for (const id of [terminalId, futureId]) {
      const res = await fetch(`${baseUrl}/api/chat/${runId}/events`, {
        headers: { cookie: s.cookie, 'Last-Event-ID': id },
      });
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).not.toContain('replay_truncated');
      expect(body).not.toContain('terminal_missing');
      expect(body).not.toContain('run_finished');
    }

    // 若流中仅有非终态事件而 DB 已终态，即便从末尾 id 续传仍应补发 terminal_missing 与 run_finished
    const { runId: missingTermRunId } = await s.run(a.id, { runId: T.u('sse-missing-term') });
    await publishRun(missingTermRunId, { type: 'text_delta', text: 'partial-only' });
    await s.sql("update agent_runs set status='succeeded', ended_at=now() where id=$1", [missingTermRunId]);
    const partialEntries = (await redis.send('XRANGE', [runStreamKey(missingTermRunId), '-', '+'])) as Array<
      [string, string[]]
    >;
    const partialId = partialEntries[0]![0];
    const missingTermRes = await fetch(`${baseUrl}/api/chat/${missingTermRunId}/events`, {
      headers: { cookie: s.cookie, 'Last-Event-ID': partialId },
    });
    expect(missingTermRes.status).toBe(200);
    const missingTermBody = await missingTermRes.text();
    expect(missingTermBody).toContain('"reason":"terminal_missing"');
    expect(missingTermBody).toContain('"type":"run_finished"');

    // 若 Redis 流已过期清空而 DB 已终态，携带任意 Last-Event-ID 也必须触发 terminal_missing 恢复
    await redis.del(runStreamKey(runId));
    const expiredRes = await fetch(`${baseUrl}/api/chat/${runId}/events`, {
      headers: { cookie: s.cookie, 'Last-Event-ID': terminalId },
    });
    expect(expiredRes.status).toBe(200);
    const expiredBody = await expiredRes.text();
    expect(expiredBody).toContain('"reason":"terminal_missing"');
    expect(expiredBody).toContain('"type":"run_finished"');
  });

  it('emits replay_truncated with reason=retention when Last-Event-ID predates trimmed head', async () => {
    const a = await s.agent();
    const { runId } = await s.run(a.id, { runId: T.u('sse-retention') });
    const streamKey = runStreamKey(runId);
    for (let i = 0; i < 6; i += 1) {
      await publishRun(runId, { type: 'text_delta', text: `chunk-${i}` });
    }
    await publishRun(runId, { type: 'run_finished', status: 'succeeded' });
    await s.sql("update agent_runs set status='succeeded', ended_at=now() where id=$1", [runId]);

    const entries = (await redis.send('XRANGE', [streamKey, '-', '+'])) as Array<[string, string[]]>;
    const evictedId = entries[1]![0];
    const retainedHeadId = entries[3]![0];
    await redis.send('XTRIM', [streamKey, 'MINID', retainedHeadId]);

    // 1. Last-Event-ID 早于裁剪后的 head：先发出 retention，再重放保留窗口内的事件
    const resEvicted = await fetch(`${baseUrl}/api/chat/${runId}/events`, {
      headers: { cookie: s.cookie, 'Last-Event-ID': evictedId },
    });
    expect(resEvicted.status).toBe(200);
    const framesEvicted = parseSseFrames(await resEvicted.text())
      .filter((f) => f.data)
      .map((f) => JSON.parse(f.data!) as { type: string; reason?: string; text?: string });
    expect(framesEvicted[0]).toEqual({ type: 'replay_truncated', reason: 'retention' });
    expect(framesEvicted.some((e) => e.text === 'chunk-3')).toBe(true);
    expect(framesEvicted.some((e) => e.text === 'chunk-1')).toBe(false);
    expect(framesEvicted.at(-1)).toMatchObject({ type: 'run_finished', status: 'succeeded' });

    // 2. Last-Event-ID 为 0-0 且流已被裁剪：同样发出 retention
    const resZero = await fetch(`${baseUrl}/api/chat/${runId}/events`, {
      headers: { cookie: s.cookie, 'Last-Event-ID': '0-0' },
    });
    expect(await resZero.text()).toContain('"reason":"retention"');

    // 3. Last-Event-ID 等于 retained head：未丢失任何后续事件，不应发 retention
    const resHead = await fetch(`${baseUrl}/api/chat/${runId}/events`, {
      headers: { cookie: s.cookie, 'Last-Event-ID': retainedHeadId },
    });
    const headBody = await resHead.text();
    expect(headBody).not.toContain('"reason":"retention"');
    expect(headBody).toContain('chunk-4');
    expect(headBody).toContain('"type":"run_finished"');
  });

  it('channel SSE fresh connection skips historical Redis events and receives only live events', async () => {
    const ch = await s.post<{ id: string }>('channels', { name: T.u('sse-live-only') });
    s.tr.channels.push(ch.id);
    extraKeys.push(channelStreamKey(ch.id));

    await publishChannelEventSafely(s.app.log, ch.id, {
      type: 'run.started',
      channelId: ch.id,
      runId: 'run_hist_1',
      agentId: 'agt_hist_1',
    });
    await publishChannelEventSafely(s.app.log, ch.id, {
      type: 'run.finished',
      channelId: ch.id,
      runId: 'run_hist_1',
      agentId: 'agt_hist_1',
      status: 'succeeded',
    });

    const ac = new AbortController();
    const res = await fetch(`${baseUrl}/api/channels/${ch.id}/events?after=0`, {
      headers: { cookie: s.cookie },
      signal: ac.signal,
    });
    expect(res.status).toBe(200);

    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let collected = '';
    const readFor = async (ms: number, stopOn?: string) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        const next = await Promise.race([
          reader.read(),
          Bun.sleep(Math.max(10, deadline - Date.now())).then(() => ({ value: undefined, done: false })),
        ]);
        if (next.value) collected += dec.decode(next.value, { stream: true });
        if (next.done || (stopOn && collected.includes(stopOn))) break;
      }
    };

    // 新连接初始化后不应收到历史 Redis 事件
    await readFor(150);
    expect(collected).not.toContain('run_hist_1');

    // 并发发布实时频道事件（验证 channelClient 并发连接合并与实时订阅投递）
    await Promise.all([
      publishChannelEventSafely(s.app.log, ch.id, {
        type: 'run.started',
        channelId: ch.id,
        runId: 'run_live_1',
        agentId: 'agt_live_1',
      }),
      publishChannelEventSafely(s.app.log, ch.id, {
        type: 'run.finished',
        channelId: ch.id,
        runId: 'run_live_1',
        agentId: 'agt_live_1',
        status: 'succeeded',
      }),
    ]);
    await readFor(1000, 'run_live_1');
    ac.abort();
    expect(collected).toContain('run_live_1');
    expect(collected).not.toContain('run_hist_1');
  });

  it('recovers Queue cache after waitUntilReady init failure when Redis becomes reachable', async () => {
    const unusedSrv = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
    const deadPort = unusedSrv.port;
    unusedSrv.stop(true);
    const script = `
      import { createServer, createConnection } from 'node:net';
      import { configureQueueProducer, getQueue, closeProducer } from './packages/api/src/queue/producer.js';
      setTimeout(() => { console.error('SCRIPT_TIMEOUT'); process.exit(2); }, 5000).unref();
      const u = new URL(${JSON.stringify(s.cfg.REDIS_URL)});
      configureQueueProducer('redis://127.0.0.1:${deadPort}' + u.pathname);
      const q1 = getQueue();
      let err1;
      try { await q1.waitUntilReady(); } catch (e) { err1 = e; }
      if (!err1) throw new Error('expected init failure');
      await Bun.sleep(20);
      const sockets = new Set();
      const proxy = createServer((c) => {
        sockets.add(c);
        c.pause();
        const up = createConnection(Number(u.port || 6379), u.hostname, () => {
          c.pipe(up);
          up.pipe(c);
          c.resume();
        });
        sockets.add(up);
        up.on('error', () => c.destroy());
        c.on('error', () => up.destroy());
        c.on('close', () => {
          sockets.delete(c);
          up.destroy();
        });
        up.on('close', () => {
          sockets.delete(up);
          c.destroy();
        });
      });
      await new Promise((r) => proxy.listen(${deadPort}, '127.0.0.1', r));
      const q2 = getQueue();
      if (q2 === q1) throw new Error('expected evicted Queue instance');
      await q2.waitUntilReady();
      await closeProducer();
      for (const sock of sockets) sock.destroy();
      await new Promise((r) => proxy.close(r));
      console.log('QUEUE_RECOVERED');
      process.exit(0);
    `;
    const run = Bun.spawnSync([process.execPath, '-e', script], {
      cwd: new URL('../../..', import.meta.url).pathname,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(run.exitCode, run.stderr.toString()).toBe(0);
    expect(run.stdout.toString()).toContain('QUEUE_RECOVERED');
  });
});
