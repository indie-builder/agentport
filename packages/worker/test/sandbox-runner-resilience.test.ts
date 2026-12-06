import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import * as S from '@agentport/shared';
import type { Options, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import pino from 'pino';

import * as realNdjson from '../../sandbox/src/ndjson.js';
import { runSupervisor } from '../../sandbox/src/session-supervisor.js';
import { isRetryable, runInSandbox } from '../src/runner-client.js';
import type { SessionSandboxLease } from '../src/sandbox/sessions.js';

const UUID1 = '11111111-2222-4333-8444-555555555555';
const UUID2 = '22222222-3333-4444-8555-666666666666';

const io = {
  nextLine: undefined as (() => Promise<string | null>) | undefined,
  forkImpl: undefined as (() => Promise<{ sessionId: string }>) | undefined,
  queryImpl: undefined as
    | ((p: { prompt: string | AsyncIterable<SDKUserMessage>; options: Options }) => AsyncGenerator<SDKMessage, void> & {
        close(): void;
      })
    | undefined,
};

await mock.module('../../sandbox/src/ndjson.js', () => ({
  ...realNdjson,
  openStdinLines: () => ({ next: async () => (io.nextLine ? io.nextLine() : null), close() {} }),
}));

await mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  forkSession: async () => (io.forkImpl ? io.forkImpl() : { sessionId: 'forked-session' }),
  query: (p: { prompt: string | AsyncIterable<SDKUserMessage>; options: Options }) => {
    if (!io.queryImpl) throw new Error('missing queryImpl');
    return io.queryImpl(p);
  },
}));

const { runRunner } = await import('../../sandbox/src/runner.js');
const { openNdjson } = realNdjson;

const cleanupDirs: string[] = [];
const prevConfigDir = process.env.CLAUDE_CONFIG_DIR;

