import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import type { SupervisorInputFrame, SupervisorOutput } from '@agentport/shared';
import type { Options, PreToolUseHookInput, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';

import { createFileBoundaryHook } from '../src/hooks.js';
import { openNdjson } from '../src/ndjson.js';
import { runSupervisor } from '../src/session-supervisor.js';

const fixture = Bun.fileURLToPath(new URL('./fixtures/session-child.mjs', import.meta.url));
const UUID = '11111111-2222-4333-8444-555555555555';
const UUID2 = '22222222-3333-4444-8555-666666666666';
const io = {
  lines: [] as string[],
  nextLine: undefined as (() => Promise<string | null>) | undefined,
  options: undefined as Options | undefined,
  queryImpl: undefined as
    | ((p: { prompt: string | AsyncIterable<SDKUserMessage>; options: Options }) => AsyncGenerator<SDKMessage, void> & {
        close(): void;
      })
    | undefined,
  closed: false,
};

await mock.module('../src/ndjson.js', () => ({
  ...require('../src/ndjson.js'),
  openStdinLines: () => ({ next: async () => (io.nextLine ? io.nextLine() : (io.lines.shift() ?? null)), close() {} }),
}));
await mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  forkSession: async () => ({ sessionId: 'forked-session' }),
  query: ({ prompt, options }: { prompt: string | AsyncIterable<SDKUserMessage>; options: Options }) => {
    io.options = options;
    if (io.queryImpl) return io.queryImpl({ prompt, options });
    const msgs = [
      { type: 'system', subtype: 'init', session_id: 's-init', mcp_servers: [], plugins: [] },
      {
        type: 'assistant',
        parent_tool_use_id: null,
        uuid: UUID,
        message: { content: [{ type: 'text', text: 'ok' }] },
      },
      {
        type: 'result',
        subtype: 'success',
        is_error: false,
        total_cost_usd: 0.01,
        num_turns: 1,
        session_id: 's-1',
        modelUsage: { m: { inputTokens: 2, outputTokens: 3 } },
      },
    ];
    return Object.assign(
      (async function* () {
        yield* msgs;
      })(),
      { close: () => (io.closed = true) },
    );
  },
}));

const open: Array<{ stdin: PassThrough; done: Promise<void> }> = [];
afterEach(async () => {
  for (const h of open.splice(0)) {
    h.stdin.end();
    await Promise.race([h.done, Bun.sleep(3_000)]).catch(() => {});
  }
});

