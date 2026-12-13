import { afterEach, describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';

import { isUnifiedMode, localBus, setUnifiedMode } from '@agentport/core';
import type { Logger } from '@agentport/core/logger';
import * as S from '@agentport/shared';
import type { RedisClient } from 'bun';

import { parseAgentportRole, parseDbPoolMax } from '../../../scripts/unified-server.js';
import {
  closeSharedRedis,
  configureSharedRedis,
  publishUserEvent,
  subscribeSharedChannel,
  userEventsChannel,
} from '../src/redis-pubsub.js';
import { CHAT_PREWARM_CHANNEL, startPrewarmConsumer } from '../src/sandbox/prewarm.js';

const REPO_ROOT = resolve(import.meta.dir, '../../..');

function makeLogger(): Logger {
  const noop = () => undefined;
  const log = {
    info: noop,
    warn: noop,
    error: noop,
    debug: noop,
    trace: noop,
    fatal: noop,
    child: () => log,
  };
  return log as unknown as Logger;
}

type SubListener = (message: string, channel: string) => void;

class FakeRedisBus {
  createdClients = 0;
  subscriptions = new Map<string, Set<SubListener>>();
  published: Array<{ channel: string; payload: string }> = [];

  createClient = (): RedisClient => {
    this.createdClients += 1;
    const client = {
      onclose: null as ((err: Error) => void) | null,
      onconnect: null as (() => void) | null,
      subscribe: async (channel: string, listener: SubListener) => {
        let set = this.subscriptions.get(channel);
        if (!set) {
          set = new Set();
          this.subscriptions.set(channel, set);
        }
        set.add(listener);
      },
      unsubscribe: async (channel: string, listener?: SubListener) => {
        const set = this.subscriptions.get(channel);
        if (!set) return;
        if (listener) set.delete(listener);
        else set.clear();
        if (set.size === 0) this.subscriptions.delete(channel);
      },
      publish: async (channel: string, payload: string) => {
        this.published.push({ channel, payload });
        const listeners = this.subscriptions.get(channel);
        if (!listeners) return 0;
        for (const fn of Array.from(listeners)) fn(payload, channel);
        return listeners.size;
      },
      close: () => undefined,
    };
    return client as unknown as RedisClient;
  };

  emit(channel: string, payload: string): void {
    const listeners = this.subscriptions.get(channel);
    if (!listeners) return;
    for (const fn of Array.from(listeners)) fn(payload, channel);
  }
}

afterEach(async () => {
  await closeSharedRedis();
  localBus.clear();
  setUnifiedMode(false);
});

describe('unified runtime Zero-Hop pubsub', () => {
  test('delivers chat prewarm and user realtime events via localBus with zero Redis clients in unified mode', async () => {
    const bus = new FakeRedisBus();
    const logger = makeLogger();
    configureSharedRedis('redis://127.0.0.1:6379', logger, bus.createClient);
    setUnifiedMode(true);
    expect(isUnifiedMode()).toBe(true);

    const prewarmed: string[] = [];
    const prewarmConsumer = await startPrewarmConsumer({
      logger,
      sessions: {
        hasSession: () => false,
        canPrewarm: () => true,
        prewarm: async () => true,
      },
      prepareSpec: async (msg) => {
        prewarmed.push(`${msg.agentId}:${msg.userId}`);
        return null;
      },
    });

    // Zero Redis clients created for prewarm in unified mode
    expect(bus.createdClients).toBe(0);

    const t0 = performance.now();
    const delivered = localBus.publish(
      CHAT_PREWARM_CHANNEL,
      JSON.stringify({ agentId: 'agt_zero_hop', userId: 'usr_zero_hop', requestedAt: Date.now() }),
    );
    const elapsedMs = performance.now() - t0;
    expect(delivered).toBe(1);
    expect(elapsedMs).toBeLessThan(50);

    await Bun.sleep(10);
    expect(prewarmed).toEqual(['agt_zero_hop:usr_zero_hop']);

    // Worker publishUserEvent broadcasts straight to localBus without touching Redis
    const userPulses: string[] = [];
    const unsubUser = localBus.subscribe(userEventsChannel('usr_zero_hop'), (payload) => userPulses.push(payload));
    publishUserEvent(
      'usr_zero_hop',
      { type: 'run_status', conversationId: 'cnv_1', runId: 'run_1', status: 'running' },
      logger,
    );
    expect(userPulses).toEqual([
      JSON.stringify({ type: 'run_status', conversationId: 'cnv_1', runId: 'run_1', status: 'running' }),
    ]);
    expect(bus.createdClients).toBe(0);
    expect(bus.published).toHaveLength(0);

    unsubUser();
    await prewarmConsumer.close();
  });

  test('keeps Redis pubsub working for cancel/wake/session-cleanup even when unified mode is enabled', async () => {
    const bus = new FakeRedisBus();
    const logger = makeLogger();
    configureSharedRedis('redis://127.0.0.1:6379', logger, bus.createClient);
    setUnifiedMode(true);

    const received: string[] = [];
    const cancelSub = subscribeSharedChannel(S.runCancelKey('run_u1'), (msg) => received.push(`cancel:${msg}`), {
      logger,
    });
    const wakeSub = subscribeSharedChannel(S.runWakeKey('run_u1'), (msg) => received.push(`wake:${msg}`), { logger });
    const cleanupSub = subscribeSharedChannel(
      S.SESSION_CLEANUP_REQUEST_CHANNEL,
      (msg) => received.push(`cleanup:${msg}`),
      { logger },
    );
    await Promise.all([cancelSub.ready, wakeSub.ready, cleanupSub.ready]);

    expect(bus.createdClients).toBe(1);
    bus.emit(S.runCancelKey('run_u1'), '1');
    bus.emit(S.runWakeKey('run_u1'), '1');
    bus.emit(S.SESSION_CLEANUP_REQUEST_CHANNEL, '{"requestId":"req_1"}');

    expect(received).toEqual(['cancel:1', 'wake:1', 'cleanup:{"requestId":"req_1"}']);

    await Promise.all([cancelSub.close(), wakeSub.close(), cleanupSub.close()]);
  });

  test('falls back to Redis pubsub in standalone mode (unified=false)', async () => {
    const bus = new FakeRedisBus();
    const logger = makeLogger();
    configureSharedRedis('redis://127.0.0.1:6379', logger, bus.createClient);
    setUnifiedMode(false);

    const localReceived: string[] = [];
    const unsubLocal = localBus.subscribe(userEventsChannel('usr_std'), (p) => localReceived.push(p));

    const prewarmReceived: string[] = [];
    const prewarmConsumer = await startPrewarmConsumer({
      logger,
      sessions: {
        hasSession: () => false,
        canPrewarm: () => true,
        prewarm: async () => true,
      },
      prepareSpec: async (msg) => {
        prewarmReceived.push(msg.agentId);
        return null;
      },
    });

    // Standalone mode opens Redis subscriber for prewarm
    expect(bus.subscriptions.has(CHAT_PREWARM_CHANNEL)).toBe(true);
    bus.emit(
      CHAT_PREWARM_CHANNEL,
      JSON.stringify({ agentId: 'agt_redis', userId: 'usr_std', requestedAt: Date.now() }),
    );
    await Bun.sleep(10);
    expect(prewarmReceived).toEqual(['agt_redis']);

    // Standalone mode publishes user events to Redis, not localBus
    publishUserEvent('usr_std', { type: 'notification_unread', count: 2 }, logger);
    await Bun.sleep(10);
    expect(localReceived).toEqual([]);
    expect(bus.published).toEqual([
      {
        channel: userEventsChannel('usr_std'),
        payload: JSON.stringify({ type: 'notification_unread', count: 2 }),
      },
    ]);

    unsubLocal();
    await prewarmConsumer.close();
  });
});

describe('unified-server AGENTPORT_ROLE and DB_POOL_MAX validation', () => {
  test('parses valid AGENTPORT_ROLE and DB_POOL_MAX values and rejects invalid ones', () => {
    expect(parseAgentportRole(undefined)).toBe('all');
    expect(parseAgentportRole('')).toBe('all');
    expect(parseAgentportRole('  ')).toBe('all');
    expect(parseAgentportRole('all')).toBe('all');
    expect(parseAgentportRole('api')).toBe('api');
    expect(parseAgentportRole('worker')).toBe('worker');
    expect(() => parseAgentportRole('invalid')).toThrow('Invalid AGENTPORT_ROLE="invalid"');

    expect(parseDbPoolMax(undefined)).toBe(10);
    expect(parseDbPoolMax('')).toBe(10);
    expect(parseDbPoolMax('16')).toBe(16);
    expect(() => parseDbPoolMax('0')).toThrow('Invalid DB_POOL_MAX="0"');
    expect(() => parseDbPoolMax('101')).toThrow('Invalid DB_POOL_MAX="101"');
    expect(() => parseDbPoolMax('abc')).toThrow('Invalid DB_POOL_MAX="abc"');
  });

  test('rejects invalid AGENTPORT_ROLE with clear error and non-zero exit code', async () => {
    const proc = Bun.spawn(['bun', 'scripts/unified-server.ts'], {
      cwd: REPO_ROOT,
      env: { ...process.env, AGENTPORT_ROLE: 'scheduler' },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain('Invalid AGENTPORT_ROLE="scheduler"');
    expect(stderr).toContain('all, api, worker');
  });

  test('rejects missing DATABASE_URL and invalid DB_POOL_MAX in all mode', async () => {
    const envWithoutDb = { ...process.env, AGENTPORT_ROLE: 'all', DATABASE_URL: '' };
    const p1 = Bun.spawn(['bun', 'scripts/unified-server.ts'], {
      cwd: REPO_ROOT,
      env: envWithoutDb,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [code1, err1] = await Promise.all([p1.exited, new Response(p1.stderr).text()]);
    expect(code1).toBe(1);
    expect(err1).toContain('DATABASE_URL is required');

    const p2 = Bun.spawn(['bun', 'scripts/unified-server.ts'], {
      cwd: REPO_ROOT,
      env: { ...process.env, AGENTPORT_ROLE: 'all', DATABASE_URL: 'postgres://localhost/test', DB_POOL_MAX: '500' },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [code2, err2] = await Promise.all([p2.exited, new Response(p2.stderr).text()]);
    expect(code2).toBe(1);
    expect(err2).toContain('Invalid DB_POOL_MAX="500"');
  });
});
