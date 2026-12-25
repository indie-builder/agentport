import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as core from '@agentport/core';
import type { Logger } from '@agentport/core/logger';
import { type Database, repo, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import type { RedisClient } from 'bun';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

import type { Config } from '../src/config.js';
import { loadChildren, resolveAgentVersionSnapshot } from '../src/handlers.js';
import { assertUsableImage } from '../src/knowledge/sdk-jobs.js';
import { startWorkerModelProxy } from '../src/model-proxy.js';
import { configureOneShotConcurrency, runOneShotSdkQuery } from '../src/one-shot-sdk.js';
import { finalizeRun } from '../src/run-finish.js';
import {
  closeRunnerClient,
  configureRunnerClient,
  openRunCancel,
  openRunWake,
  runInSandbox,
} from '../src/runner-client.js';
import { createStreamBlockIds } from '../src/runner-runtimes.js';
import { promptWithOpenUiAction } from '../src/runs/outputs.js';
import type { Sandbox, SandboxChild, SandboxProvider } from '../src/sandbox/docker.js';
import { SessionSandboxes } from '../src/sandbox/sessions.js';
import { prepareRunWorkspace, sweepStaleWorkspaces, syncWorkspaceToSession } from '../src/session-workspace.js';

const APP_SECRET_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64url');
const dialect = new PgDialect();

function makeLogger(warns: Array<{ obj: unknown; msg: string }> = []): Logger {
  const noop = () => undefined;
  const logger = {
    level: 'silent',
    info: noop,
    debug: noop,
    trace: noop,
    error: noop,
    fatal: noop,
    warn: (obj: unknown, msg?: string) => {
      if (typeof obj === 'string') warns.push({ obj: undefined, msg: obj });
      else warns.push({ obj, msg: msg ?? '' });
    },
    child: () => logger,
  };
  return logger as unknown as Logger;
}

function makeTestConfig(overrides: Partial<Config> = {}): Config {
  return {
    NODE_ENV: 'test',
    LOG_LEVEL: 'error',
    REDIS_URL: 'redis://127.0.0.1:6379',
    DATABASE_URL: 'postgres://agentport:agentport@127.0.0.1:5432/agentport',
    DB_POOL_MAX: 2,
    WORKSPACES_DIR: tmpdir(),
    SANDBOX_IMAGE: 'agentport/sandbox:dev',
    SANDBOX_EGRESS: 'open',
    SANDBOX_MEMORY: '1g',
    SANDBOX_CPUS: 1,
    SANDBOX_PIDS: 128,
    SANDBOX_IDLE_TIMEOUT_MS: 90_000,
    SANDBOX_WARM_RUNNER_TTL_MS: 15_000,
    SANDBOX_MAX_WARM_SHELLS: 2,
    SANDBOX_MAX_ACTIVE: 2,
    AGENT_MAX_CONCURRENT: 1,
    ONE_SHOT_MAX_CONCURRENT: 1,
    DOCLING_MAX_CONCURRENT: 1,
    DOCLING_SCALE_TO_ZERO: false,
    DOCLING_CONTAINER_NAME: 'agentport-docling-1',
    DOCLING_IDLE_STOP_MS: 60_000,
    RETAIN_RUN_DAYS: 30,
    RETAIN_MESSAGE_DAYS: 90,
    RETAIN_AGENT_VERSIONS: 10,
    AGENT_TIMEOUT_MS: 60_000,
    SCHEDULE_RECONCILE_MS: 300_000,
    SANDBOX_MAX_FIELD_BYTES: S.DEFAULT_SANDBOX_MAX_FIELD_BYTES,
    SANDBOX_API_URL: 'http://127.0.0.1:3000',
    APP_SECRET_KEY,
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:9999',
    ANTHROPIC_API_KEY: 'sk-env-fallback',
    MODEL_PROXY_PORT: 0,
    MODEL_PROVIDER_PRIVATE_HOST_ALLOWLIST: '127.0.0.1',
    WREN_RUNTIME_URL: 'http://127.0.0.1:5010',
    WREN_SCALE_TO_ZERO: false,
    WREN_CONTAINER_NAME: 'agentport-wren-runtime-1',
    WREN_IDLE_STOP_MS: 120_000,
    KNOWLEDGE_DIR: tmpdir(),
    KNOWLEDGE_SUMMARY_MODEL: undefined,
    EVAL_JUDGE_MODEL: undefined,
    DATA_DOMAIN_ENRICH_MODEL: undefined,
    KNOWLEDGE_PRIVATE_HOST_ALLOWLIST: '',
    WEBHOOK_PRIVATE_HOST_ALLOWLIST: '',
    ...overrides,
  };
}

interface FakeProxyDbState {
  activeRuns: Array<{
    id: string;
    status: string;
    conversationId: string;
    agentId: string;
    modelTokenHash: string | null;
  }>;
  providers: Array<typeof schema.modelProviders.$inferSelect>;
  providerRequestLogs: Array<Record<string, unknown>>;
  notifications: Array<Record<string, unknown>>;
  audits: Array<Record<string, unknown>>;
  failMarkServedProvider?: boolean;
  insertDelayMs?: number;
}

function makeFakeDb(state: FakeProxyDbState): Database {
  const selectChain = () => {
    let table: unknown = null;
    let whereSql: SQL | undefined;
    const run = async (): Promise<Array<Record<string, unknown>>> => {
      const q = whereSql ? dialect.sqlToQuery(whereSql) : { sql: '', params: [] as unknown[] };
      if (table === schema.agentRuns) {
        if (q.sql.includes('"model_token_hash"') && q.params.length === 2) {
          const [hash, status] = q.params;
          return state.activeRuns
            .filter((r) => r.modelTokenHash === hash && r.status === status)
            .map((r) => ({ runId: r.id, conversationId: r.conversationId, agentId: r.agentId }));
        }
        return state.activeRuns.map((r) => ({ id: r.id, conversationId: r.conversationId }));
      }
      if (table === schema.modelProviders) {
        return state.providers.filter((p) => p.enabled);
      }
      if (table === schema.contentPolicies || table === schema.policyApprovals || table === schema.budgetLimits) {
        return [];
      }
      return [];
    };
    const chain = Object.assign(
      Promise.resolve().then(() => run()),
      {
        from: (t: unknown) => ((table = t), chain),
        innerJoin: () => chain,
        where: (w: SQL | undefined) => ((whereSql = w), chain),
        orderBy: () => chain,
        for: () => chain,
        limit: () => run(),
      },
    );
    return chain;
  };

  const makeExec = () => ({
    select: () => selectChain(),
    selectDistinct: () => selectChain(),
    execute: async () => [],
    insert: (table: unknown) => ({
      values: (vals: Record<string, unknown> | Array<Record<string, unknown>>) => {
        const execInsert = async () => {
          const rows = Array.isArray(vals) ? vals : [vals];
          if (state.insertDelayMs) await Bun.sleep(state.insertDelayMs);
          if (table === schema.providerRequestLogs) state.providerRequestLogs.push(...rows);
          else if (table === schema.notifications) state.notifications.push(...rows);
          else if (table === schema.auditLog) state.audits.push(...rows);
          return rows;
        };
        const p = execInsert();
        return Object.assign(p, {
          onConflictDoNothing: () => ({
            returning: async () => [{ id: 'ins_1' }],
          }),
          returning: () => p,
        });
      },
    }),
    update: (table: unknown) => ({
      set: (vals: Record<string, unknown>) => ({
        where: () => {
          const execUpdate = async () => {
            if (table === schema.agentRuns && 'servedProviderId' in vals && state.failMarkServedProvider) {
              throw new Error('simulated markRunServedProvider failure');
            }
            return [
              {
                id: 'run_1',
                channelId: null,
                agentId: 'agt_1',
                conversationId: 'conv_1',
                initiatedBy: 'usr_1',
                departmentId: null,
                scheduleId: null,
                trigger: 'chat',
                costUsd: null,
                metadata: {},
              },
            ];
          };
          const p = execUpdate();
          return Object.assign(p, {
            returning: () => p,
          });
        },
      }),
    }),
    transaction: async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => fn(db),
  });

  const db = makeExec() as unknown as Database;
  return db;
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  await closeRunnerClient();
  while (cleanups.length) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

describe('model-proxy token & stream hardening', () => {
  test('issues random token != runId, rejects raw runId, accepts valid token, and rejects after revokeToken', async () => {
    const upstream = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => Response.json({ data: [{ id: 'claude-sonnet-4-5' }] }),
    });
    cleanups.push(() => upstream.stop(true));

    const runId = 'run_token_test_1';
    const state: FakeProxyDbState = {
      activeRuns: [{ id: runId, status: 'running', conversationId: 'conv_1', agentId: 'agt_1', modelTokenHash: null }],
      providers: [],
      providerRequestLogs: [],
      notifications: [],
      audits: [],
    };
    const proxy = await startWorkerModelProxy(
      makeFakeDb(state),
      makeTestConfig({ ANTHROPIC_BASE_URL: upstream.url.toString().replace(/\/+$/, '') }),
      makeLogger(),
    );
    cleanups.push(() => proxy.close());

    const token1 = proxy.issueToken(runId);
    const token2 = proxy.issueToken(runId);
    expect(token1).not.toBe(runId);
    expect(token1.startsWith('mpk_')).toBe(true);
    expect(token2).not.toBe(token1);
    expect(state.activeRuns[0]).toBeDefined();
    state.activeRuns[0]!.modelTokenHash = core.hashMcpToken(token2);

    const rawRes = await fetch(`${proxy.localUrl}/v1/models`, {
      headers: { authorization: `Bearer ${runId}` },
    });
    expect(rawRes.status).toBe(401);

    const staleRes = await fetch(`${proxy.localUrl}/v1/models`, {
      headers: { authorization: `Bearer ${token1}` },
    });
    expect(staleRes.status).toBe(401);

    const okRes = await fetch(`${proxy.localUrl}/v1/models`, {
      headers: { authorization: `Bearer ${token2}` },
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ data: [{ id: 'claude-sonnet-4-5' }] });

    proxy.revokeToken(runId);
    const revokedRes = await fetch(`${proxy.localUrl}/v1/models`, {
      headers: { authorization: `Bearer ${token2}` },
    });
    expect(revokedRes.status).toBe(401);
  });

  test('records provider request on client SSE abort, logs markRunServedProvider failure, and enforces non-SSE idle timeout', async () => {
    const enc = new TextEncoder();
    const sseFirstChunk = enc.encode(
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
    );
    let mode: 'sse' | 'stall-json' = 'sse';
    let stallCtrl: ReadableStreamDefaultController<Uint8Array> | undefined;
    const upstream = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => {
        if (mode === 'sse') {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const body = new ReadableStream<Uint8Array>({
            start(ctrl) {
              ctrl.enqueue(sseFirstChunk);
              timer = setTimeout(() => {
                try {
                  ctrl.enqueue(enc.encode('event: message_stop\ndata: {"type":"message_stop"}\n\n'));
                  ctrl.close();
                } catch {}
              }, 5_000);
            },
            cancel() {
              clearTimeout(timer);
            },
          });
          return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        const body = new ReadableStream<Uint8Array>({
          start(ctrl) {
            stallCtrl = ctrl;
            ctrl.enqueue(enc.encode('{"partial":'));
          },
        });
        return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });
    cleanups.push(() => {
      try {
        stallCtrl?.close();
      } catch {}
      return upstream.stop(true);
    });

    const warns: Array<{ obj: unknown; msg: string }> = [];
    const runId = 'run_stream_test_1';
    const state: FakeProxyDbState = {
      activeRuns: [{ id: runId, status: 'running', conversationId: 'conv_1', agentId: 'agt_1', modelTokenHash: null }],
      providers: [
        {
          id: 'mp_1',
          name: 'test-provider',
          protocol: 'anthropic',
          baseUrl: upstream.url.toString().replace(/\/+$/, ''),
          credentialEncrypted: await core.encryptSecrets({ credential: 'sk-provider-1' }, APP_SECRET_KEY),
          models: ['claude-sonnet-4-5'],
          priority: 1,
          enabled: true,
          monthlyBudgetUsd: null,
          alertRatio: '0.8',
          lastError: null,
          lastErrorAt: null,
          lastSuccessAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ],
      providerRequestLogs: [],
      notifications: [],
      audits: [],
      failMarkServedProvider: true,
    };
    const proxy = await startWorkerModelProxy(makeFakeDb(state), makeTestConfig(), makeLogger(warns), {
      bodyIdleMs: 40,
      streamIdleMs: 200,
    });
    cleanups.push(() => proxy.close());

    const token = proxy.issueToken(runId);
    state.activeRuns[0]!.modelTokenHash = core.hashMcpToken(token);

    const sseRes = await fetch(`${proxy.localUrl}/v1/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-4-5', stream: true, messages: [] }),
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    await reader.read();
    await reader.cancel();
    await Bun.sleep(20);

    expect(warns.some((w) => w.msg === 'model proxy served provider record failed')).toBe(true);
    expect(state.providerRequestLogs.length).toBeGreaterThanOrEqual(1);
    expect(state.providerRequestLogs[0]).toMatchObject({
      providerId: 'mp_1',
      runId,
      statusCode: 499,
      errorKind: null,
    });

    mode = 'stall-json';
    state.failMarkServedProvider = false;
    state.providerRequestLogs.length = 0;
    const jsonRes = await fetch(`${proxy.localUrl}/v1/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-4-5', stream: false, messages: [] }),
    });
    expect(jsonRes.status).toBe(200);
    await jsonRes.text().catch(() => undefined);
    await Bun.sleep(20);

    expect(state.providerRequestLogs).toHaveLength(1);
    expect(state.providerRequestLogs[0]).toMatchObject({
      providerId: 'mp_1',
      runId,
      statusCode: 200,
      errorKind: 'timeout',
    });
  });

  test('cancels upstream body and records 499 when client aborts during SSE prefix read', async () => {
    const enc = new TextEncoder();
    const sentPrefix = Promise.withResolvers<void>();
    let upstreamCancelled = false;
    let streamTimer: ReturnType<typeof setTimeout> | undefined;
    const upstream = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => {
        const body = new ReadableStream<Uint8Array>({
          start(ctrl) {
            ctrl.enqueue(enc.encode('event: ping\ndata: {}\n\n'));
            sentPrefix.resolve();
            streamTimer = setTimeout(() => {
              try {
                ctrl.close();
              } catch {}
            }, 5_000);
          },
          cancel() {
            upstreamCancelled = true;
            clearTimeout(streamTimer);
          },
        });
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      },
    });
    cleanups.push(() => {
      clearTimeout(streamTimer);
      return upstream.stop(true);
    });

    const runId = 'run_prefix_abort_1';
    const state: FakeProxyDbState = {
      activeRuns: [{ id: runId, status: 'running', conversationId: 'conv_1', agentId: 'agt_1', modelTokenHash: null }],
      providers: [
        {
          id: 'mp_1',
          name: 'test-provider',
          protocol: 'anthropic',
          baseUrl: upstream.url.toString().replace(/\/+$/, ''),
          credentialEncrypted: await core.encryptSecrets({ credential: 'sk-provider-1' }, APP_SECRET_KEY),
          models: ['claude-sonnet-4-5'],
          priority: 1,
          enabled: true,
          monthlyBudgetUsd: null,
          alertRatio: '0.8',
          lastError: null,
          lastErrorAt: null,
          lastSuccessAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ],
      providerRequestLogs: [],
      notifications: [],
      audits: [],
    };
    const proxy = await startWorkerModelProxy(makeFakeDb(state), makeTestConfig(), makeLogger());
    cleanups.push(() => proxy.close());

    const token = proxy.issueToken(runId);
    state.activeRuns[0]!.modelTokenHash = core.hashMcpToken(token);

    const ac = new AbortController();
    const reqP = fetch(`${proxy.localUrl}/v1/messages`, {
      method: 'POST',
      signal: ac.signal,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-4-5', stream: true, messages: [] }),
    });
    await sentPrefix.promise;
    await Bun.sleep(10);
    ac.abort();
    await reqP.catch(() => undefined);
    await Bun.sleep(20);

    expect(upstreamCancelled).toBe(true);
    expect(state.providerRequestLogs).toHaveLength(1);
    expect(state.providerRequestLogs[0]).toMatchObject({
      providerId: 'mp_1',
      runId,
      statusCode: 499,
      errorKind: null,
    });
  });

  test('skips JSON.parse masking of base64 media payloads when no outbound content policies exist', async () => {
    const upstream = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => Response.json({ id: 'msg_1', type: 'message', content: [] }),
    });
    cleanups.push(() => upstream.stop(true));

    const makeRun = (id: string) => ({
      id,
      conversationId: `conv_${id}`,
      agentId: 'agt_1',
      status: 'running',
      modelTokenHash: '',
    });
    const state: FakeProxyDbState = {
      activeRuns: [makeRun('run_inbound'), makeRun('run_outbound')],
      providers: [
        {
          id: 'mp_1',
          name: 'p1',
          protocol: 'anthropic',
          baseUrl: upstream.url.toString().replace(/\/+$/, ''),
          credentialEncrypted: await core.encryptSecrets({ credential: 'sk-test' }, APP_SECRET_KEY),
          models: ['claude-sonnet-4-5'],
          priority: 1,
          enabled: true,
          monthlyBudgetUsd: null,
          alertRatio: '0.8',
          lastError: null,
          lastErrorAt: null,
          lastSuccessAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ],
      providerRequestLogs: [],
      notifications: [],
      audits: [],
    };
    const proxy = await startWorkerModelProxy(makeFakeDb(state), makeTestConfig(), makeLogger());
    cleanups.push(() => proxy.close());

    const tokIn = proxy.issueToken('run_inbound');
    const tokOut = proxy.issueToken('run_outbound');
    state.activeRuns[0]!.modelTokenHash = core.hashMcpToken(tokIn);
    state.activeRuns[1]!.modelTokenHash = core.hashMcpToken(tokOut);

    const payload = JSON.stringify({
      model: 'claude-sonnet-4-5',
      messages: [
        {
          role: 'user',
          content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(70_000) } }],
        },
      ],
    });

    const policySpy = spyOn(repo.security, 'listEnabledContentPolicies');
    const parseSpy = spyOn(JSON, 'parse');
    cleanups.push(() => {
      policySpy.mockRestore();
      parseSpy.mockRestore();
    });

    policySpy.mockResolvedValueOnce([
      {
        id: 'cp_in',
        name: 'in',
        description: '',
        version: 1,
        direction: 'inbound',
        matchType: 'keyword',
        pattern: 'forbidden',
        caseSensitive: false,
        action: 'block',
        agentId: null,
        priority: 100,
        enabled: true,
        createdBy: 'usr_1',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      },
    ]);

    const resIn = await fetch(`${proxy.localUrl}/v1/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokIn}`, 'content-type': 'application/json' },
      body: payload,
    });
    expect(resIn.status).toBe(200);
    expect(parseSpy.mock.calls.some(([arg]) => typeof arg === 'string' && arg.includes('"base64"'))).toBe(false);

    parseSpy.mockClear();
    policySpy.mockResolvedValueOnce([
      {
        id: 'cp_out',
        name: 'out',
        description: '',
        version: 1,
        direction: 'outbound',
        matchType: 'keyword',
        pattern: 'forbidden',
        caseSensitive: false,
        action: 'block',
        agentId: null,
        priority: 100,
        enabled: true,
        createdBy: 'usr_1',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      },
    ]);

    const resOut = await fetch(`${proxy.localUrl}/v1/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokOut}`, 'content-type': 'application/json' },
      body: payload,
    });
    expect(resOut.status).toBe(200);
    expect(parseSpy.mock.calls.some(([arg]) => typeof arg === 'string' && arg.includes('"base64"'))).toBe(true);
  });
});

