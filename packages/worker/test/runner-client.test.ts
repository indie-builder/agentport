import { afterAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';

import * as S from '@agentport/shared';
import { RedisClient } from 'bun';
import pino from 'pino';

import {
  acquireSessionSandbox,
  closeRunnerClient,
  configureRunnerClient,
  openRunCancel,
  publishRun,
  runInSandbox,
} from '../src/runner-client.js';
import type { SessionSandboxLease, SessionSandboxSpec } from '../src/sandbox/sessions.js';

const redisUrl = process.env.REDIS_URL ?? '';
const logger = pino({ level: 'silent' });

async function probeRedis(url: string) {
  if (!url) return false;
  const c = new RedisClient(url, { connectionTimeout: 1_000, maxRetries: 1, autoReconnect: false });
  try {
    await c.connect();
    return (await c.ping()) === 'PONG';
  } catch {
    return false;
  } finally {
    c.close();
  }
}

const redisReady = await probeRedis(redisUrl);

describe.skipIf(!redisReady)('worker runner-client stream TTL cadence and cancel reuse', () => {
  beforeEach(() => {
    configureRunnerClient(redisUrl, logger);
  });

  afterAll(async () => {
    await closeRunnerClient();
  });

  it('refreshes stream TTL only on initial, every 64th, and terminal events', async () => {
    const runId = `run_ttl_${crypto.randomUUID().slice(0, 8)}`;
    const expireSpy = spyOn(RedisClient.prototype, 'expire');
    const sendSpy = spyOn(RedisClient.prototype, 'send');
    try {
      await publishRun(runId, { type: 'run_started', runId, conversationId: 'conv_ttl' }, logger);
      for (let i = 0; i < 130; i += 1) {
        await publishRun(runId, { type: 'text_delta', text: 'a', blockIndex: 0 }, logger);
      }
      await publishRun(runId, { type: 'run_finished', status: 'succeeded' }, logger);

      const xaddCalls = sendSpy.mock.calls.filter(([cmd]) => cmd === 'XADD');
      expect(xaddCalls).toHaveLength(132);
      expect(expireSpy).toHaveBeenCalledTimes(4);

      const client = new RedisClient(redisUrl);
      try {
        const key = S.runStreamKey(runId);
        expect(await client.xlen(key)).toBe(132);
        const ttl = await client.ttl(key);
        expect(ttl).toBeGreaterThan(0);
        expect(ttl).toBeLessThanOrEqual(S.STREAM_TTL_SECONDS);
        await client.del(key);
      } finally {
        client.close();
      }
    } finally {
      expireSpy.mockRestore();
      sendSpy.mockRestore();
    }
  });

  it('reuses a single cancel subscription across acquireSessionSandbox and runInSandbox', async () => {
    const runId = `run_sub_${crypto.randomUUID().slice(0, 8)}`;
    const ac = new AbortController();
    const subSpy = spyOn(RedisClient.prototype, 'subscribe');
    const existsSpy = spyOn(RedisClient.prototype, 'exists');
    const unsubSpy = spyOn(RedisClient.prototype, 'unsubscribe');

    const spec: SessionSandboxSpec = {
      agentId: 'agt_1',
      conversationId: 'conv_1',
      runtimeEnvironmentId: null,
      workspaceDir: '/tmp/ws',
      outputsDir: '/tmp/out',
      inputsDir: '/tmp/in',
      sessionsDir: '/tmp/ses',
    };
    const task: S.SandboxTaskInput = {
      prompt: 'hi',
      model: 'claude-test',
      maxTurns: 1,
      maxBudgetUsd: 1,
      userMessageUuid: crypto.randomUUID(),
    };
    const fakeLease: SessionSandboxLease = {
      sandboxId: 'sbx_test',
      sessionToken: 'stok_test',
      runtimeEnvironment: {
        environmentId: 'rte_1',
        environmentName: 'default',
        versionId: 'rtv_1',
        imageId: 'img_1',
      },
      async start(input) {
        queueMicrotask(() => {
          input.onEvent({ type: 'assistant_text', text: 'done', blockIndex: 0 });
          input.onEvent({ type: 'run_finished', status: 'succeeded', turns: 1 });
        });
        return {
          done: Promise.resolve({ state: 'stopped', code: 0, signal: null }),
          send: () => true,
          cancel: async () => ({ state: 'stopped', code: 0, signal: null }),
        };
      },
      async release() {},
    };

    try {
      const cancel = openRunCancel(runId, logger, ac.signal);
      try {
        const lease = await acquireSessionSandbox(
          runId,
          { acquire: async () => fakeLease },
          spec,
          ac.signal,
          logger,
          cancel,
        );
        const out = await runInSandbox({
          runId,
          timeoutMs: 5_000,
          task,
          lease,
          signal: ac.signal,
          cancel,
          env: {},
          logger,
        });
        expect(out.status).toBe('succeeded');
      } finally {
        cancel.close();
      }
      await Bun.sleep(10);

      const ch = S.runCancelKey(runId);
      const hasChannel = (c: string | string[]) => c === ch || (Array.isArray(c) && c.includes(ch));
      expect(subSpy.mock.calls.filter(([c]) => hasChannel(c))).toHaveLength(1);
      expect(existsSpy.mock.calls.filter(([c]) => c === ch)).toHaveLength(1);
      expect(unsubSpy.mock.calls.filter(([c]) => hasChannel(c))).toHaveLength(1);
    } finally {
      subSpy.mockRestore();
      existsSpy.mockRestore();
      unsubSpy.mockRestore();
    }
  });

  it('catches cancellation arriving between acquireSessionSandbox and runInSandbox without starting lease', async () => {
    const runId = `run_mid_${crypto.randomUUID().slice(0, 8)}`;
    const ac = new AbortController();
    let started = false;
    const fakeLease: SessionSandboxLease = {
      sandboxId: 'sbx_mid',
      sessionToken: 'stok_mid',
      runtimeEnvironment: {
        environmentId: 'rte_1',
        environmentName: 'default',
        versionId: 'rtv_1',
        imageId: 'img_1',
      },
      async start() {
        started = true;
        return {
          done: Promise.resolve({ state: 'stopped', code: 0, signal: null }),
          send: () => true,
          cancel: async () => ({ state: 'stopped', code: 0, signal: null }),
        };
      },
      async release() {},
    };
    const spec: SessionSandboxSpec = {
      agentId: 'agt_1',
      conversationId: 'conv_1',
      runtimeEnvironmentId: null,
      workspaceDir: '/tmp/ws',
      outputsDir: '/tmp/out',
      inputsDir: '/tmp/in',
      sessionsDir: '/tmp/ses',
    };
    const task: S.SandboxTaskInput = {
      prompt: 'hi',
      model: 'claude-test',
      maxTurns: 1,
      maxBudgetUsd: 1,
      userMessageUuid: crypto.randomUUID(),
    };

    const cancel = openRunCancel(runId, logger, ac.signal);
    const pub = new RedisClient(redisUrl);
    try {
      const lease = await acquireSessionSandbox(
        runId,
        { acquire: async () => fakeLease },
        spec,
        ac.signal,
        logger,
        cancel,
      );
      await cancel.ready;
      await pub.set(S.runCancelKey(runId), '1', 'EX', 60);
      await pub.publish(S.runCancelKey(runId), '1');
      for (const t0 = performance.now(); !cancel.isCancelled && performance.now() - t0 < 1_000;) {
        await Bun.sleep(5);
      }
      expect(cancel.isCancelled).toBe(true);

      const out = await runInSandbox({
        runId,
        timeoutMs: 5_000,
        task,
        lease,
        signal: ac.signal,
        cancel,
        env: {},
        logger,
      });
      expect(started).toBe(false);
      expect(out.status).toBe('cancelled');
    } finally {
      cancel.close();
      await pub.del(S.runCancelKey(runId));
      pub.close();
    }
  });
});
