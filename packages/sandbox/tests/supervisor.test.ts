import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';

import * as S from '@agentport/shared';
import * as Bun from 'bun';

import type { RunnerSessionHandle, RunnerSessionOptions } from '../src/runner.js';
import { runSupervisor } from '../src/session-supervisor.js';

const baseTask = (overrides: Partial<S.SandboxTaskInput> = {}): S.SandboxTaskInput => ({
  prompt: 'hello',
  model: 'claude-sonnet-4-5',
  maxTurns: 3,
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
  userMessageUuid: '11111111-1111-4111-8111-111111111111',
  memoryPolicy: S.DEFAULT_MEMORY_POLICY,
  ...overrides,
});

function createHarness() {
  let stdinCtrl: ReadableStreamDefaultController<Uint8Array> | null = null;
  const stdin = new ReadableStream<Uint8Array>({
    start(ctrl) {
      stdinCtrl = ctrl;
    },
  });
  const enc = new TextEncoder();
  const frames: S.SupervisorOutput[] = [];
  const waiters: Array<() => void> = [];
  let buf = '';
  const writeStdout = (chunk: string) => {
    buf += chunk;
    for (let nl = buf.indexOf('\n'); nl !== -1; nl = buf.indexOf('\n')) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line) continue;
      frames.push(S.supervisorOutputSchema.parse(JSON.parse(line)));
      for (const wake of waiters.splice(0)) wake();
    }
  };
  const waitFor = async (pred: (f: S.SupervisorOutput) => boolean, timeoutMs = 2_000) => {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const hit = frames.find(pred);
      if (hit) return hit;
      if (Date.now() >= deadline) throw new Error(`timed out waiting for frame; got ${JSON.stringify(frames)}`);
      await Promise.race([
        new Promise<void>((r) => waiters.push(r)),
        Bun.sleep(Math.min(50, Math.max(1, deadline - Date.now()))),
      ]);
    }
  };
  const send = (frame: S.SupervisorInputFrame) => {
    stdinCtrl?.enqueue(enc.encode(`${JSON.stringify(frame)}\n`));
  };
  const close = () => {
    stdinCtrl?.close();
  };
  return { stdin, writeStdout, frames, waitFor, send, close };
}