describe('runner-runtimes createStreamBlockIds', () => {
  test('closes parent and subagent blocks independently on assistant_block_stop with parentToolUseId', () => {
    const assignId = createStreamBlockIds();

    const parentStart = assignId({
      type: 'assistant_block_start',
      blockIndex: 0,
      kind: 'text',
    }) as Extract<S.ChatEvent, { type: 'assistant_block_start' }>;
    const subStart = assignId({
      type: 'assistant_block_start',
      blockIndex: 0,
      kind: 'text',
      parentToolUseId: 'tu_sub_1',
    }) as Extract<S.ChatEvent, { type: 'assistant_block_start' }>;

    expect(parentStart.streamBlockId).toBeDefined();
    expect(subStart.streamBlockId).toBeDefined();
    expect(subStart.streamBlockId).not.toBe(parentStart.streamBlockId);

    const subStop = assignId({
      type: 'assistant_block_stop',
      blockIndex: 0,
      parentToolUseId: 'tu_sub_1',
    } as S.ChatEvent) as S.ChatEvent & { streamBlockId?: string };
    expect(subStop.streamBlockId).toBe(subStart.streamBlockId);

    const parentDeltaAfterSubStop = assignId({
      type: 'text_delta',
      blockIndex: 0,
      text: 'still parent',
    }) as Extract<S.ChatEvent, { type: 'text_delta' }>;
    expect(parentDeltaAfterSubStop.streamBlockId).toBe(parentStart.streamBlockId);

    const parentStop = assignId({
      type: 'assistant_block_stop',
      blockIndex: 0,
    } as S.ChatEvent) as S.ChatEvent & { streamBlockId?: string };
    expect(parentStop.streamBlockId).toBe(parentStart.streamBlockId);

    const parentFinal = assignId({
      type: 'assistant_text',
      blockIndex: 0,
      text: 'still parent',
    }) as Extract<S.ChatEvent, { type: 'assistant_text' }>;
    expect(parentFinal.streamBlockId).toBe(parentStart.streamBlockId);

    const subFinal = assignId({
      type: 'assistant_text',
      blockIndex: 0,
      text: 'sub done',
      parentToolUseId: 'tu_sub_1',
    }) as Extract<S.ChatEvent, { type: 'assistant_text' }>;
    expect(subFinal.streamBlockId).toBe(subStart.streamBlockId);
  });

  test('reuses streamBlockId across start -> delta -> stop -> assistant_text with non-zero blockIndex', () => {
    const assignId = createStreamBlockIds();
    const start = assignId({ type: 'assistant_block_start', blockIndex: 1, kind: 'text' }) as Extract<
      S.ChatEvent,
      { type: 'assistant_block_start' }
    >;
    const delta = assignId({ type: 'text_delta', blockIndex: 1, text: 'hello' }) as Extract<
      S.ChatEvent,
      { type: 'text_delta' }
    >;
    const stop = assignId({ type: 'assistant_block_stop', blockIndex: 1 }) as S.ChatEvent & {
      streamBlockId?: string;
    };
    const final = assignId({ type: 'assistant_text', blockIndex: 1, text: 'hello' }) as Extract<
      S.ChatEvent,
      { type: 'assistant_text' }
    >;

    expect(start.streamBlockId).toBeDefined();
    expect(delta.streamBlockId).toBe(start.streamBlockId);
    expect(stop.streamBlockId).toBe(start.streamBlockId);
    expect(final.streamBlockId).toBe(start.streamBlockId);
  });
});