afterEach(async () => {
  io.nextLine = undefined;
  io.forkImpl = undefined;
  io.queryImpl = undefined;
  if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = prevConfigDir;
  for (const d of cleanupDirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function runWithMockRunner(input: {
  initialTask: Record<string, unknown>;
  onFrame: (frame: Record<string, unknown>, pushLine: (line: string | null) => void) => void;
  queryImpl: NonNullable<typeof io.queryImpl>;
  forkImpl?: NonNullable<typeof io.forkImpl>;
}) {
  const queue: Array<string | null> = [JSON.stringify(input.initialTask)];
  let waiter: ((v: string | null) => void) | undefined;
  const pushLine = (l: string | null) => {
    if (waiter) {
      const r = waiter;
      waiter = undefined;
      r(l);
    } else queue.push(l);
  };
  io.nextLine = () =>
    queue.length ? Promise.resolve(queue.shift()!) : new Promise<string | null>((r) => (waiter = r));
  io.queryImpl = input.queryImpl;
  io.forkImpl = input.forkImpl;

  const frames: Array<Record<string, unknown>> = [];
  const outSpy = spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    for (const line of String(chunk).split('\n').filter(Boolean)) {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      frames.push(parsed);
      input.onFrame(parsed, pushLine);
    }
    return true;
  });
  const errSpy = spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    await runRunner();
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
  return frames;
}

describe('runner & supervisor multi-turn EOF and resume/budget accounting', () => {
  it('emits retryable infra failure with sessionId preserved when activeQuery ends cleanly after next_turn without result', async () => {
    let sawNextTurn = false;
    const frames = await runWithMockRunner({
      initialTask: {
        prompt: 'turn-1',
        model: 'claude-test',
        maxTurns: 2,
        maxBudgetUsd: 1,
        userMessageUuid: UUID1,
        persistentKey: 'k-eof',
      },
      onFrame: (f, pushLine) => {
        if (f.type === 'turn_idle' && !sawNextTurn) {
          sawNextTurn = true;
          pushLine(JSON.stringify({ type: 'next_turn', runId: 'run-2', prompt: 'turn-2', userMessageUuid: UUID2 }));
        }
      },
      queryImpl: ({ prompt }) => {
        const gen = (async function* () {
          if (typeof prompt === 'string') return;
          let turn = 0;
          for await (const _msg of prompt) {
            turn += 1;
            if (turn === 1) {
              yield {
                type: 'system',
                subtype: 'init',
                session_id: 'sess-warm-eof',
                mcp_servers: [],
                plugins: [],
              } as unknown as SDKMessage;
              yield {
                type: 'result',
                subtype: 'success',
                is_error: false,
                total_cost_usd: 0.05,
                num_turns: 1,
                session_id: 'sess-warm-eof',
                modelUsage: { m: { inputTokens: 10, outputTokens: 5 } },
              } as unknown as SDKMessage;
            } else {
              // 模拟第二轮未返回 result 即干净退出（EOF）。
              return;
            }
          }
        })();
        return Object.assign(gen, { close: () => undefined });
      },
    });

    const finished = frames.filter((f) => f.type === 'run_finished');
    expect(finished).toHaveLength(2);
    expect(finished[0]).toMatchObject({ status: 'succeeded', sessionId: 'sess-warm-eof' });
    expect(finished[1]).toMatchObject({
      status: 'failed',
      failureKind: 'infra',
      sessionId: 'sess-warm-eof',
    });
  });

  it('supervisor synthesizes retryable infra run_finished when warm runner exits 0 after beginNextTurn before sending result', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sup-next-eof-'));
    cleanupDirs.push(dir);
    const runnerScript = join(dir, 'eof-runner.mjs');
    await writeFile(
      runnerScript,
      `
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const cmd = JSON.parse(line);
  if (cmd.type === 'next_turn') {
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({ type: 'run_finished', status: 'succeeded', costUsd: 0.02, turns: 1, sessionId: 'sess-sup-1' }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'turn_idle', sessionId: 'sess-sup-1' }) + '\\n');
}
`,
    );

    const [stdin, stdout] = [new PassThrough(), new PassThrough()];
    const out = openNdjson(stdout);
    const done = runSupervisor({ stdin, stdout, runnerPath: runnerScript, graceMs: 100 });
    const send = (f: S.SupervisorInputFrame) => stdin.write(`${JSON.stringify(f)}\n`);
    const outputs: S.SupervisorOutput[] = [];
    const waitFor = async <T extends S.SupervisorOutput['type']>(
      type: T,
      pred: (o: Extract<S.SupervisorOutput, { type: T }>) => boolean = () => true,
    ): Promise<Extract<S.SupervisorOutput, { type: T }>> => {
      for (;;) {
        const line = await Promise.race([out.next(), Bun.sleep(5_000).then(() => null)]);
        if (!line) throw new Error(`timeout waiting for ${type}`);
        const o = JSON.parse(line) as S.SupervisorOutput;
        outputs.push(o);
        if (o.type === type && pred(o as Extract<S.SupervisorOutput, { type: T }>))
          return o as Extract<S.SupervisorOutput, { type: T }>;
      }
    };

    try {
      await waitFor('ready');
      const task = {
        prompt: 'first',
        model: 'm',
        maxTurns: 1,
        maxBudgetUsd: 1,
        userMessageUuid: UUID1,
        persistentKey: 'sup-k',
      };
      send({ type: 'start', runId: 'r1', task, env: {} });
      await waitFor('settled', (o) => o.runId === 'r1');

      let resolveR2Done!: (s: S.ExecutionSettlement) => void;
      const r2Done = new Promise<S.ExecutionSettlement>((res) => {
        resolveR2Done = res;
      });
      const lease: SessionSandboxLease = {
        sandboxId: 'sbx-sup-eof',
        sessionToken: 'stok',
        runtimeEnvironment: {
          environmentId: 'rte_1',
          environmentName: 'default',
          versionId: 'rtv_1',
          imageId: 'img',
        },
        async start(input) {
          send({ type: 'start', runId: input.runId, task: { ...input.task, prompt: 'second' }, env: input.env });
          await waitFor('started', (o) => o.runId === input.runId);
          void (async () => {
            for (;;) {
              const line = await out.next();
              if (!line) break;
              const o = JSON.parse(line) as S.SupervisorOutput;
              if (o.type === 'event' && o.runId === input.runId) input.onEvent(o.event);
              if (o.type === 'settled' && o.runId === input.runId) {
                resolveR2Done(
                  o.stopped
                    ? { state: 'stopped', code: o.code, signal: o.signal }
                    : { state: 'unconfirmed', error: o.error ?? 'unconfirmed' },
                );
                break;
              }
            }
          })();
          return {
            done: r2Done,
            send: () => false,
            cancel: async () => r2Done,
          };
        },
        async release() {},
      };
      const cancel = {
        ready: Promise.resolve(),
        isCancelled: false,
        onCancel: () => () => undefined,
        close: () => undefined,
      };
      const outcome = await runInSandbox({
        runId: 'r2',
        timeoutMs: 5_000,
        task: { ...task, prompt: 'second' },
        lease,
        cancel,
        env: {},
        logger: pino({ level: 'silent' }),
      });
      expect(outcome.status).toBe('failed');
      expect(outcome.failure?.reason).toBe('infra');
      expect(outcome.sessionId).toBe('sess-sup-1');
      expect(isRetryable(outcome)).toBe(true);
    } finally {
      stdin.end();
      await Promise.race([done, Bun.sleep(2_000)]);
    }
  });

  it('calibrates cold resume cost/tokens from transcript cost-state without double-counting or falsely disabling stayWarm', async () => {
    const cfgDir = await mkdtemp(join(tmpdir(), 'claude-cfg-res-'));
    cleanupDirs.push(cfgDir);
    process.env.CLAUDE_CONFIG_DIR = cfgDir;
    const sid = '33333333-4444-4555-8666-777777777777';
    const projDir = join(cfgDir, 'projects', '-workspace');
    await mkdir(projDir, { recursive: true });
    await writeFile(
      join(projDir, `${sid}.jsonl`),
      [
        JSON.stringify({ type: 'user', uuid: UUID1, sessionId: sid }),
        JSON.stringify({
          type: 'cost-state',
          sessionId: sid,
          totalCostUSD: 1.8,
          modelUsage: { m: { inputTokens: 1000, outputTokens: 200 } },
        }),
      ].join('\n') + '\n',
    );

    let turns = 0;
    const frames = await runWithMockRunner({
      initialTask: {
        prompt: 'resume-1',
        model: 'claude-test',
        maxTurns: 2,
        maxBudgetUsd: 2,
        userMessageUuid: UUID1,
        resumeSessionId: sid,
        persistentKey: 'k-resume',
      },
      onFrame: (f, pushLine) => {
        if (f.type === 'turn_idle' && turns === 1) {
          pushLine(JSON.stringify({ type: 'next_turn', runId: 'r2', prompt: 'resume-2', userMessageUuid: UUID2 }));
        } else if (f.type === 'turn_idle' && turns === 2) {
          pushLine(null);
        }
      },
      queryImpl: ({ prompt }) => {
        const gen = (async function* () {
          if (typeof prompt === 'string') return;
          for await (const _msg of prompt) {
            turns += 1;
            const totalCost = turns === 1 ? 1.85 : 1.92;
            const inTok = turns === 1 ? 1100 : 1250;
            const outTok = turns === 1 ? 220 : 250;
            if (turns === 1) {
              yield {
                type: 'system',
                subtype: 'init',
                session_id: sid,
                mcp_servers: [],
                plugins: [],
              } as unknown as SDKMessage;
            }
            yield {
              type: 'result',
              subtype: 'success',
              is_error: false,
              total_cost_usd: totalCost,
              num_turns: 1,
              session_id: sid,
              modelUsage: { m: { inputTokens: inTok, outputTokens: outTok } },
            } as unknown as SDKMessage;
          }
        })();
        return Object.assign(gen, { close: () => undefined });
      },
    });

    expect(frames.filter((f) => f.type === 'turn_idle')).toHaveLength(2);
    const finished = frames.filter((f) => f.type === 'run_finished');
    expect(finished).toHaveLength(2);
    expect(finished[0]?.costUsd).toBeCloseTo(0.05, 8);
    expect(finished[0]).toMatchObject({ status: 'succeeded', inputTokens: 100, outputTokens: 20, sessionId: sid });
    expect(finished[1]?.costUsd).toBeCloseTo(0.07, 8);
    expect(finished[1]).toMatchObject({ status: 'succeeded', inputTokens: 150, outputTokens: 30, sessionId: sid });
  });

  it('recycles warm query instead of staying warm when remaining maxBudgetUsd headroom cannot cover the next turn', async () => {
    const frames = await runWithMockRunner({
      initialTask: {
        prompt: 'heavy-turn',
        model: 'claude-test',
        maxTurns: 2,
        maxBudgetUsd: 1,
        userMessageUuid: UUID1,
        persistentKey: 'k-heavy',
      },
      onFrame: () => {},
      queryImpl: () => {
        const gen = (async function* () {
          yield {
            type: 'system',
            subtype: 'init',
            session_id: 'sess-heavy',
            mcp_servers: [],
            plugins: [],
          } as unknown as SDKMessage;
          yield {
            type: 'result',
            subtype: 'success',
            is_error: false,
            total_cost_usd: 0.65,
            num_turns: 1,
            session_id: 'sess-heavy',
            modelUsage: { m: { inputTokens: 500, outputTokens: 100 } },
          } as unknown as SDKMessage;
        })();
        return Object.assign(gen, { close: () => undefined });
      },
    });

    expect(frames.filter((f) => f.type === 'turn_idle')).toHaveLength(0);
    const finished = frames.filter((f) => f.type === 'run_finished');
    expect(finished).toHaveLength(1);
    expect(finished[0]?.costUsd).toBeCloseTo(0.65, 8);
  });

  it('calibrates cold fork from forked transcript when present and reports full delta when fork omits cost-state', async () => {
    const cfgDir = await mkdtemp(join(tmpdir(), 'claude-cfg-fork-'));
    cleanupDirs.push(cfgDir);
    process.env.CLAUDE_CONFIG_DIR = cfgDir;
    const origSid = '44444444-5555-4666-8777-888888888888';
    const forkSid = '55555555-6666-4777-8888-999999999999';
    const projDir = join(cfgDir, 'projects', '-workspace');
    await mkdir(projDir, { recursive: true });
    await writeFile(
      join(projDir, `${origSid}.jsonl`),
      JSON.stringify({
        type: 'cost-state',
        sessionId: origSid,
        totalCostUSD: 3.0,
        modelUsage: { m: { inputTokens: 5000, outputTokens: 500 } },
      }) + '\n',
    );
    await writeFile(join(projDir, `${forkSid}.jsonl`), JSON.stringify({ type: 'user', uuid: UUID1 }) + '\n');

    const frames = await runWithMockRunner({
      initialTask: {
        prompt: 'forked-turn',
        model: 'claude-test',
        maxTurns: 1,
        maxBudgetUsd: 1,
        userMessageUuid: UUID2,
        resumeSessionId: origSid,
        forkFromMessageUuid: UUID1,
      },
      forkImpl: async () => ({ sessionId: forkSid }),
      onFrame: () => {},
      queryImpl: () => {
        const gen = (async function* () {
          yield {
            type: 'system',
            subtype: 'init',
            session_id: forkSid,
            mcp_servers: [],
            plugins: [],
          } as unknown as SDKMessage;
          yield {
            type: 'result',
            subtype: 'success',
            is_error: false,
            total_cost_usd: 0.08,
            num_turns: 1,
            session_id: forkSid,
            modelUsage: { m: { inputTokens: 120, outputTokens: 30 } },
          } as unknown as SDKMessage;
        })();
        return Object.assign(gen, { close: () => undefined });
      },
    });

    const finished = frames.find((f) => f.type === 'run_finished');
    expect(finished?.costUsd).toBeCloseTo(0.08, 8);
    expect(finished).toMatchObject({ status: 'succeeded', inputTokens: 120, outputTokens: 30, sessionId: forkSid });
  });
});