describe('session-supervisor in-process runner & two-tier idle eviction', () => {
  test('reuses warm in-process runner within warmRunnerTtlMs without respawning', async () => {
    const h = createHarness();
    let starts = 0;
    const nextTurns: string[] = [];

    const startRunner = (opts: RunnerSessionOptions): RunnerSessionHandle => {
      starts += 1;
      const done = Promise.withResolvers<void>();
      queueMicrotask(() => {
        opts.onEvent({ type: 'text_delta', text: `reply:${opts.task.prompt}` });
        opts.onEvent({ type: 'run_finished', status: 'succeeded', sessionId: 'sess_warm_1', costUsd: 0.01 });
        opts.onTurnIdle('sess_warm_1');
      });
      return {
        sendCommand(cmd) {
          if (cmd.type === 'next_turn') {
            nextTurns.push(cmd.prompt);
            queueMicrotask(() => {
              opts.onEvent({ type: 'text_delta', text: `reply:${cmd.prompt}` });
              opts.onEvent({ type: 'run_finished', status: 'succeeded', sessionId: 'sess_warm_1', costUsd: 0.01 });
              opts.onTurnIdle('sess_warm_1');
            });
          }
        },
        closeInput: () => done.resolve(),
        abort: () => done.resolve(),
        done: done.promise,
      };
    };

    const ac = new AbortController();
    const running = runSupervisor(ac.signal, {
      warmRunnerTtlMs: 300,
      stdin: h.stdin,
      writeStdout: h.writeStdout,
      writeStderr: () => undefined,
      startRunner,
      hasStrayProcesses: () => false,
      settleProcessTree: async () => ({ state: 'stopped', code: 0, signal: null }),
    });

    await h.waitFor((f) => f.type === 'ready');
    h.send({
      type: 'start',
      runId: 'run_1',
      env: { ANTHROPIC_AUTH_TOKEN: 'tok_1' },
      task: baseTask({ prompt: 'turn 1', persistentKey: 'pk_1' }),
    });
    await h.waitFor((f) => f.type === 'settled' && f.runId === 'run_1');

    h.send({
      type: 'start',
      runId: 'run_2',
      env: { ANTHROPIC_AUTH_TOKEN: 'tok_1' },
      task: baseTask({ prompt: 'turn 2', persistentKey: 'pk_1', resumeSessionId: 'sess_warm_1' }),
    });
    await h.waitFor((f) => f.type === 'settled' && f.runId === 'run_2');

    expect(starts).toBe(1);
    expect(nextTurns).toEqual(['turn 2']);
    expect(
      h.frames.some(
        (f) =>
          f.type === 'event' && f.runId === 'run_2' && f.event.type === 'text_delta' && f.event.text === 'reply:turn 2',
      ),
    ).toBe(true);

    h.close();
    await running;
  });

  test('evicts idle runner after warmRunnerTtlMs, keeps shell alive, and resumes seamlessly on next turn', async () => {
    const h = createHarness();
    const seenStarts: Array<{ prompt: string; resumeSessionId: string | undefined }> = [];
    let abortCount = 0;
    let settleCount = 0;

    const startRunner = (opts: RunnerSessionOptions): RunnerSessionHandle => {
      seenStarts.push({ prompt: opts.task.prompt, resumeSessionId: opts.task.resumeSessionId });
      const done = Promise.withResolvers<void>();
      queueMicrotask(() => {
        opts.onEvent({ type: 'run_finished', status: 'succeeded', sessionId: 'sess_resume_1', costUsd: 0.01 });
        opts.onTurnIdle('sess_resume_1');
      });
      return {
        sendCommand: () => undefined,
        closeInput: () => done.resolve(),
        abort: () => {
          abortCount += 1;
          done.resolve();
        },
        done: done.promise,
      };
    };

    const running = runSupervisor(undefined, {
      warmRunnerTtlMs: 35,
      stdin: h.stdin,
      writeStdout: h.writeStdout,
      writeStderr: () => undefined,
      startRunner,
      hasStrayProcesses: () => false,
      settleProcessTree: async () => {
        settleCount += 1;
        return { state: 'stopped', code: 0, signal: null };
      },
    });

    await h.waitFor((f) => f.type === 'ready');
    h.send({
      type: 'start',
      runId: 'run_a',
      env: { ANTHROPIC_AUTH_TOKEN: 'tok_a' },
      task: baseTask({ prompt: 'first', persistentKey: 'pk_a' }),
    });
    await h.waitFor((f) => f.type === 'settled' && f.runId === 'run_a');

    // 等待超过 warmRunnerTtlMs，空闲 runner 应被优雅回收而 supervisor 壳保活
    await Bun.sleep(90);
    expect(abortCount).toBe(1);
    expect(settleCount).toBe(1);

    // 下一轮追问携带 resumeSessionId，在保活的 supervisor 壳内重新拉起 runner 走 --resume
    h.send({
      type: 'start',
      runId: 'run_b',
      env: { ANTHROPIC_AUTH_TOKEN: 'tok_a' },
      task: baseTask({ prompt: 'second', persistentKey: 'pk_a', resumeSessionId: 'sess_resume_1' }),
    });
    await h.waitFor((f) => f.type === 'settled' && f.runId === 'run_b');

    expect(seenStarts).toEqual([
      { prompt: 'first', resumeSessionId: undefined },
      { prompt: 'second', resumeSessionId: 'sess_resume_1' },
    ]);

    h.close();
    await running;
  });

  test('refuses to keep warm runner when stray child processes exist and exits with error if warm eviction leaves orphans', async () => {
    const h1 = createHarness();
    let aborted1 = false;
    let settled1 = 0;
    const run1 = runSupervisor(undefined, {
      warmRunnerTtlMs: 500,
      stdin: h1.stdin,
      writeStdout: h1.writeStdout,
      writeStderr: () => undefined,
      hasStrayProcesses: () => true,
      settleProcessTree: async () => {
        settled1 += 1;
        return { state: 'stopped', code: 0, signal: null };
      },
      startRunner: (opts) => {
        const done = Promise.withResolvers<void>();
        queueMicrotask(() => {
          opts.onEvent({ type: 'run_finished', status: 'succeeded', sessionId: 'sess_stray' });
          opts.onTurnIdle('sess_stray');
        });
        return {
          sendCommand: () => undefined,
          closeInput: () => done.resolve(),
          abort: () => {
            aborted1 = true;
            done.resolve();
          },
          done: done.promise,
        };
      },
    });
    await h1.waitFor((f) => f.type === 'ready');
    h1.send({ type: 'start', runId: 'run_stray', env: {}, task: baseTask({ persistentKey: 'pk_s' }) });
    const settledFrame = await h1.waitFor((f) => f.type === 'settled' && f.runId === 'run_stray');
    expect(settledFrame.type === 'settled' && settledFrame.stopped).toBe(true);
    expect(aborted1).toBe(true);
    expect(settled1).toBe(1);
    h1.close();
    await run1;

    // 场景 2：evict 时孤儿清理返回 unconfirmed -> supervisor 必须报错退出，触发宿主毁壳
    const h2 = createHarness();
    const run2 = runSupervisor(undefined, {
      warmRunnerTtlMs: 25,
      stdin: h2.stdin,
      writeStdout: h2.writeStdout,
      writeStderr: () => undefined,
      hasStrayProcesses: () => false,
      settleProcessTree: async () => ({ state: 'unconfirmed', error: 'orphan pid 999 alive' }),
      startRunner: (opts) => {
        const done = Promise.withResolvers<void>();
        queueMicrotask(() => {
          opts.onEvent({ type: 'run_finished', status: 'succeeded', sessionId: 'sess_orphan' });
          opts.onTurnIdle('sess_orphan');
        });
        return {
          sendCommand: () => undefined,
          closeInput: () => done.resolve(),
          abort: () => done.resolve(),
          done: done.promise,
        };
      },
    });
    await h2.waitFor((f) => f.type === 'ready');
    h2.send({ type: 'start', runId: 'run_orphan', env: {}, task: baseTask({ persistentKey: 'pk_o' }) });
    await h2.waitFor((f) => f.type === 'settled' && f.runId === 'run_orphan');

    let caught: unknown;
    try {
      await run2;
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain('orphan pid 999 alive');
  });

  test('enforces 8 MiB frame limit and preserves standalone dist/runner.js and dist/session-supervisor.js entry contracts', async () => {
    const h = createHarness();
    // 用超大 runId（超出 16 KiB 信封预留）叠加接近 RUNNER_OUTPUT_MAX_BYTES 的事件体，触发 wrapRunnerEventLine 8 MiB 上限
    const hugeRunId = 'r'.repeat(20 * 1024);
    const run = runSupervisor(undefined, {
      warmRunnerTtlMs: 0,
      stdin: h.stdin,
      writeStdout: h.writeStdout,
      writeStderr: () => undefined,
      hasStrayProcesses: () => false,
      settleProcessTree: async () => ({ state: 'stopped', code: 0, signal: null }),
      startRunner: (opts) => {
        const done = Promise.withResolvers<void>();
        queueMicrotask(() => {
          opts.onEvent({ type: 'assistant_text', text: 'x'.repeat(S.SUPERVISOR_INPUT_MAX_BYTES - 18 * 1024) });
        });
        return {
          sendCommand: () => undefined,
          closeInput: () => done.resolve(),
          abort: () => done.resolve(),
          done: done.promise,
        };
      },
    });
    await h.waitFor((f) => f.type === 'ready');
    h.send({ type: 'start', runId: hugeRunId, env: {}, task: baseTask() });
    const settled = await h.waitFor((f) => f.type === 'settled');
    expect(settled.type).toBe('settled');
    if (settled.type === 'settled') expect(settled.stopped).toBe(false);
    h.close();
    await run;

    // 真实校验编译后的 dist 入口，与 runtime-environments/build.ts VERIFY_SCRIPT 100% 对齐
    const distDir = join(import.meta.dir, '..', 'dist');
    const sup = Bun.spawnSync([process.execPath, join(distDir, 'session-supervisor.js')], {
      stdin: new Uint8Array(),
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 10_000,
    });
    expect(sup.exitCode).toBe(0);
    expect(sup.stdout.toString('utf8')).toContain('"type":"ready"');

    const runner = Bun.spawnSync([process.execPath, join(distDir, 'runner.js')], {
      stdin: new Uint8Array(),
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 10_000,
    });
    expect(runner.stdout.toString('utf8') + runner.stderr.toString('utf8')).toContain(
      'stdin closed before task JSON arrived',
    );
  });
});