describe('runner-client wake/cancel cleanup & start race', () => {
  test('openRunWake and openRunCancel still unsubscribe when closed before subscribe resolves', async () => {
    const subDeferred = new Map<string, PromiseWithResolvers<number>>();
    const unsubCalls: Array<{ ch: string; listener: unknown }> = [];
    const fakeRedis = {
      onclose: null as ((err: Error) => void) | null,
      onconnect: null as (() => void) | null,
      subscribe(ch: string) {
        const d = Promise.withResolvers<number>();
        subDeferred.set(ch, d);
        return d.promise;
      },
      async unsubscribe(ch: string, listener: unknown) {
        unsubCalls.push({ ch, listener });
      },
      async exists() {
        return 0;
      },
      async publish() {
        return 0;
      },
      async send() {
        return 0;
      },
      close() {
        return undefined;
      },
    };
    configureRunnerClient('redis://127.0.0.1:6379', makeLogger(), () => fakeRedis as unknown as RedisClient);

    const wakeCh = S.runWakeKey('run_wake_race');
    const wakeSub = openRunWake('run_wake_race', () => undefined, makeLogger());
    wakeSub.close();
    expect(unsubCalls).toHaveLength(0);
    subDeferred.get(wakeCh)!.resolve(1);
    await wakeSub.ready;
    await Bun.sleep(0);
    expect(unsubCalls.some((c) => c.ch === wakeCh)).toBe(true);

    const cancelCh = S.runCancelKey('run_cancel_race');
    const cancelSub = openRunCancel('run_cancel_race', makeLogger());
    cancelSub.close();
    expect(unsubCalls.some((c) => c.ch === cancelCh)).toBe(false);
    subDeferred.get(cancelCh)!.resolve(1);
    await cancelSub.ready;
    await Bun.sleep(0);
    expect(unsubCalls.some((c) => c.ch === cancelCh)).toBe(true);
  });

  test('runInSandbox does not leak unhandledRejection when cancelled while start is pending and release rejects exec.started', async () => {
    const rejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => rejections.push(reason);
    process.on('unhandledRejection', onUnhandled);
    cleanups.push(() => {
      process.off('unhandledRejection', onUnhandled);
    });

    const ac = new AbortController();
    const fakeRedis = {
      onclose: null,
      onconnect: null,
      async subscribe() {
        return 1;
      },
      async unsubscribe() {},
      async exists() {
        return 0;
      },
      async publish() {
        return 0;
      },
      async send() {
        return 0;
      },
      close() {},
    };
    configureRunnerClient('redis://127.0.0.1:6379', makeLogger(), () => fakeRedis as unknown as RedisClient);
    const cancel = openRunCancel('run_start_cancel', makeLogger(), ac.signal);
    await cancel.ready;

    const started = Promise.withResolvers<never>();
    const out = await runInSandbox({
      db: makeFakeDb({
        activeRuns: [],
        providers: [],
        providerRequestLogs: [],
        notifications: [],
        audits: [],
      }),
      run: { id: 'run_start_cancel', initiatedBy: null, channelId: null },
      timeoutMs: 10_000,
      task: {
        prompt: 'hi',
        model: 'claude-sonnet-4-5',
        maxTurns: 1,
        maxBudgetUsd: 1,
        permissionMode: 'default',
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
        userMessageUuid: '00000000-0000-0000-0000-000000000001',
        memoryPolicy: S.DEFAULT_MEMORY_POLICY,
      },
      lease: {
        sandboxId: 'sbx_1',
        sessionToken: 'stok_1',
        runtimeEnvironment: {
          environmentId: 'rte_1',
          environmentName: 'default',
          versionId: 'rtev_1',
          imageId: 'agentport/sandbox:dev',
        },
        start: async () => {
          queueMicrotask(() => ac.abort());
          return started.promise;
        },
        release: async () => {
          started.reject(new Error('lease released before the run settled'));
        },
      },
      env: {},
      cancel,
      logger: makeLogger(),
    });

    cancel.close();
    await Bun.sleep(20);
    expect(out.status).toBe('cancelled');
    expect(rejections).toHaveLength(0);
  });
});