describe('sandbox supervisor and runner protocol', () => {
  it('enforces handshake, single-active-run lock, cancel, teardown, and 8MiB caps', async () => {
    const [stdin, stdout] = [new PassThrough(), new PassThrough()];
    const [out, outputs] = [openNdjson(stdout), [] as SupervisorOutput[]];
    open.push({ stdin, done: runSupervisor({ stdin, stdout, runnerPath: fixture, graceMs: 100 }) });
    const send = (f: SupervisorInputFrame) => stdin.write(`${JSON.stringify(f)}\n`);
    const start = (runId: string, prompt: string, env: Record<string, string> = {}) => {
      const task = { prompt, model: 'm', maxTurns: 1, maxBudgetUsd: 1, userMessageUuid: UUID };
      send({ type: 'start', runId, task, env });
    };
    const waitFor = async <T extends SupervisorOutput['type']>(
      type: T,
      pred: (o: Extract<SupervisorOutput, { type: T }>) => boolean = () => true,
    ): Promise<Extract<SupervisorOutput, { type: T }>> => {
      for (;;) {
        const line = await Promise.race([out.next(), Bun.sleep(5_000).then(() => null)]);
        if (!line) throw new Error(`timeout for ${type}; saw ${outputs.map((o) => o.type).join(',')}`);
        const o = JSON.parse(line) as SupervisorOutput;
        outputs.push(o);
        if (o.type === type && pred(o as Extract<SupervisorOutput, { type: T }>))
          return o as Extract<SupervisorOutput, { type: T }>;
      }
    };
    const waitId = <T extends Exclude<SupervisorOutput['type'], 'ready'>>(t: T, id: string) =>
      waitFor(t, (o) => 'runId' in o && o.runId === id);
    const runSettled = async (id: string, prompt: string, env?: Record<string, string>) => {
      start(id, prompt, env);
      await waitId('started', id);
      return waitId('settled', id);
    };

    await waitFor('ready');
    start('run-a', 'hang-a', { RUN_MARKER: 'A' });
    await waitId('started', 'run-a');
    const evA = await waitFor('event', (o) => o.runId === 'run-a' && o.event.type === 'text_delta');
    expect(evA.event).toMatchObject({ type: 'text_delta', text: 'run:hang-a:A' });

    start('run-b', 'plain-b', { RUN_MARKER: 'B' });
    expect(await waitId('rejected', 'run-b')).toMatchObject({ code: 'BUSY' });
    send({ type: 'cancel', runId: 'run-unknown' });
    expect(await waitId('rejected', 'run-unknown')).toMatchObject({ code: 'NOT_ACTIVE' });

    send({ type: 'cancel', runId: 'run-a' });
    send({ type: 'cancel', runId: 'run-a' });
    expect(await waitId('settled', 'run-a')).toMatchObject({ stopped: true });
    const cancelled = outputs.some(
      (o) =>
        o.type === 'event' && o.runId === 'run-a' && o.event.type === 'run_finished' && o.event.status === 'cancelled',
    );
    expect(cancelled).toBe(true);

    start('run-b', 'plain-b', { RUN_MARKER: 'B' });
    await waitId('started', 'run-b');
    const evB = await waitFor('event', (o) => o.runId === 'run-b' && o.event.type === 'text_delta');
    expect(evB.event).toMatchObject({ type: 'text_delta', text: 'run:plain-b:B' });
    expect(await waitId('settled', 'run-b')).toMatchObject({
      stopped: true,
      code: 0,
      signal: null,
    });

    stdin.write(`${'x'.repeat(8 * 1024 * 1024 + 16)}\n`);
    expect(await waitFor('rejected')).toMatchObject({ code: 'INVALID_COMMAND' });
    expect(await runSettled('run-linger', 'linger-l')).toMatchObject({ stopped: true });
    const bloat = await runSettled('run-bloat', 'bloat-b');
    expect(bloat.stopped).toBe(false);
    expect(bloat.error).toContain('exceeds');

    start('run-stubborn', 'stubborn-s');
    await waitId('started', 'run-stubborn');
    const err = await waitFor('stderr', (o) => o.runId === 'run-stubborn' && o.text.includes('grandchild-pid:'));
    const pid = Number(/grandchild-pid:(\d+)/.exec(err.text)?.[1]);
    expect(Number.isFinite(pid)).toBe(true);
    try {
      const settled = await waitId('settled', 'run-stubborn');
      expect(settled.stopped).toBe(false);
      expect(settled.error).toContain('still running');
    } finally {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    }
  });

  it('assembles runner SDK options under dontAsk and enforces filesystem hook boundaries', async () => {
    const task = {
      prompt: 'hi',
      model: 'test-model',
      maxTurns: 2,
      maxBudgetUsd: 1,
      userMessageUuid: UUID,
      skills: ['demo-skill'],
      mcpServers: ['root-mcp'],
      subAgents: [{ slug: 'child', servers: ['child-mcp'], skills: [] }],
      extraAllowedTools: ['Read', 'Write', 'Edit'],
    };
    Object.assign(io, { lines: [JSON.stringify(task)], options: undefined, closed: false });
    const events: Array<Record<string, unknown>> = [];
    const outSpy = spyOn(process.stdout, 'write').mockImplementation((c) => {
      events.push(JSON.parse(String(c)) as Record<string, unknown>);
      return true;
    });
    const errSpy = spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await (await import('../src/runner.js')).runRunner();
    } finally {
      outSpy.mockRestore();
      errSpy.mockRestore();
    }

    const opts = io.options;
    expect(opts).toMatchObject({
      settingSources: ['project'],
      permissionMode: 'dontAsk',
      cwd: '/workspace',
      skills: ['demo-skill'],
      settings: { autoMemoryEnabled: true, autoMemoryDirectory: '/mnt/agent-memory' },
    });
    expect(io.closed).toBe(true);
    expect(opts).not.toHaveProperty('canUseTool');
    const want =
      'Read(//mnt/outputs/**),Edit(//mnt/outputs/**),Read(//mnt/inputs/**),Read(//mnt/agent-memory/**),Edit(//mnt/agent-memory/**),mcp__root-mcp__*';
    for (const a of want.split(',')) expect(opts?.allowedTools).toContain(a);
    for (const f of ['Read', 'Write', 'Edit', 'mcp__child-mcp__*']) expect(opts?.allowedTools).not.toContain(f);
    expect(events.at(-1)).toMatchObject({ type: 'run_finished', status: 'succeeded' });

    const evt = (
      tool: string,
      filePath: string,
      cwd: string,
      agent?: { id: string; type: string },
    ): PreToolUseHookInput => ({
      hook_event_name: 'PreToolUse',
      session_id: 's',
      transcript_path: '/tmp/t',
      cwd,
      tool_name: tool,
      tool_use_id: 't',
      tool_input: { file_path: filePath },
      ...(agent ? { agent_id: agent.id, agent_type: agent.type } : {}),
    });
    const sig = { signal: new AbortController().signal };
    const preHooks = (opts?.hooks?.PreToolUse ?? []).filter((e) => !e.matcher).flatMap((e) => e.hooks);
    const res = await Promise.all(preHooks.map((h) => h(evt('Read', '/workspace/.mcp.json', '/workspace'), 't', sig)));
    expect(res).toContainEqual(
      expect.objectContaining({
        hookSpecificOutput: expect.objectContaining({ permissionDecision: 'deny' }),
      }),
    );

    const root = await realpath(await mkdtemp(join(tmpdir(), 'sandbox-boundary-')));
    try {
      const p = (s: string) => join(root, s);
      for (const d of ['memory', 'outputs', 'inputs', 'agent-memory/child', 'agent-memory/sibling'])
        await mkdir(p(d), { recursive: true });
      const files =
        'memory/MEMORY.md,outputs/report.csv,inputs/brief.pdf,agent-memory/child/MEMORY.md,agent-memory/sibling/MEMORY.md,outside.md';
      await Promise.all(files.split(',').map((f) => writeFile(p(f), 'x')));
      await symlink(p('outside.md'), p('memory/link.md'));
      await link(p('outside.md'), p('outputs/hard.csv'));
      const hook = createFileBoundaryHook({
        memoryDir: p('memory'),
        outputsDir: p('outputs'),
        inputsDir: p('inputs'),
        projectMemoryDir: p('agent-memory'),
        subAgentSlugs: new Set(['child']),
      });
      const child = { id: 'a-1', type: 'child' };
      const cases: Array<[string, string, 'allow' | 'deny', { id: string; type: string }?]> = [
        ['Read', p('memory/MEMORY.md'), 'allow'],
        ['Write', p('outputs/report.csv'), 'allow'],
        ['Read', p('inputs/brief.pdf'), 'allow'],
        ['Write', p('inputs/brief.pdf'), 'deny'],
        ['Write', p('memory/notes.txt'), 'deny'],
        ['Read', `${p('memory')}/../outside.md`, 'deny'],
        ['Read', p('memory/link.md'), 'deny'],
        ['Read', p('outputs/hard.csv'), 'deny'],
        ['Glob', p('outputs/report.csv'), 'deny'],
        ['Write', p('agent-memory/child/MEMORY.md'), 'allow', child],
        ['Read', p('agent-memory/sibling/MEMORY.md'), 'deny', child],
        ['Read', p('memory/MEMORY.md'), 'deny', child],
        ['Read', p('outputs/report.csv'), 'deny', child],
      ];
      for (const [tool, path, decision, agent] of cases)
        expect(await hook(evt(tool, path, p('memory'), agent), 't', sig)).toMatchObject({
          hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision },
        });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('reuses persistent runner across turns, restarts on key/env change or cancel, and computes per-turn deltas', async () => {
    const [stdin, stdout] = [new PassThrough(), new PassThrough()];
    const [out, outputs] = [openNdjson(stdout), [] as SupervisorOutput[]];
    open.push({ stdin, done: runSupervisor({ stdin, stdout, runnerPath: fixture, graceMs: 100 }) });
    const send = (f: SupervisorInputFrame) => stdin.write(`${JSON.stringify(f)}\n`);
    const waitFor = async <T extends SupervisorOutput['type']>(
      type: T,
      pred: (o: Extract<SupervisorOutput, { type: T }>) => boolean = () => true,
    ): Promise<Extract<SupervisorOutput, { type: T }>> => {
      for (;;) {
        const line = await Promise.race([out.next(), Bun.sleep(5_000).then(() => null)]);
        if (!line) throw new Error(`timeout for ${type}; saw ${outputs.map((o) => o.type).join(',')}`);
        const o = JSON.parse(line) as SupervisorOutput;
        outputs.push(o);
        if (o.type === type && pred(o as Extract<SupervisorOutput, { type: T }>))
          return o as Extract<SupervisorOutput, { type: T }>;
      }
    };
    const runTurn = async (
      runId: string,
      prompt: string,
      opts: { persistentKey?: string; resumeSessionId?: string; env?: Record<string, string> } = {},
    ) => {
      const task = {
        prompt,
        model: 'm',
        maxTurns: 1,
        maxBudgetUsd: 1,
        userMessageUuid: UUID,
        ...(opts.persistentKey ? { persistentKey: opts.persistentKey } : {}),
        ...(opts.resumeSessionId ? { resumeSessionId: opts.resumeSessionId } : {}),
      };
      send({ type: 'start', runId, task, env: opts.env ?? { TOK: 's1' } });
      await waitFor('started', (o) => o.runId === runId);
      const ev = await waitFor('event', (o) => o.runId === runId && o.event.type === 'text_delta');
      const settled = await waitFor('settled', (o) => o.runId === runId);
      return { text: ev.event.type === 'text_delta' ? ev.event.text : '', settled };
    };

    await waitFor('ready');
    const t1 = await runTurn('p1', 'one', { persistentKey: 'cfg-a' });
    const t2 = await runTurn('p2', 'two', { persistentKey: 'cfg-a', resumeSessionId: 'session-cfg-a' });
    const t3 = await runTurn('p3', 'three', { persistentKey: 'cfg-a', resumeSessionId: 'session-cfg-a' });
    const pid1 = t1.text.split(':')[1];
    expect(t2.text).toBe(`warm:${pid1}:two:`);
    expect(t3.text).toBe(`warm:${pid1}:three:`);
    expect(t1.settled.stopped).toBe(true);
    expect(t2.settled.stopped).toBe(true);
    expect(t3.settled.stopped).toBe(true);

    const t4 = await runTurn('p4', 'four', { persistentKey: 'cfg-b', resumeSessionId: 'session-cfg-a' });
    const pid4 = t4.text.split(':')[1];
    expect(pid4).not.toBe(pid1);

    const t5 = await runTurn('p5', 'five', { persistentKey: 'cfg-b', env: { TOK: 's2' } });
    const pid5 = t5.text.split(':')[1];
    expect(pid5).not.toBe(pid4);

    send({
      type: 'start',
      runId: 'p6',
      task: {
        prompt: 'hang-turn',
        model: 'm',
        maxTurns: 1,
        maxBudgetUsd: 1,
        userMessageUuid: UUID,
        persistentKey: 'cfg-b',
      },
      env: { TOK: 's2' },
    });
    await waitFor('started', (o) => o.runId === 'p6');
    const ev6 = await waitFor('event', (o) => o.runId === 'p6' && o.event.type === 'text_delta');
    const pid6 = ev6.event.type === 'text_delta' ? ev6.event.text.split(':')[1] : '';
    expect(pid6).toBe(pid5);
    send({ type: 'cancel', runId: 'p6' });
    expect(await waitFor('settled', (o) => o.runId === 'p6')).toMatchObject({ stopped: true });

    const t7 = await runTurn('p7', 'seven', { persistentKey: 'cfg-b' });
    expect(t7.text.split(':')[1]).not.toBe(pid5);

    const qIn: Array<string | null> = [
      JSON.stringify({
        prompt: 'first',
        model: 'test-model',
        maxTurns: 2,
        maxBudgetUsd: 1,
        userMessageUuid: UUID,
        persistentKey: 'k1',
      }),
    ];
    let qWait: ((v: string | null) => void) | undefined;
    const pushLine = (l: string | null) => {
      if (qWait) {
        const r = qWait;
        qWait = undefined;
        r(l);
      } else qIn.push(l);
    };
    const nextLine = () =>
      qIn.length ? Promise.resolve(qIn.shift()!) : new Promise<string | null>((r) => (qWait = r));
    const seenPrompts: string[] = [];
    Object.assign(io, {
      lines: [],
      nextLine,
      closed: false,
      queryImpl: ({ prompt }: { prompt: string | AsyncIterable<SDKUserMessage> }) => {
        const gen = (async function* () {
          if (typeof prompt === 'string') return;
          let turn = 0;
          for await (const msg of prompt) {
            turn += 1;
            const content = msg.message.content;
            seenPrompts.push(typeof content === 'string' ? content : JSON.stringify(content));
            yield {
              type: 'system',
              subtype: 'init',
              session_id: 's-warm',
              mcp_servers: [],
              plugins: [],
            } as unknown as SDKMessage;
            yield {
              type: 'assistant',
              parent_tool_use_id: null,
              uuid: UUID,
              message: { content: [{ type: 'text', text: `reply-${turn}` }] },
            } as unknown as SDKMessage;
            yield {
              type: 'result',
              subtype: 'success',
              is_error: false,
              total_cost_usd: 0.05 * turn,
              num_turns: 1,
              session_id: 's-warm',
              modelUsage: { m: { inputTokens: 100 * turn, outputTokens: 20 * turn } },
            } as unknown as SDKMessage;
          }
        })();
        return Object.assign(gen, { close: () => (io.closed = true) });
      },
    });
    const outFrames: Array<Record<string, unknown>> = [];
    const outSpy = spyOn(process.stdout, 'write').mockImplementation((c) => {
      const parsed = JSON.parse(String(c)) as Record<string, unknown>;
      outFrames.push(parsed);
      if (parsed.type === 'turn_idle' && seenPrompts.length === 1) {
        pushLine(JSON.stringify({ type: 'next_turn', runId: 'r2', prompt: 'second', userMessageUuid: UUID2 }));
      } else if (parsed.type === 'turn_idle' && seenPrompts.length === 2) {
        pushLine(null);
      }
      return true;
    });
    const errSpy = spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await (await import('../src/runner.js')).runRunner();
    } finally {
      outSpy.mockRestore();
      errSpy.mockRestore();
      io.nextLine = undefined;
      io.queryImpl = undefined;
    }
    expect(seenPrompts).toEqual(['first', 'second']);
    const finished = outFrames.filter((f) => f.type === 'run_finished');
    expect(finished).toHaveLength(2);
    expect(finished[0]).toMatchObject({ status: 'succeeded', costUsd: 0.05, inputTokens: 100, outputTokens: 20 });
    expect(finished[1]?.costUsd).toBeCloseTo(0.05, 8);
    expect(finished[1]).toMatchObject({ status: 'succeeded', inputTokens: 100, outputTokens: 20 });
    expect(outFrames.filter((f) => f.type === 'turn_idle')).toHaveLength(2);
  });
});
