import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Logger } from '@agentport/core/logger';
import { type Database, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import type { RedisClient } from 'bun';
import * as Bun from 'bun';

import { loadConfig } from '../src/config.js';
import { configureWrenContainer, requestWrenBuild } from '../src/data-domains/build.js';
import { OnDemandContainerController } from '../src/infra/on-demand-containers.js';
import { configureDoclingContainer, parseWithDocling } from '../src/knowledge/docling.js';
import { USER_EVENTS_CHANNEL_PREFIX, userEventsChannel } from '../src/redis-pubsub.js';
import { finalizeRun } from '../src/run-finish.js';
import {
  closeRunnerClient,
  configureRunnerClient,
  openRunCancel,
  openRunWake,
  publishUserEvent,
  runInSandbox,
} from '../src/runner-client.js';
import type { Sandbox, SandboxChild, SandboxProvider } from '../src/sandbox/docker.js';
import { CHAT_PREWARM_CHANNEL, startPrewarmConsumer } from '../src/sandbox/prewarm.js';
import { startSessionCleanupChannel } from '../src/sandbox/session-cleanup.js';
import { SessionSandboxes } from '../src/sandbox/sessions.js';

const APP_SECRET_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64url');
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  configureDoclingContainer(undefined);
  configureWrenContainer(undefined);
  await closeRunnerClient();
  while (cleanups.length) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function makeLogger(): Logger {
  const noop = () => undefined;
  const logger = {
    level: 'silent',
    info: noop,
    debug: noop,
    trace: noop,
    warn: noop,
    error: noop,
    fatal: noop,
    child: () => logger,
  };
  return logger as unknown as Logger;
}

function makeReadySandbox(id: string, readyGate?: Promise<void>): { sandbox: Sandbox; killed: () => boolean } {
  const exited = Promise.withResolvers<number>();
  let isKilled = false;
  let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
  const child: SandboxChild = {
    stdin: {
      write: () => 1,
      end: () => undefined,
    },
    stdout: new ReadableStream<Uint8Array>({
      start(c) {
        ctrl = c;
        const emitReady = () => {
          if (isKilled) return;
          try {
            c.enqueue(new TextEncoder().encode(`${JSON.stringify({ type: 'ready' })}\n`));
          } catch {}
        };
        if (readyGate) void readyGate.then(emitReady);
        else emitReady();
      },
    }),
    stderr: new ReadableStream<Uint8Array>({
      start(c) {
        c.close();
      },
    }),
    exited: exited.promise,
    exitCode: null,
    signalCode: null,
    kill: () => {
      if (isKilled) return;
      isKilled = true;
      try {
        ctrl?.close();
      } catch {}
      exited.resolve(0);
    },
  };
  return { sandbox: { id, child }, killed: () => isKilled };
}

class FakeRedisBus {
  readonly createdClients: Array<{ id: number; onconnect: (() => void) | null }> = [];
  readonly subscriptions = new Map<string, Set<(msg: string, ch: string) => void>>();
  readonly published: Array<{ channel: string; payload: string }> = [];
  readonly keys = new Set<string>();
  readonly unsubCalls: string[] = [];

  createClient = (): RedisClient => {
    const entry: { id: number; onconnect: (() => void) | null } = {
      id: this.createdClients.length + 1,
      onconnect: null,
    };
    this.createdClients.push(entry);
    const client = {
      onclose: null as ((err: Error) => void) | null,
      get onconnect() {
        return entry.onconnect;
      },
      set onconnect(fn: (() => void) | null) {
        entry.onconnect = fn;
      },
      subscribe: async (ch: string, fn: (msg: string, ch: string) => void) => {
        let set = this.subscriptions.get(ch);
        if (!set) this.subscriptions.set(ch, (set = new Set()));
        set.add(fn);
        return set.size;
      },
      unsubscribe: async (ch: string, fn: (msg: string, ch: string) => void) => {
        this.unsubCalls.push(ch);
        const set = this.subscriptions.get(ch);
        set?.delete(fn);
        if (set?.size === 0) this.subscriptions.delete(ch);
        return 0;
      },
      publish: async (ch: string, payload: string) => {
        this.published.push({ channel: ch, payload });
        this.emit(ch, payload);
        return this.subscriptions.get(ch)?.size ?? 0;
      },
      exists: async (key: string) => (this.keys.has(key) ? 1 : 0),
      del: async (key: string) => (this.keys.delete(key) ? 1 : 0),
      send: async (cmd: string, args: string[]) => {
        if (cmd === 'DEL' && args[0]) {
          this.keys.delete(args[0]);
          return 1;
        }
        if (cmd === 'PUBLISH' && args[0] && args[1] !== undefined) {
          this.published.push({ channel: args[0], payload: args[1] });
          this.emit(args[0], args[1]);
          return 1;
        }
        return '1-0';
      },
      expire: async () => 1,
      close: () => undefined,
    };
    return client as unknown as RedisClient;
  };

  emit(ch: string, payload: string): void {
    for (const fn of Array.from(this.subscriptions.get(ch) ?? [])) fn(payload, ch);
  }
}

describe('P1W2 config defaults for scale-to-zero containers', () => {
  test('parses docling and wren scale-to-zero env defaults and overrides', () => {
    const baseEnv = {
      DATABASE_URL: 'postgres://agentport:agentport@127.0.0.1:5432/agentport',
      REDIS_URL: 'redis://127.0.0.1:6379',
      APP_SECRET_KEY,
    };
    const def = loadConfig(baseEnv);
    expect(def.DOCLING_SCALE_TO_ZERO).toBe(false);
    expect(def.DOCLING_CONTAINER_NAME).toBe('agentport-docling-1');
    expect(def.DOCLING_IDLE_STOP_MS).toBe(60_000);
    expect(def.WREN_SCALE_TO_ZERO).toBe(false);
    expect(def.WREN_CONTAINER_NAME).toBe('agentport-wren-runtime-1');
    expect(def.WREN_IDLE_STOP_MS).toBe(120_000);

    const enabled = loadConfig({
      ...baseEnv,
      DOCLING_SCALE_TO_ZERO: 'true',
      DOCLING_CONTAINER_NAME: 'custom-docling',
      DOCLING_IDLE_STOP_MS: '45000',
      WREN_SCALE_TO_ZERO: '1',
      WREN_CONTAINER_NAME: 'custom-wren',
      WREN_IDLE_STOP_MS: '90000',
    });
    expect(enabled.DOCLING_SCALE_TO_ZERO).toBe(true);
    expect(enabled.DOCLING_CONTAINER_NAME).toBe('custom-docling');
    expect(enabled.DOCLING_IDLE_STOP_MS).toBe(45_000);
    expect(enabled.WREN_SCALE_TO_ZERO).toBe(true);
    expect(enabled.WREN_CONTAINER_NAME).toBe('custom-wren');
    expect(enabled.WREN_IDLE_STOP_MS).toBe(90_000);

    const emptyStr = loadConfig({
      ...baseEnv,
      DOCLING_SCALE_TO_ZERO: '',
      WREN_SCALE_TO_ZERO: 'false',
    });
    expect(emptyStr.DOCLING_SCALE_TO_ZERO).toBe(false);
    expect(emptyStr.WREN_SCALE_TO_ZERO).toBe(false);
  });
});

describe('OnDemandContainerController', () => {
  test('is zero-overhead pass-through when disabled', async () => {
    let inspectCalls = 0;
    let startCalls = 0;
    let stopCalls = 0;
    const ctrl = new OnDemandContainerController({
      enabled: false,
      containerName: 'agentport-docling-1',
      idleStopMs: 20,
      inspectRunning: async () => {
        inspectCalls += 1;
        return false;
      },
      startContainer: async () => {
        startCalls += 1;
      },
      stopContainer: async () => {
        stopCalls += 1;
      },
    });
    cleanups.push(() => ctrl.close());

    const result = await ctrl.withContainer(async () => 'ok');
    expect(result).toBe('ok');
    await Bun.sleep(40);
    expect(inspectCalls).toBe(0);
    expect(startCalls).toBe(0);
    expect(stopCalls).toBe(0);
    expect(ctrl.hasIdleTimer).toBe(false);
  });

  test('serializes concurrent starts, tracks refcounts, cancels idle stop on re-acquire, and stops after idle', async () => {
    let running = false;
    let startCalls = 0;
    let healthChecks = 0;
    const stopCalls: Array<{ name: string; graceSec: number }> = [];
    const startGate = Promise.withResolvers<void>();

    const ctrl = new OnDemandContainerController({
      enabled: true,
      containerName: 'agentport-docling-1',
      idleStopMs: 40,
      readyPollMs: 5,
      stopGraceSec: 10,
      logger: makeLogger(),
      inspectRunning: async () => running,
      startContainer: async () => {
        startCalls += 1;
        await startGate.promise;
        running = true;
      },
      checkHealth: async () => {
        healthChecks += 1;
        return healthChecks >= 2;
      },
      stopContainer: async (name, graceSec) => {
        stopCalls.push({ name, graceSec });
        running = false;
      },
    });
    cleanups.push(() => ctrl.close());

    const job1Gate = Promise.withResolvers<void>();
    const job2Gate = Promise.withResolvers<void>();
    const p1 = ctrl.withContainer(async () => {
      await job1Gate.promise;
      return 'r1';
    });
    const p2 = ctrl.withContainer(async () => {
      await job2Gate.promise;
      return 'r2';
    });
    const p3 = ctrl.withContainer(async () => 'r3');

    await Bun.sleep(10);
    expect(startCalls).toBe(1);
    expect(ctrl.activeRefs).toBe(3);

    startGate.resolve();
    expect(await p3).toBe('r3');
    expect(ctrl.activeRefs).toBe(2);
    expect(ctrl.hasIdleTimer).toBe(false);

    job1Gate.resolve();
    expect(await p1).toBe('r1');
    expect(ctrl.activeRefs).toBe(1);
    await Bun.sleep(55);
    expect(stopCalls).toHaveLength(0);

    job2Gate.resolve();
    expect(await p2).toBe('r2');
    expect(ctrl.activeRefs).toBe(0);
    expect(ctrl.hasIdleTimer).toBe(true);

    // Re-acquiring before idle timeout cancels the idle timer and avoids restarting
    await Bun.sleep(15);
    const p4 = await ctrl.withContainer(async () => 'r4');
    expect(p4).toBe('r4');
    expect(startCalls).toBe(1);
    expect(stopCalls).toHaveLength(0);

    // After idleStopMs with 0 refs, container stops with t=10
    await Bun.sleep(70);
    expect(stopCalls).toEqual([{ name: 'agentport-docling-1', graceSec: 10 }]);
  });

  test('close() clears pending idle stop timer so container is not stopped after shutdown', async () => {
    let stopCalls = 0;
    const ctrl = new OnDemandContainerController({
      enabled: true,
      containerName: 'agentport-wren-runtime-1',
      idleStopMs: 35,
      inspectRunning: async () => true,
      startContainer: async () => undefined,
      stopContainer: async () => {
        stopCalls += 1;
      },
    });

    await ctrl.withContainer(async () => 'done');
    expect(ctrl.hasIdleTimer).toBe(true);
    await ctrl.close();
    expect(ctrl.hasIdleTimer).toBe(false);
    await Bun.sleep(60);
    expect(stopCalls).toBe(0);
  });

  test('drives real Docker Engine Unix socket inspect/start/stop and HTTP health polling + Docling/Wren wiring', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentport-ondemand-sock-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const sockPath = join(dir, 'docker.sock');

    let containerRunning = false;
    const dockerRequests: string[] = [];
    const dockerServer = Bun.serve({
      unix: sockPath,
      fetch(req) {
        const u = new URL(req.url);
        dockerRequests.push(`${req.method} ${u.pathname}${u.search}`);
        if (req.method === 'GET' && u.pathname === '/containers/agentport-docling-1/json') {
          return Response.json({ State: { Running: containerRunning } });
        }
        if (req.method === 'POST' && u.pathname === '/containers/agentport-docling-1/start') {
          containerRunning = true;
          return new Response(null, { status: 204 });
        }
        if (req.method === 'POST' && u.pathname === '/containers/agentport-docling-1/stop') {
          containerRunning = false;
          return new Response(null, { status: 204 });
        }
        return new Response('not found', { status: 404 });
      },
    });
    cleanups.push(() => dockerServer.stop(true));

    let healthAttempts = 0;
    const appServer = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === '/health') {
          healthAttempts += 1;
          return healthAttempts >= 2 ? Response.json({ status: 'ok' }) : new Response('warming', { status: 503 });
        }
        if (u.pathname === '/v1/convert/file') {
          return Response.json({
            status: 'success',
            document: {
              json_content: {
                body: { children: [{ $ref: '#/texts/0' }] },
                texts: [{ self_ref: '#/texts/0', label: 'text', text: 'Hello Docling', prov: [{ page_no: 1 }] }],
                tables: [],
                pictures: [],
              },
            },
          });
        }
        if (u.pathname === '/build') {
          return Response.json({ ok: true, mdlManifest: '{"catalog":"c"}', log: 'built', logTruncated: false });
        }
        return new Response('not found', { status: 404 });
      },
    });
    cleanups.push(() => appServer.stop(true));
    const baseUrl = appServer.url.toString().replace(/\/+$/, '');

    const ctrl = new OnDemandContainerController({
      enabled: true,
      containerName: 'agentport-docling-1',
      idleStopMs: 35,
      readyPollMs: 5,
      stopGraceSec: 10,
      healthUrl: `${baseUrl}/health`,
      socketPath: sockPath,
      logger: makeLogger(),
    });
    cleanups.push(() => ctrl.close());

    configureDoclingContainer(ctrl);
    const parsed = await parseWithDocling({
      bytes: new TextEncoder().encode('%PDF-1.4'),
      filename: 'demo.pdf',
      mimeType: 'application/pdf',
      parserUrl: baseUrl,
    });
    expect(parsed.markdown).toContain('Hello Docling');

    configureWrenContainer(ctrl);
    const built = await requestWrenBuild({
      wrenRuntimeUrl: baseUrl,
      projectFiles: { 'wren_project.yml': 'data_source: postgres\n' },
      datasource: 'postgres',
      signal: new AbortController().signal,
    });
    expect(built.ok).toBe(true);

    await Bun.sleep(70);
    expect(dockerRequests).toEqual([
      'GET /containers/agentport-docling-1/json',
      'POST /containers/agentport-docling-1/start',
      'GET /containers/agentport-docling-1/json',
      'POST /containers/agentport-docling-1/stop?t=10',
    ]);
    expect(healthAttempts).toBe(2);
    expect(containerRunning).toBe(false);
  });
});