describe('sweepStaleWorkspaces cleanup', () => {
  test('removes stale run dirs and leftover .mcp.json for inactive conversations while keeping active ones', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentport-ws-sweep-'));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));

    const staleRunDir = join(root, 'helper', 'run_stale_1');
    const liveRunDir = join(root, 'helper', 'run_live_1');
    const staleMcp = join(root, 'helper', 'session-sandboxes', 'conv_stale', 'workspace', '.mcp.json');
    const staleSettings = join(
      root,
      'helper',
      'session-sandboxes',
      'conv_stale',
      'workspace',
      '.claude',
      'settings.json',
    );
    const liveMcp = join(root, 'helper', 'session-sandboxes', 'conv_live', 'workspace', '.mcp.json');

    mkdirSync(staleRunDir, { recursive: true });
    mkdirSync(liveRunDir, { recursive: true });
    mkdirSync(join(root, 'helper', 'session-sandboxes', 'conv_stale', 'workspace', '.claude'), { recursive: true });
    mkdirSync(join(root, 'helper', 'session-sandboxes', 'conv_live', 'workspace'), { recursive: true });
    writeFileSync(staleMcp, '{"mcpServers":{"secret":{"env":{"TOKEN":"abc"}}}}');
    writeFileSync(staleSettings, '{}');
    writeFileSync(liveMcp, '{"mcpServers":{}}');

    const db = makeFakeDb({
      activeRuns: [
        { id: 'run_live_1', status: 'running', conversationId: 'conv_live', agentId: 'agt_1', modelTokenHash: null },
      ],
      providers: [],
      providerRequestLogs: [],
      notifications: [],
      audits: [],
    });

    await sweepStaleWorkspaces(db, root, makeLogger());

    expect(existsSync(staleRunDir)).toBe(false);
    expect(existsSync(liveRunDir)).toBe(true);
    expect(existsSync(staleMcp)).toBe(false);
    expect(existsSync(staleSettings)).toBe(true);
    expect(existsSync(liveMcp)).toBe(true);
  });
});

