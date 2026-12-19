import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Logger } from '@agentport/core/logger';
import type { Database } from '@agentport/db';
import * as S from '@agentport/shared';
import type { RedisClient } from 'bun';
import * as Bun from 'bun';

import { loadConfig } from '../src/config.js';
import { buildMessageRows } from '../src/messages.js';
import {
  closeRunnerClient,
  configureRunnerClient,
  openRunCancel,
  PersistedEventBuffer,
  releaseOutcomeEvents,
  runInSandbox,
  takeOutcomeEvents,
} from '../src/runner-client.js';
import {
  createDockerStreamDemuxer,
  parseDockerMemoryBytes,
  resolveDockerSocketPath,
} from '../src/sandbox/docker-socket.js';
import {
  DockerSandboxProvider,
  readChunks,
  type Sandbox,
  type SandboxChild,
  type SandboxCreateOptions,
  type SandboxProvider,
} from '../src/sandbox/docker.js';
import { SessionSandboxes } from '../src/sandbox/sessions.js';

const APP_SECRET_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64url');
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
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

function makeReadySandbox(id: string): { sandbox: Sandbox; killed: () => boolean } {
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
        c.enqueue(new TextEncoder().encode(`${JSON.stringify({ type: 'ready' })}\n`));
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

function makeDockerFrame(streamType: 1 | 2, text: string): Uint8Array {
  const payload = new TextEncoder().encode(text);
  const frame = new Uint8Array(8 + payload.byteLength);
  frame[0] = streamType;
  new DataView(frame.buffer).setUint32(4, payload.byteLength, false);
  frame.set(payload, 8);
  return frame;
}

describe('P1 worker config & two-tier SessionSandboxes LRU warm-shell management', () => {
  test('loadConfig applies tightened two-tier sandbox idle defaults and allows zero warm shells', () => {
    const baseEnv = {
      DATABASE_URL: 'postgres://agentport:agentport@127.0.0.1:5432/agentport',
      REDIS_URL: 'redis://127.0.0.1:6379',
      APP_SECRET_KEY,
    };
    const cfg = loadConfig(baseEnv);
    expect(cfg.SANDBOX_IDLE_TIMEOUT_MS).toBe(90_000);
    expect(cfg.SANDBOX_WARM_RUNNER_TTL_MS).toBe(15_000);
    expect(cfg.SANDBOX_MAX_WARM_SHELLS).toBe(2);

    const zeroCfg = loadConfig({ ...baseEnv, SANDBOX_MAX_WARM_SHELLS: '0', SANDBOX_WARM_RUNNER_TTL_MS: '0' });
    expect(zeroCfg.SANDBOX_MAX_WARM_SHELLS).toBe(0);
    expect(zeroCfg.SANDBOX_WARM_RUNNER_TTL_MS).toBe(0);
  });

  test('passes AGENTPORT_WARM_RUNNER_TTL_MS and trims idle warm shells by LRU immediately on release', async () => {
    const created: Array<{ id: string; opts: SandboxCreateOptions }> = [];
    const destroyed: string[] = [];
    let seq = 0;
    const provider: SandboxProvider = {
      create: async (opts) => {
        const id = `sbx_${++seq}`;
        created.push({ id, opts });
        return makeReadySandbox(id).sandbox;
      },
      destroy: async (s) => {
        destroyed.push(s.id);
        s.child.kill('SIGKILL');
      },
      destroyById: async (id) => {
        destroyed.push(id);
      },
    };
    const sessions = new SessionSandboxes({
      provider,
      idleTimeoutMs: 60_000,
      warmRunnerTtlMs: 12_345,
      maxWarmShells: 2,
      maxActive: 6,
      logger: makeLogger(),
      resolveRuntimeEnvironment: async () => ({
        environmentId: 'rte_1',
        environmentName: 'default',
        versionId: 'rtev_1',
        imageId: 'agentport/sandbox:dev',
      }),
    });
    cleanups.push(() => sessions.close());

    const root = mkdtempSync(join(tmpdir(), 'agentport-lru-warm-'));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const specFor = (conversationId: string) => ({
      agentId: 'agt_1',
      conversationId,
      runtimeEnvironmentId: null,
      workspaceDir: root,
      outputsDir: root,
      inputsDir: root,
      sessionsDir: root,
    });

    const l1 = await sessions.acquire(specFor('conv_1'), new AbortController().signal, 'run_1');
    const l2 = await sessions.acquire(specFor('conv_2'), new AbortController().signal, 'run_2');
    const l3 = await sessions.acquire(specFor('conv_3'), new AbortController().signal, 'run_3');
    expect(created[0]?.opts.env).toEqual({ AGENTPORT_WARM_RUNNER_TTL_MS: '12345' });

    await l1.release({ reuse: true });
    await l2.release({ reuse: true });
    expect(destroyed).toEqual([]);

    // 归还第 3 个温壳时，即使 usedSlots(3) < maxActive(6)，也立即按 LRU 裁减最旧的 sbx_1
    await l3.release({ reuse: true });
    await Bun.sleep(20);
    expect(destroyed).toEqual(['sbx_1']);

    // 再次复用 conv_2 刷新其 LRU 顺序，再归还新的 conv_4 -> 应裁减 sbx_3，保留 sbx_2 和 sbx_4
    const l2Again = await sessions.acquire(specFor('conv_2'), new AbortController().signal, 'run_2b');
    expect(l2Again.sandboxId).toBe('sbx_2');
    await l2Again.release({ reuse: true });

    const l4 = await sessions.acquire(specFor('conv_4'), new AbortController().signal, 'run_4');
    await l4.release({ reuse: true });
    await Bun.sleep(20);
    expect(destroyed).toEqual(['sbx_1', 'sbx_3']);
  });

  test('destroys immediately when maxWarmShells=0 and preserves sdk-sessions on idle shell eviction', async () => {
    const destroyed: string[] = [];
    let seq = 0;
    const provider: SandboxProvider = {
      create: async () => makeReadySandbox(`sbx_z_${++seq}`).sandbox,
      destroy: async (s) => {
        destroyed.push(s.id);
        s.child.kill('SIGKILL');
      },
      destroyById: async (id) => void destroyed.push(id),
    };
    const root = mkdtempSync(join(tmpdir(), 'agentport-zero-warm-'));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const sessionsDir = join(root, 'sdk-sessions');
    mkdirSync(sessionsDir, { recursive: true });
    const transcriptFile = join(sessionsDir, 'sess_keep.jsonl');
    writeFileSync(transcriptFile, '{"type":"session"}\n');

    const spec = {
      agentId: 'agt_1',
      conversationId: 'conv_z',
      runtimeEnvironmentId: null,
      workspaceDir: root,
      outputsDir: root,
      inputsDir: root,
      sessionsDir,
    };

    const s0 = new SessionSandboxes({
      provider,
      idleTimeoutMs: 60_000,
      maxWarmShells: 0,
      maxActive: 4,
      logger: makeLogger(),
      resolveRuntimeEnvironment: async () => ({
        environmentId: 'rte_1',
        environmentName: 'default',
        versionId: 'rtev_1',
        imageId: 'agentport/sandbox:dev',
      }),
    });
    cleanups.push(() => s0.close());
    const lease = await s0.acquire(spec, new AbortController().signal, 'run_z1');
    await lease.release({ reuse: true });
    expect(destroyed).toEqual(['sbx_z_1']);

    // 90s（测试用 35ms）整壳超时销毁时，不得删除 sdk-sessions 目录以保证 --resume 续聊
    const sIdle = new SessionSandboxes({
      provider,
      idleTimeoutMs: 35,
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
    cleanups.push(() => sIdle.close());
    const lease2 = await sIdle.acquire(spec, new AbortController().signal, 'run_z2');
    await lease2.release({ reuse: true });
    await Bun.sleep(80);
    expect(destroyed).toEqual(['sbx_z_1', 'sbx_z_2']);
    expect(existsSync(transcriptFile)).toBe(true);
  });
});

describe('DockerSandboxProvider Unix Socket engine API (eliminates per-container docker CLI)', () => {
  test('parses memory units, detects socket path safely, and demuxes split 8-byte docker frames', () => {
    expect(parseDockerMemoryBytes('1g')).toBe(1024 ** 3);
    expect(parseDockerMemoryBytes('512m')).toBe(512 * 1024 ** 2);
    expect(parseDockerMemoryBytes('256k')).toBe(256 * 1024);
    expect(parseDockerMemoryBytes('4096b')).toBe(4096);
    expect(resolveDockerSocketPath({ DOCKER_HOST: 'tcp://127.0.0.1:2375' })).toBeNull();
    expect(resolveDockerSocketPath({ DOCKER_CONTEXT: 'remote-prod' })).toBeNull();

    const out: string[] = [];
    const err: string[] = [];
    const dec = new TextDecoder();
    const demux = createDockerStreamDemuxer(
      (c) => out.push(dec.decode(c)),
      (c) => err.push(dec.decode(c)),
    );
    const f1 = makeDockerFrame(1, 'hello stdout\n');
    const f2 = makeDockerFrame(2, 'warn stderr\n');
    const combined = new Uint8Array(f1.byteLength + f2.byteLength);
    combined.set(f1, 0);
    combined.set(f2, f1.byteLength);
    // 故意按 3 字节碎片推送，验证头/体跨 chunk 粘包拆包正确性
    for (let i = 0; i < combined.byteLength; i += 3) {
      demux.push(combined.subarray(i, Math.min(combined.byteLength, i + 3)));
    }
    expect(out.join('')).toBe('hello stdout\n');
    expect(err.join('')).toBe('warn stderr\n');
  });

  test('executes full container lifecycle over Unix Socket with hardening, demuxed stdio, half-close, and 409 rm retry', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ap-dk-sock-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const sockPath = join(dir, 'docker.sock');

    let createBody: Record<string, unknown> | undefined;
    let stdinReceived = '';
    let gotHalfClose = false;
    let inspectChecks = 0;
    let waitSocket: Bun.Socket<unknown> | undefined;
    let attachSocket: Bun.Socket<unknown> | undefined;

    const sendHttp = (socket: Bun.Socket<unknown>, status: string, body = '', extraHeaders = '') => {
      const payload = new TextEncoder().encode(body);
      socket.write(
        `HTTP/1.1 ${status}\r\nContent-Type: application/json\r\nContent-Length: ${payload.byteLength}\r\n${extraHeaders}Connection: close\r\n\r\n`,
      );
      if (payload.byteLength > 0) socket.write(payload);
      socket.end();
    };

    type ConnState = { buf: Uint8Array; upgraded: boolean; handled: boolean };
    const server = Bun.listen<ConnState>({
      unix: sockPath,
      socket: {
        open(socket) {
          socket.data = { buf: new Uint8Array(0), upgraded: false, handled: false };
        },
        data(socket, chunk) {
          const data = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
          if (socket.data.upgraded) {
            stdinReceived += new TextDecoder().decode(data);
            return;
          }
          const next = new Uint8Array(socket.data.buf.byteLength + data.byteLength);
          next.set(socket.data.buf, 0);
          next.set(data, socket.data.buf.byteLength);
          socket.data.buf = next;
          const text = new TextDecoder().decode(next);
          const sep = text.indexOf('\r\n\r\n');
          if (sep === -1 || socket.data.handled) return;
          const head = text.slice(0, sep);
          const bodyStr = text.slice(sep + 4);
          const clMatch = /content-length:\s*(\d+)/i.exec(head);
          const cl = clMatch ? Number(clMatch[1]) : 0;
          if (Buffer.byteLength(bodyStr, 'utf8') < cl) return;
          socket.data.handled = true;

          const [method, path] = (head.split('\r\n', 1)[0] ?? '').split(' ');
          if (method === 'GET' && path?.startsWith('/images/')) {
            return sendHttp(socket, '200 OK', JSON.stringify({ Id: 'sha256:' + 'a'.repeat(64) }));
          }
          if (method === 'POST' && path?.startsWith('/containers/create')) {
            createBody = JSON.parse(bodyStr) as Record<string, unknown>;
            return sendHttp(socket, '201 Created', JSON.stringify({ Id: 'cid_mock_1' }));
          }
          if (method === 'POST' && path?.includes('/attach?')) {
            socket.data.upgraded = true;
            attachSocket = socket;
            socket.write('HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n');
            return;
          }
          if (method === 'POST' && path?.includes('/wait?')) {
            waitSocket = socket;
            return;
          }
          if (method === 'POST' && path?.endsWith('/start')) {
            attachSocket?.write(makeDockerFrame(1, '{"type":"ready"}\n'));
            attachSocket?.write(makeDockerFrame(2, 'boot log\n'));
            return sendHttp(socket, '204 No Content');
          }
          if (method === 'DELETE' && path?.startsWith('/containers/')) {
            return sendHttp(
              socket,
              '409 Conflict',
              JSON.stringify({ message: 'removal of container mock-1 is already in progress' }),
            );
          }
          if (method === 'GET' && path?.endsWith('/json')) {
            inspectChecks += 1;
            if (inspectChecks === 1) return sendHttp(socket, '200 OK', JSON.stringify({ Id: 'cid_mock_1' }));
            return sendHttp(socket, '404 Not Found', JSON.stringify({ message: 'No such container' }));
          }
          sendHttp(socket, '200 OK', '{}');
        },
        end(socket) {
          if (socket === attachSocket) {
            gotHalfClose = true;
            socket.end();
            if (waitSocket) {
              const ws = waitSocket;
              waitSocket = undefined;
              sendHttp(ws, '200 OK', JSON.stringify({ StatusCode: 0 }));
            }
          }
        },
      },
    });
    cleanups.push(() => server.stop(true));

    const provider = new DockerSandboxProvider({
      memory: '512m',
      cpus: 1.5,
      pids: 128,
      egress: 'none',
      socketPath: sockPath,
    });
    const sbx = await provider.create({
      image: 'agentport/sandbox:dev',
      workspaceDir: dir,
      env: { AGENTPORT_WARM_RUNNER_TTL_MS: '15000' },
      name: 'mock-1',
      entrypoint: 'bun',
      command: ['packages/sandbox/src/session-supervisor.ts'],
      init: true,
    });

    // 验证全部容器安全加固参数 100% 对等
    const hc = createBody?.HostConfig as Record<string, unknown>;
    expect(hc.ReadonlyRootfs).toBe(true);
    expect(hc.CapDrop).toEqual(['ALL']);
    expect(hc.SecurityOpt).toEqual(['no-new-privileges']);
    expect(hc.IpcMode).toBe('none');
    expect(hc.NetworkMode).toBe('none');
    expect(hc.Memory).toBe(512 * 1024 ** 2);
    expect(hc.MemorySwap).toBe(512 * 1024 ** 2);
    expect(hc.NanoCpus).toBe(1_500_000_000);
    expect(hc.PidsLimit).toBe(128);
    expect(hc.Init).toBe(true);
    expect(hc.AutoRemove).toBe(true);

    let stdoutText = '';
    let stderrText = '';
    const outDone = readChunks(sbx.child.stdout, (c) => void (stdoutText += c));
    const errDone = readChunks(sbx.child.stderr, (c) => void (stderrText += c));
    await sbx.child.stdin.write('{"type":"ping"}\n');
    await Bun.sleep(20);
    expect(stdinReceived).toBe('{"type":"ping"}\n');

    await provider.destroy(sbx);
    await Promise.all([outDone, errDone]);
    expect(gotHalfClose).toBe(true);
    expect(stdoutText).toBe('{"type":"ready"}\n');
    expect(stderrText).toBe('boot log\n');
    expect(sbx.child.exitCode).toBe(0);
    expect(inspectChecks).toBe(2);
  });
});

describe('runner-client PersistedEventBuffer compaction & single-pass persistence equivalence', () => {
  test('compresses large event payloads in Zstd chunks, deduplicates questions, and matches raw buildMessageRows 100%', () => {
    const buf = new PersistedEventBuffer();
    const rawEvents: S.ChatEvent[] = [];
    const pushBoth = (ev: S.ChatEvent) => {
      rawEvents.push(ev);
      buf.push(ev, Buffer.byteLength(JSON.stringify(ev), 'utf8'));
    };

    const bigPayload = 'SELECT id, revenue FROM orders WHERE quarter = "Q4";\n'.repeat(1_600);
    const todoList: S.ProgressTodo[] = [
      { content: '分析数据', activeForm: '正在分析数据', status: 'completed' },
      { content: '生成图表', activeForm: '正在生成图表', status: 'in_progress' },
    ];
    const baseQuestion: S.PublicRunQuestion = {
      runId: 'run_1',
      requestId: 'req_1',
      toolUseId: 'tu_q_1',
      questions: [
        {
          question: '选择范围？',
          header: '范围',
          options: [{ label: '全部', description: '全量', value: 'all' }],
          multiSelect: false,
        },
      ],
      status: 'pending',
      answers: null,
      closeReason: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      resolvedAt: null,
      expiresAt: '2026-01-01T01:00:00.000Z',
    };

    pushBoth({ type: 'session_forked', sessionId: 'sess_fork_9' });
    pushBoth({ type: 'assistant_text', text: '   \n\t  ', blockIndex: 0 });
    pushBoth({ type: 'tool_start', toolUseId: 'tu_1', name: 'TodoWrite', sdkUuid: 'u_1' });
    pushBoth({ type: 'tool_input', toolUseId: 'tu_1', json: JSON.stringify({ payload: bigPayload }) });
    pushBoth({ type: 'tool_result', toolUseId: 'tu_1', content: bigPayload, todos: todoList, sdkUuid: 'u_1' });
    pushBoth({ type: 'tool_start', toolUseId: 'tu_q_1', name: 'AskUserQuestion', sdkUuid: 'u_2' });
    pushBoth({ type: 'question_updated', question: baseQuestion });
    pushBoth({ type: 'tool_result', toolUseId: 'tu_q_1', content: 'answered', sdkUuid: 'u_2' });
    pushBoth({
      type: 'question_updated',
      question: { ...baseQuestion, status: 'answered', answers: { '选择范围？': '全部' } },
    });
    pushBoth({
      type: 'assistant_text',
      text: '结果如下：\n```openui\nCard(title="Q4")\n```',
      blockIndex: 1,
      sdkUuid: 'u_3',
      streamBlockId: 'b1',
    });

    expect(buf.hasToolActivity).toBe(true);
    expect(buf.forkedSessionId).toBe('sess_fork_9');
    expect(buf.chunkCount).toBeGreaterThanOrEqual(1);
    expect(buf.compressedBytes).toBeLessThan(8_192);

    const expected = buildMessageRows(rawEvents, true);
    const actual = buildMessageRows(buf.drain(), true);
    expect(actual).toEqual(expected);
    expect(buf.chunkCount).toBe(0);
    expect(buf.compressedBytes).toBe(0);
  });

  test('runInSandbox streams compacted outcome events and releases buffer cleanly', async () => {
    const published: string[] = [];
    const fakeRedis = {
      onclose: null,
      onconnect: null,
      async publish() {
        return 0;
      },
      async send(_cmd: string, args: string[]) {
        const idx = args.indexOf('payload');
        if (idx !== -1 && args[idx + 1]) published.push(args[idx + 1]!);
        return '1-0';
      },
      async expire() {
        return 1;
      },
      async subscribe() {
        return 1;
      },
      async unsubscribe() {
        return 1;
      },
      async exists() {
        return 0;
      },
      close() {},
    };
    configureRunnerClient('redis://127.0.0.1:6379', makeLogger(), () => fakeRedis as unknown as RedisClient);
    const cancel = openRunCancel('run_compact_1', makeLogger());
    cleanups.push(() => cancel.close());

    const largeText = 'line content for compaction benchmark\n'.repeat(2_500);
    const outcome = await runInSandbox({
      db: {} as Database,
      run: { id: 'run_compact_1', initiatedBy: null, channelId: null },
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
        userMessageUuid: '00000000-0000-0000-0000-000000000003',
        memoryPolicy: S.DEFAULT_MEMORY_POLICY,
      },
      lease: {
        sandboxId: 'sbx_c1',
        sessionToken: 'stok_c1',
        runtimeEnvironment: {
          environmentId: 'rte_1',
          environmentName: 'default',
          versionId: 'rtev_1',
          imageId: 'agentport/sandbox:dev',
        },
        start: async (req) => {
          queueMicrotask(() => {
            req.onEvent({ type: 'text_delta', text: 'streaming chunk', blockIndex: 0 });
            req.onEvent({ type: 'tool_start', toolUseId: 'tu_c1', name: 'Read' });
            req.onEvent({ type: 'tool_result', toolUseId: 'tu_c1', content: largeText });
            req.onEvent({ type: 'assistant_text', text: 'done!', blockIndex: 0 });
            req.onEvent({
              type: 'run_finished',
              status: 'succeeded',
              costUsd: 0.02,
              inputTokens: 10,
              outputTokens: 20,
            });
          });
          return {
            done: Promise.resolve({ state: 'stopped', code: 0, signal: null }),
            send: () => true,
            cancel: async () => ({ state: 'stopped', code: 0, signal: null }),
          };
        },
        release: async () => undefined,
      },
      env: {},
      cancel,
      logger: makeLogger(),
    });

    expect(outcome.status).toBe('succeeded');
    expect(outcome.costUsd).toBe(0.02);
    expect(outcome.hasToolActivity).toBe(true);
    expect(outcome.eventBuffer?.chunkCount).toBeGreaterThanOrEqual(1);
    // 瞬态 text_delta 已实时发到 Redis，但不进入持久化缓冲
    expect(published.some((p) => p.includes('"text_delta"'))).toBe(true);

    const { rows, hasToolActivity } = buildMessageRows(takeOutcomeEvents(outcome), true);
    expect(hasToolActivity).toBe(true);
    expect(rows.map((r) => r.role)).toEqual(['tool', 'tool', 'assistant']);
    releaseOutcomeEvents(outcome);
    expect(outcome.eventBuffer?.compressedBytes).toBe(0);
  });
});