describe('JIT sandbox prewarm consumer & SessionSandboxes.prewarm', () => {
  test('drops stale messages, enforces per-user concurrency=1, skips active/warm sessions, and falls back after holdMs', async () => {
    const bus = new FakeRedisBus();
    configureRunnerClient('redis://127.0.0.1:6379', makeLogger(), bus.createClient);

    const created: string[] = [];
    const destroyed: string[] = [];
    let seq = 0;
    const provider: SandboxProvider = {
      create: async () => {
        const id = `sbx_pw_${++seq}`;
        created.push(id);
        return makeReadySandbox(id).sandbox;
      },
      destroy: async (s) => {
        destroyed.push(s.id);
        s.child.kill('SIGKILL');
      },
      destroyById: async (id) => void destroyed.push(id),
    };

    const sessions = new SessionSandboxes({
      provider,
      idleTimeoutMs: 60_000,
      maxWarmShells: 2,
      maxActive: 4,
      logger: makeLogger(),
      resolveRuntimeEnvironment: async () => ({
        environmentId: 'rte_1',
        environmentName: 'default',
        versionId: 'rtev_1',
        imageId: 'agentport/sandbox:dev',
      }),
    });
    cleanups.push(() => sessions.close());

    const root = mkdtempSync(join(tmpdir(), 'agentport-prewarm-'));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const specFor = (conversationId: string, agentId = 'agt_1') => ({
      agentId,
      conversationId,
      runtimeEnvironmentId: null,
      workspaceDir: root,
      outputsDir: root,
      inputsDir: root,
      sessionsDir: root,
    });

    const preparedCalls: string[] = [];
    const user1Gate = Promise.withResolvers<void>();
    let nowMs = 1_000_000;

    const consumer = await startPrewarmConsumer({
      logger: makeLogger(),
      sessions,
      maxMessageAgeMs: 5_000,
      holdMs: 45,
      now: () => nowMs,
      prepareSpec: async (msg) => {
        preparedCalls.push(`${msg.userId}:${msg.conversationId ?? 'none'}`);
        if (msg.userId === 'usr_1' && msg.conversationId === 'conv_u1_a') {
          await user1Gate.promise;
        }
        return msg.conversationId ? specFor(msg.conversationId, msg.agentId) : null;
      },
    });
    cleanups.push(() => consumer.close());

    // 1. Stale message (> 5000ms) is dropped
    bus.emit(
      CHAT_PREWARM_CHANNEL,
      JSON.stringify({
        conversationId: 'conv_stale',
        agentId: 'agt_1',
        userId: 'usr_stale',
        requestedAt: nowMs - 5_001,
      }),
    );
    // Invalid JSON is safely ignored
    bus.emit(CHAT_PREWARM_CHANNEL, '{broken json');
    await Bun.sleep(10);
    expect(preparedCalls).toEqual([]);

    // 2. Per-user concurrency = 1: second request for usr_1 while first is in-flight is dropped, while usr_2 proceeds
    bus.emit(
      CHAT_PREWARM_CHANNEL,
      JSON.stringify({ conversationId: 'conv_u1_a', agentId: 'agt_1', userId: 'usr_1', requestedAt: nowMs - 100 }),
    );
    bus.emit(
      CHAT_PREWARM_CHANNEL,
      JSON.stringify({ conversationId: 'conv_u1_b', agentId: 'agt_1', userId: 'usr_1', requestedAt: nowMs - 50 }),
    );
    bus.emit(
      CHAT_PREWARM_CHANNEL,
      JSON.stringify({ conversationId: 'conv_u2', agentId: 'agt_1', userId: 'usr_2', requestedAt: nowMs - 50 }),
    );
    await Bun.sleep(15);
    expect(preparedCalls).toEqual(['usr_1:conv_u1_a', 'usr_2:conv_u2']);
    expect(sessions.hasSession('conv_u2')).toBe(true);

    // 3. Duplicate prewarm for already-warm conversationId is skipped before prepareSpec
    bus.emit(
      CHAT_PREWARM_CHANNEL,
      JSON.stringify({ conversationId: 'conv_u2', agentId: 'agt_1', userId: 'usr_other', requestedAt: nowMs }),
    );
    await Bun.sleep(10);
    expect(preparedCalls).toEqual(['usr_1:conv_u1_a', 'usr_2:conv_u2']);

    // Release usr_1 prewarm
    user1Gate.resolve();
    await Bun.sleep(15);
    expect(sessions.hasSession('conv_u1_a')).toBe(true);
    expect(created).toHaveLength(2);

    // 4. Real run acquires conv_u1_a -> instant warm hit (no 3rd container created!)
    const [firstCreated, secondCreated] = created;
    expect(firstCreated).toBeDefined();
    expect(secondCreated).toBeDefined();
    const lease = await sessions.acquire(specFor('conv_u1_a'), new AbortController().signal, 'run_real_1');
    expect(lease.sandboxId).toBe(secondCreated!);
    expect(created).toHaveLength(2);

    // 5. conv_u2 receives no run within holdMs (45ms) -> automatically destroyed (zero resident waste)
    await Bun.sleep(60);
    expect(destroyed).toContain(firstCreated!);
    expect(sessions.hasSession('conv_u2')).toBe(false);
    // conv_u1_a is held by real run so it stays alive
    expect(sessions.hasSession('conv_u1_a')).toBe(true);
    await lease.release({ reuse: false });
  });

  test('real acquire arriving during in-flight prewarm seamlessly takes over without busy error', async () => {
    const readyGate = Promise.withResolvers<void>();
    let createCalls = 0;
    const provider: SandboxProvider = {
      create: async () => {
        createCalls += 1;
        return makeReadySandbox(`sbx_race_${createCalls}`, readyGate.promise).sandbox;
      },
      destroy: async (s) => s.child.kill('SIGKILL'),
      destroyById: async () => undefined,
    };
    const sessions = new SessionSandboxes({
      provider,
      idleTimeoutMs: 60_000,
      maxWarmShells: 2,
      maxActive: 4,
      logger: makeLogger(),
      resolveRuntimeEnvironment: async () => ({
        environmentId: 'rte_1',
        environmentName: 'default',
        versionId: 'rtev_1',
        imageId: 'agentport/sandbox:dev',
      }),
    });
    cleanups.push(() => sessions.close());

    const root = mkdtempSync(join(tmpdir(), 'agentport-prewarm-race-'));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const spec = {
      agentId: 'agt_1',
      conversationId: 'conv_race',
      runtimeEnvironmentId: null,
      workspaceDir: root,
      outputsDir: root,
      inputsDir: root,
      sessionsDir: root,
    };

    const prewarmP = sessions.prewarm(spec, new AbortController().signal, 20_000);
    await Bun.sleep(10);
    const acquireP = sessions.acquire(spec, new AbortController().signal, 'run_takeover');

    readyGate.resolve();
    const [prewarmed, lease] = await Promise.all([prewarmP, acquireP]);
    expect(prewarmed).toBe(true);
    expect(lease.sandboxId).toBe('sbx_race_1');
    expect(createCalls).toBe(1);
    await lease.release({ reuse: false });
  });
});