describe('SessionSandboxes write failure recovery & finalizeRun awaiting', () => {
  test('start and cancel settle without wedging when supervisor stdin write throws', async () => {
    let throwWrite = false;
    const stdoutCtrl = { current: null as ReadableStreamDefaultController<Uint8Array> | null };
    const exited = Promise.withResolvers<number>();
    const child: SandboxChild = {
      stdin: {
        write: () => {
          if (throwWrite) throw new Error('broken pipe');
          return 1;
        },
        end: () => undefined,
      },
      stdout: new ReadableStream<Uint8Array>({
        start(ctrl) {
          stdoutCtrl.current = ctrl;
          ctrl.enqueue(new TextEncoder().encode(`${JSON.stringify({ type: 'ready' })}\n`));
        },
      }),
      stderr: new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.close();
        },
      }),
      exited: exited.promise,
      exitCode: null,
      signalCode: null,
      kill: () => {
        stdoutCtrl.current?.close();
        exited.resolve(0);
      },
    };
    const sandbox: Sandbox = { id: 'sbx_write_err', child };
    const provider: SandboxProvider = {
      create: async () => sandbox,
      destroy: async () => child.kill('SIGKILL'),
      destroyById: async () => undefined,
    };
    const sessions = new SessionSandboxes({
      provider,
      idleTimeoutMs: 60_000,
      maxActive: 1,
      logger: makeLogger(),
      resolveRuntimeEnvironment: async () => ({
        environmentId: 'rte_1',
        environmentName: 'default',
        versionId: 'rtev_1',
        imageId: 'agentport/sandbox:dev',
      }),
    });
    cleanups.push(() => sessions.close());

    const wsRoot = mkdtempSync(join(tmpdir(), 'agentport-sbx-write-'));
    cleanups.push(() => rmSync(wsRoot, { recursive: true, force: true }));
    const spec = {
      agentId: 'agt_1',
      conversationId: 'conv_write_1',
      runtimeEnvironmentId: null,
      workspaceDir: wsRoot,
      outputsDir: wsRoot,
      inputsDir: wsRoot,
      sessionsDir: wsRoot,
    };
    const task: S.SandboxTaskInput = {
      prompt: 'hi',
      model: 'claude-sonnet-4-5',
      maxTurns: 1,
      maxBudgetUsd: 1,
      permissionMode: 'default',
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
      userMessageUuid: '00000000-0000-0000-0000-000000000002',
      memoryPolicy: S.DEFAULT_MEMORY_POLICY,
    };

    const lease1 = await sessions.acquire(spec, new AbortController().signal, 'run_w_1');
    let startErr: unknown;
    throwWrite = true;
    try {
      await lease1.start({ runId: 'run_w_1', task, env: {}, onEvent: () => undefined, onStderr: () => undefined });
    } catch (err) {
      startErr = err;
    }
    expect(startErr).toBeInstanceOf(Error);
    expect((startErr as Error).message).toContain('stdin write failed');
    throwWrite = false;

    const startPromise = lease1.start({
      runId: 'run_w_2',
      task,
      env: {},
      onEvent: () => undefined,
      onStderr: () => undefined,
    });
    stdoutCtrl.current?.enqueue(new TextEncoder().encode(`${JSON.stringify({ type: 'started', runId: 'run_w_2' })}\n`));
    const exec = await startPromise;
    throwWrite = true;
    const settlement = await exec.cancel();
    expect(settlement.state).toBe('unconfirmed');
    await lease1.release({ reuse: false });
  });

  test('finalizeRun awaits audit and terminal notification and includes event.error', async () => {
    const fakeRedis = {
      onclose: null,
      onconnect: null,
      async publish() {
        return 0;
      },
      async send() {
        return '1-0';
      },
      async expire() {
        return 1;
      },
      close() {},
    };
    configureRunnerClient('redis://127.0.0.1:6379', makeLogger(), () => fakeRedis as unknown as RedisClient);

    const state: FakeProxyDbState = {
      activeRuns: [],
      providers: [],
      providerRequestLogs: [],
      notifications: [],
      audits: [],
      insertDelayMs: 15,
    };
    const db = makeFakeDb(state);
    const won = await finalizeRun({
      db,
      logger: makeLogger(),
      runId: 'run_fin_1',
      event: { type: 'run_finished', status: 'failed', error: 'sandbox boom' },
      audit: { action: 'agent.run.finished', status: 'error', dedupeKey: 'aud_fin_1' },
    });

    expect(won).toBe(true);
    expect(state.audits).toHaveLength(1);
    expect(state.notifications).toHaveLength(1);
    expect(state.notifications[0]?.body).toBe('运行失败：sandbox boom');
  });
});

describe('P0 memory hardening (Bun.Image decode, one-shot semaphore, workspace fast-path)', () => {
  test('assertUsableImage validates real images via Bun.Image and rejects corrupted, truncated, or oversized bytes', async () => {
    // Minimal valid 1x1 GIF89a with 2-entry global color table
    const gif = new Uint8Array([
      0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00, 0xff, 0x00, 0x00, 0x00, 0x00, 0x00,
      0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x02, 0x02, 0x44, 0x01, 0x00, 0x3b,
    ]);
    const png = await new Bun.Image(gif).resize(8, 8).png().bytes();
    const jpeg = await new Bun.Image(gif).resize(8, 8).jpeg().bytes();
    const webp = await new Bun.Image(gif).resize(8, 8).webp().bytes();

    await assertUsableImage({ mimeType: 'image/png', data: png });
    await assertUsableImage({ mimeType: 'image/jpeg', data: jpeg });
    await assertUsableImage({ mimeType: 'image/webp', data: webp });
    await assertUsableImage({ mimeType: 'image/gif', data: gif });

    const captureErr = async (input: { mimeType: string; data: Uint8Array }) => {
      try {
        await assertUsableImage(input);
      } catch (err) {
        return err;
      }
      throw new Error('expected assertUsableImage to throw');
    };
    const expectDecodeFail = async (input: { mimeType: string; data: Uint8Array }) => {
      const caught = await captureErr(input);
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toContain('图片无法解码');
    };
    const expectPixelCapFail = async (input: { mimeType: string; data: Uint8Array }) => {
      const caught = await captureErr(input);
      expect(caught).toBeInstanceOf(core.AppError);
      expect((caught as core.AppError).code).toBe('INVALID_INPUT');
    };

    await expectDecodeFail({ mimeType: 'image/png', data: png.subarray(0, png.length - 12) });
    await expectDecodeFail({ mimeType: 'image/jpeg', data: jpeg.subarray(0, jpeg.length - 10) });
    await expectDecodeFail({ mimeType: 'image/jpeg', data: new Uint8Array([0xff, 0xd8, 0xff, 0x00, 0x01]) });

    // 6000x6000 = 36M > KNOWLEDGE_IMAGE_MAX_PIXELS (25M)
    const oversizedGif = gif.slice();
    oversizedGif[6] = oversizedGif[24] = 0x70;
    oversizedGif[7] = oversizedGif[25] = 0x17;
    oversizedGif[8] = oversizedGif[26] = 0x70;
    oversizedGif[9] = oversizedGif[27] = 0x17;
    await expectPixelCapFail({ mimeType: 'image/gif', data: oversizedGif });

    // 1000x1000 first frame x 26 frames = 26M > KNOWLEDGE_IMAGE_MAX_PIXELS (25M)
    const frame = gif.slice(19, 34);
    const frame1k = frame.slice();
    frame1k[5] = frame1k[7] = 0xe8;
    frame1k[6] = frame1k[8] = 0x03;
    const multiFrameGif = new Uint8Array(19 + frame.length * 26 + 1);
    multiFrameGif.set(gif.subarray(0, 19), 0);
    multiFrameGif[6] = multiFrameGif[8] = 0xe8;
    multiFrameGif[7] = multiFrameGif[9] = 0x03;
    for (let i = 0; i < 26; i += 1) multiFrameGif.set(i === 0 ? frame1k : frame, 19 + i * frame.length);
    multiFrameGif[multiFrameGif.length - 1] = 0x3b;
    await expectPixelCapFail({ mimeType: 'image/gif', data: multiFrameGif });

    // 500x500 LSD + 101 1x1 frames = 25,250,000 > KNOWLEDGE_IMAGE_MAX_PIXELS (25M)
    const lsdMultiFrameGif = new Uint8Array(19 + frame.length * 101 + 1);
    lsdMultiFrameGif.set(gif.subarray(0, 19), 0);
    lsdMultiFrameGif[6] = lsdMultiFrameGif[8] = 0xf4;
    lsdMultiFrameGif[7] = lsdMultiFrameGif[9] = 0x01;
    for (let i = 0; i < 101; i += 1) lsdMultiFrameGif.set(frame, 19 + i * frame.length);
    lsdMultiFrameGif[lsdMultiFrameGif.length - 1] = 0x3b;
    await expectPixelCapFail({ mimeType: 'image/gif', data: lsdMultiFrameGif });

    // 10000x10000 LSD + 1x1 first frame = 100M > KNOWLEDGE_IMAGE_MAX_PIXELS (25M)
    const lsdOversizedGif = gif.slice();
    lsdOversizedGif[6] = lsdOversizedGif[8] = 0x10;
    lsdOversizedGif[7] = lsdOversizedGif[9] = 0x27;
    await expectPixelCapFail({ mimeType: 'image/gif', data: lsdOversizedGif });
  });

  test('runOneShotSdkQuery enforces concurrency semaphore and releases slot on abort while queued', async () => {
    configureOneShotConcurrency(1);
    const gate = Promise.withResolvers<void>();
    let running = 0;
    let maxRunning = 0;
    const mkSuccess = () =>
      ({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'ok',
        session_id: 's_1',
        duration_ms: 1,
        duration_api_ms: 1,
        num_turns: 1,
        total_cost_usd: 0,
        usage: { input_tokens: 1, output_tokens: 1 },
        modelUsage: {},
        permission_denials: [],
        uuid: '00000000-0000-0000-0000-000000000003',
      }) as never;

    const cwd1 = mkdtempSync(join(tmpdir(), 'agentport-os1-'));
    const cwd2 = mkdtempSync(join(tmpdir(), 'agentport-os2-'));
    const cwd3 = mkdtempSync(join(tmpdir(), 'agentport-os3-'));

    const p1 = runOneShotSdkQuery({
      signal: new AbortController().signal,
      cwd: cwd1,
      create: () =>
        (async function* () {
          running += 1;
          maxRunning = Math.max(maxRunning, running);
          try {
            await gate.promise;
            yield mkSuccess();
          } finally {
            running -= 1;
          }
        })(),
    });
    const ac2 = new AbortController();
    const p2 = runOneShotSdkQuery({
      signal: ac2.signal,
      cwd: cwd2,
      create: () =>
        (async function* () {
          running += 1;
          maxRunning = Math.max(maxRunning, running);
          try {
            yield mkSuccess();
          } finally {
            running -= 1;
          }
        })(),
    });
    const p3 = runOneShotSdkQuery({
      signal: new AbortController().signal,
      cwd: cwd3,
      create: () =>
        (async function* () {
          running += 1;
          maxRunning = Math.max(maxRunning, running);
          try {
            yield mkSuccess();
          } finally {
            running -= 1;
          }
        })(),
    });

    await Bun.sleep(10);
    expect(running).toBe(1);
    ac2.abort();
    expect(await p2).toEqual({ status: 'aborted' });
    expect(existsSync(cwd2)).toBe(false);

    gate.resolve();
    expect(await p1).toEqual({ status: 'success' });
    expect(await p3).toEqual({ status: 'success' });
    expect(maxRunning).toBe(1);
  });

  test('syncWorkspaceToSession uses fast-path when treeHash and dir metadata match and heals on mutation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentport-sync-fast-'));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const wsFiles: core.WorkspaceFiles = {
      mcpJson: '{\n  "mcpServers": {}\n}\n',
      claudeMd: '# Hello\n',
      agentMd: '# Agent\n',
      skills: [],
      subAgents: [],
      workflows: [],
      rules: [{ slug: 'r1', content: '# Rule 1\n' }],
      outputStyles: [],
      selectedOutputStyle: null,
      hookFiles: [],
      plugins: [],
      settingsJson: '{"env":{}}\n',
    };

    const h1 = await syncWorkspaceToSession(root, wsFiles, { omitMcpJson: true });
    const h2 = await syncWorkspaceToSession(root, wsFiles, { omitMcpJson: true });
    expect(h2).toBe(h1);
    expect(existsSync(join(root, '.claude', 'rules', 'r1.md'))).toBe(true);

    // Mutate top-level workspace dir to force fallback verification and restore missing file
    rmSync(join(root, 'CLAUDE.md'));
    const h3 = await syncWorkspaceToSession(root, wsFiles, { omitMcpJson: true });
    expect(h3).toBe(h1);
    expect(existsSync(join(root, 'CLAUDE.md'))).toBe(true);
  });

  test('prepareRunWorkspace caches expanded staticWorkspace across immutable def hits and syncWorkspaceToSession avoids re-hashing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentport-ws-cache-'));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));

    const agentRow = {
      id: 'agt_ws_cache',
      slug: 'ws-cache-agent',
      name: 'WS Cache Agent',
      description: '',
      systemPromptMd: 'You are helpful.',
      model: 'claude-sonnet-4-5',
      effort: null,
      maxTurns: 10,
      maxBudgetUsd: '1.00',
      timeoutMs: 60_000,
      permissionMode: 'default',
      uiFormat: 'markdown',
      allowedTools: [],
      disallowedTools: [],
      hooksEnabled: false,
      hooksConfig: null,
      memoryPolicy: {
        injectRules: true,
        injectPersonalMemory: false,
        injectAgentMemory: false,
        writeMode: 'disabled',
      },
      parentId: null,
      isDefault: false,
      enabled: true,
      ownerBusinessId: 'biz_1',
      runtimeEnvironmentId: 'rte_1',
      publishedVersion: 1,
      archivedAt: null,
      deletedAt: null,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    } as unknown as typeof schema.agents.$inferSelect;

    const def = {
      schemaVersion: 1,
      agent: {
        id: agentRow.id,
        slug: agentRow.slug,
        name: agentRow.name,
        description: '',
        systemPrompt: agentRow.systemPromptMd,
        model: agentRow.model,
        effort: null,
        maxTurns: 10,
        maxBudgetUsd: '1.00',
        timeoutMs: 60_000,
        permissionMode: 'default',
        uiFormat: 'markdown',
        allowedTools: [],
        disallowedTools: [],
        hooksEnabled: false,
        hooksConfig: null,
        pluginBindings: [],
      },
      rules: [{ slug: 'r1', name: 'Rule 1', content: '# Cached Rule\n', enabled: true }],
      outputStyles: [],
      workflows: [],
      hooks: { files: [] },
      resources: { servers: [], skills: [], plugins: [] },
      memoryPolicy: agentRow.memoryPolicy,
    } as unknown as S.AgentDefinition;

    const renderSpy = spyOn(core, 'renderWorkspace');
    const shaSpy = spyOn(core, 'sha256Hex');
    cleanups.push(() => {
      renderSpy.mockRestore();
      shaSpy.mockRestore();
    });

    const input = {
      db: makeFakeDb({ activeRuns: [], providers: [], providerRequestLogs: [], notifications: [], audits: [] }),
      apiUrl: 'http://127.0.0.1:3000',
      secretKey: APP_SECRET_KEY,
      logger: makeLogger(),
      runId: 'run_ws_1',
      agent: agentRow,
      def,
      children: [],
      uiFormat: 'markdown' as const,
      memoryPolicy: agentRow.memoryPolicy,
    };

    const ws1 = await prepareRunWorkspace(input);
    const ws2 = await prepareRunWorkspace({ ...input, runId: 'run_ws_2' });
    expect(renderSpy).toHaveBeenCalledTimes(1);
    expect(ws1.staticWorkspace).toBeDefined();
    expect(ws2.staticWorkspace).toBe(ws1.staticWorkspace);
    if (!ws1.staticWorkspace || !ws2.staticWorkspace) throw new Error('expected staticWorkspace');

    shaSpy.mockClear();
    const h = await syncWorkspaceToSession(root, ws2.files, {
      omitMcpJson: true,
      staticWorkspace: ws2.staticWorkspace,
    });
    expect(h).toBe(ws1.staticWorkspace.treeHash);
    expect(shaSpy).toHaveBeenCalledTimes(0);
    expect(existsSync(join(root, '.claude', 'rules', 'r1.md'))).toBe(true);
  });
});