describe('Shared Redis Pub/Sub multiplexing & user realtime event pulses', () => {
  test('multiplexes cancel, wake, session-cleanup, and prewarm on ONE subscriber connection and routes cleanly', async () => {
    const bus = new FakeRedisBus();
    const logger = makeLogger();
    configureRunnerClient('redis://127.0.0.1:6379', logger, bus.createClient);

    const cancel = openRunCancel('run_mux_1', logger);
    await cancel.ready;
    let woke = 0;
    const wake = openRunWake('run_mux_1', () => void (woke += 1), logger);
    await wake.ready;

    const cleanedConvs: string[] = [];
    const cleanupCh = await startSessionCleanupChannel({
      redisUrl: 'redis://127.0.0.1:6379',
      logger,
      sessions: {
        closeIdle: async (conversationId) => {
          cleanedConvs.push(conversationId);
        },
      },
    });

    const prewarmedAgents: string[] = [];
    const prewarmCh = await startPrewarmConsumer({
      logger,
      sessions: {
        hasSession: () => false,
        canPrewarm: () => true,
        prewarm: async () => true,
      },
      prepareSpec: async (msg) => {
        prewarmedAgents.push(msg.agentId);
        return null;
      },
    });
    cleanups.push(async () => {
      await prewarmCh.close();
      await cleanupCh.close();
      wake.close();
      cancel.close();
    });

    // Only 2 Redis clients total: 1 shared subscriber + 1 shared publisher (from cancel exists() check)
    expect(bus.createdClients).toHaveLength(2);

    bus.emit(S.runWakeKey('run_mux_1'), '1');
    expect(woke).toBe(1);

    bus.emit(S.runCancelKey('run_mux_1'), '1');
    expect(cancel.isCancelled).toBe(true);

    bus.emit(
      S.SESSION_CLEANUP_REQUEST_CHANNEL,
      JSON.stringify({
        requestId: 'req_clean_1',
        deadline: Date.now() + 10_000,
        targets: [{ conversationId: 'conv_clean_1', sandboxIds: [] }],
      }),
    );
    bus.emit(CHAT_PREWARM_CHANNEL, JSON.stringify({ agentId: 'agt_mux', userId: 'usr_mux', requestedAt: Date.now() }));
    await Bun.sleep(15);

    expect(cleanedConvs).toEqual(['conv_clean_1']);
    expect(prewarmedAgents).toEqual(['agt_mux']);
    expect(bus.published.some((p) => p.channel === S.sessionCleanupAckChannel('req_clean_1'))).toBe(true);
    // Still only 2 Redis clients total!
    expect(bus.createdClients).toHaveLength(2);

    // Closing wake unsubscribes only wake while others stay active
    wake.close();
    await Bun.sleep(5);
    expect(bus.unsubCalls).toContain(S.runWakeKey('run_mux_1'));
    expect(bus.subscriptions.has(CHAT_PREWARM_CHANNEL)).toBe(true);
  });

  test('publishes user realtime event pulses for run status, finalizeRun, and question_requested', async () => {
    const bus = new FakeRedisBus();
    const logger = makeLogger();
    configureRunnerClient('redis://127.0.0.1:6379', logger, bus.createClient);

    expect(userEventsChannel('usr_42')).toBe(`${USER_EVENTS_CHANNEL_PREFIX}usr_42`);
    publishUserEvent(
      'usr_42',
      { type: 'approval_pending', conversationId: 'conv_42', runId: 'run_42', count: 1 },
      logger,
    );
    await Bun.sleep(5);
    expect(bus.published.at(-1)).toEqual({
      channel: 'agentport:user:events:usr_42',
      payload: JSON.stringify({ type: 'approval_pending', conversationId: 'conv_42', runId: 'run_42', count: 1 }),
    });

    // finalizeRun emits run_status + notification_unread for failed run
    const fakeDb = {
      transaction: async <T>(fn: (tx: Database) => Promise<T>) => fn(fakeDb as unknown as Database),
      update: () => ({
        set: () => ({
          where: () => ({
            returning: async () => [
              {
                id: 'run_fin_pulse',
                channelId: null,
                agentId: 'agt_1',
                conversationId: 'conv_pulse',
                initiatedBy: 'usr_pulse',
                departmentId: null,
                scheduleId: null,
                trigger: 'chat',
                costUsd: null,
                metadata: {},
              },
            ],
          }),
        }),
      }),
      insert: () => ({
        values: () => {
          const p = Promise.resolve([{ id: 'ins_1' }]);
          return Object.assign(p, {
            onConflictDoNothing: () => ({ returning: async () => [{ id: 'ins_1' }] }),
            returning: () => p,
          });
        },
      }),
      select: () => ({
        from: () => ({
          where: () => Object.assign(Promise.resolve([]), { for: async () => [] }),
        }),
      }),
    } as unknown as Database;

    await finalizeRun({
      db: fakeDb,
      logger,
      runId: 'run_fin_pulse',
      event: { type: 'run_finished', status: 'failed', error: 'boom' },
      audit: { action: 'agent.run.finished', status: 'error', dedupeKey: 'aud_pulse' },
    });
    await Bun.sleep(10);

    const pulsePayloads = bus.published
      .filter((p) => p.channel === 'agentport:user:events:usr_pulse')
      .map((p) => JSON.parse(p.payload) as Record<string, unknown>);
    expect(pulsePayloads).toContainEqual({
      type: 'run_status',
      conversationId: 'conv_pulse',
      runId: 'run_fin_pulse',
      status: 'failed',
    });
    expect(pulsePayloads).toContainEqual({
      type: 'notification_unread',
      conversationId: 'conv_pulse',
      runId: 'run_fin_pulse',
    });

    // runInSandbox emits question_pending + notification_unread on question_requested
    const questionRow = {
      id: 'q_1',
      runId: 'run_q_pulse',
      requestId: 'req_q_1',
      toolUseId: 'tu_q_1',
      questions: [
        {
          question: '继续吗？',
          header: '确认',
          options: [{ label: '是', description: '继续', value: 'yes' }],
          multiSelect: false,
        },
      ],
      status: 'pending' as const,
      answers: null,
      closeReason: null,
      createdAt: new Date(),
      resolvedAt: null,
      expiresAt: new Date(Date.now() + 60_000),
    };
    const qDb = {
      insert: (table: unknown) => ({
        values: () => {
          const rows = table === schema.runQuestions ? [questionRow] : [{ id: 'ntf_1' }];
          const p = Promise.resolve(rows);
          return Object.assign(p, {
            onConflictDoNothing: () => ({ returning: async () => rows }),
            returning: () => p,
          });
        },
      }),
      update: () => ({
        set: () => ({
          where: () => ({
            returning: async () => [],
          }),
        }),
      }),
      select: () => ({
        from: () => ({
          where: () => ({
            orderBy: async () => [],
          }),
        }),
      }),
    } as unknown as Database;

    const cancel = openRunCancel('run_q_pulse', logger);
    cleanups.push(() => cancel.close());
    await runInSandbox({
      db: qDb,
      run: { id: 'run_q_pulse', initiatedBy: 'usr_q', channelId: null, conversationId: 'conv_q' },
      timeoutMs: 10_000,
      task: {
        prompt: 'hi',
        model: 'claude-sonnet-4-5',
        maxTurns: 1,
        maxBudgetUsd: 1,
        permissionMode: 'dontAsk',
        mcpServers: [],
        mcpServerIds: {},
        mcpApprovalTools: [],
        skills: [],
        hasWorkflows: false,
        extraAllowedTools: [],
        extraDisallowedTools: [],
        allowSubAgents: false,
        maxFieldBytes: 65_536,
        plugins: [],
        subAgents: [],
        userMessageUuid: '00000000-0000-0000-0000-000000000009',
        memoryPolicy: S.DEFAULT_MEMORY_POLICY,
      },
      lease: {
        sandboxId: 'sbx_q',
        sessionToken: 'stok_q',
        runtimeEnvironment: {
          environmentId: 'rte_1',
          environmentName: 'default',
          versionId: 'rtev_1',
          imageId: 'agentport/sandbox:dev',
        },
        start: async (req) => {
          const done = Promise.withResolvers<S.ExecutionSettlement>();
          queueMicrotask(() => {
            req.onEvent({
              type: 'question_requested',
              requestId: 'req_q_1',
              toolUseId: 'tu_q_1',
              questions: questionRow.questions,
            });
            setTimeout(() => {
              req.onEvent({ type: 'run_finished', status: 'succeeded' });
              done.resolve({ state: 'stopped', code: 0, signal: null });
            }, 25);
          });
          return {
            done: done.promise,
            send: () => true,
            cancel: async () => ({ state: 'stopped', code: 0, signal: null }),
          };
        },
        release: async () => undefined,
      },
      env: {},
      cancel,
      logger,
    });
    await Bun.sleep(10);

    const qPulses = bus.published
      .filter((p) => p.channel === 'agentport:user:events:usr_q')
      .map((p) => JSON.parse(p.payload) as Record<string, unknown>);
    expect(qPulses).toContainEqual({
      type: 'question_pending',
      conversationId: 'conv_q',
      runId: 'run_q_pulse',
      count: 1,
    });
    expect(qPulses).toContainEqual({
      type: 'notification_unread',
      conversationId: 'conv_q',
      runId: 'run_q_pulse',
    });
  });
});