describe('Wave 2 single-track contracts (agent versions & OpenUI action)', () => {
  test('resolveAgentVersionSnapshot fails closed on missing published version and preserves unpublished draft runs', async () => {
    const emptyDb = makeFakeDb({
      activeRuns: [],
      providers: [],
      providerRequestLogs: [],
      notifications: [],
      audits: [],
    });

    expect(
      await resolveAgentVersionSnapshot(emptyDb, { agentId: 'agt_1', agentVersion: null, definitionSnapshot: null }),
    ).toBeNull();

    await expect(
      resolveAgentVersionSnapshot(emptyDb, { agentId: 'agt_1', agentVersion: 3, definitionSnapshot: null }),
    ).rejects.toThrow('agent agt_1 version 3 not found');
  });

  test('loadChildren fails closed when published sub-agent version is missing', async () => {
    const childRow = {
      id: 'agt_child_1',
      parentId: 'agt_parent',
      enabled: true,
      publishedVersion: 2,
    };
    const db = {
      select: () => {
        let table: unknown;
        const run = async () => (table === schema.agents ? [childRow] : []);
        const chain = Object.assign(
          Promise.resolve().then(() => run()),
          {
            from: (t: unknown) => ((table = t), chain),
            where: () => chain,
            orderBy: () => chain,
            limit: () => run(),
          },
        );
        return chain;
      },
    } as unknown as Database;

    await expect(loadChildren(db, 'agt_parent', null)).rejects.toThrow('agent agt_child_1 version 2 not found');
  });

  test('promptWithOpenUiAction parses openUiActionPartSchema directly preserving params and context', () => {
    const prompt = promptWithOpenUiAction(
      [
        { type: 'text', text: '提交筛选条件' },
        {
          type: 'openui_action',
          params: { region: 'cn' },
          context: { tab: 'sales' },
          formState: { range: '7d' },
          formName: 'filter',
        },
      ],
      'fallback',
    );
    expect(prompt).toBe(
      '提交筛选条件\n\n[openui_action] {"params":{"region":"cn"},"context":{"tab":"sales"},"formState":{"range":"7d"},"formName":"filter"}',
    );
    expect(promptWithOpenUiAction([{ type: 'text', text: '纯文本' }, { type: 'openui_action' }], 'fallback')).toBe(
      '纯文本',
    );
  });
});
