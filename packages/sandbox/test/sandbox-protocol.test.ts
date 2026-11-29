import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import type { SupervisorInputFrame, SupervisorOutput } from '@agentport/shared';
import type { Options, PreToolUseHookInput } from '@anthropic-ai/claude-agent-sdk';
import { createFileBoundaryHook } from '../src/memory-permissions.js';
import { runSupervisor } from '../src/session-supervisor.js';

const fixture = Bun.fileURLToPath(new URL('./fixtures/session-child.mjs', import.meta.url));
const USER_UUID = '11111111-2222-4333-8444-555555555555';
const GRACE_MS = 100;

const runnerIo: {
  lines: string[];
  options: Options | undefined;
  closed: boolean;
  reset(lines: string[]): void;
} = {
  lines: [],
  options: undefined,
  closed: false,
  reset(lines: string[]) {
    this.lines = lines;
    this.options = undefined;
    this.closed = false;
  },
};

mock.module('../src/stdin-lines.js', () => ({
  createStdinLines: () => ({
    next: async () => runnerIo.lines.shift() ?? null,
    close() {},
  }),
}));

mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  forkSession: async () => ({ sessionId: 'forked-session' }),
  query: ({ options }: { options: Options }) => {
    runnerIo.options = options;
    const stream = (async function* () {
      yield {
        type: 'system',
        subtype: 'init',
        session_id: 'session-init',
        mcp_servers: [],
        plugins: [],
      };
      yield {
        type: 'assistant',
        parent_tool_use_id: null,
        uuid: '33333333-4444-4555-8666-777777777777',
        message: { content: [{ type: 'text', text: 'ok' }] },
      };
      yield {
        type: 'result',
        subtype: 'success',
        is_error: false,
        total_cost_usd: 0.01,
        num_turns: 1,
        session_id: 'session-1',
        modelUsage: { model: { inputTokens: 2, outputTokens: 3 } },
      };
    })();
    return Object.assign(stream, {
      close: () => {
        runnerIo.closed = true;
      },
    });
  },
}));

class OutputSink extends Writable {
  readonly outputs: SupervisorOutput[] = [];
  private cursor = 0;
  private readonly waiters: Array<{
    predicate: (output: SupervisorOutput) => boolean;
    resolve: (output: SupervisorOutput) => void;
    timer: NodeJS.Timeout;
  }> = [];

  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    for (const line of chunk.toString('utf8').split('\n')) {
      if (line.trim().length === 0) continue;
      const output = JSON.parse(line) as SupervisorOutput;
      this.outputs.push(output);
      for (const [index, waiter] of this.waiters.entries()) {
        if (!waiter.predicate(output)) continue;
        this.waiters.splice(index, 1);
        clearTimeout(waiter.timer);
        this.cursor = this.outputs.length;
        waiter.resolve(output);
        break;
      }
    }
    callback();
  }

  waitFor<T extends SupervisorOutput['type']>(
    type: T,
    predicate: (output: Extract<SupervisorOutput, { type: T }>) => boolean = () => true,
    timeoutMs = 5_000,
  ): Promise<Extract<SupervisorOutput, { type: T }>> {
    for (let index = this.cursor; index < this.outputs.length; index += 1) {
      const output = this.outputs[index];
      if (output?.type !== type) continue;
      const typed = output as Extract<SupervisorOutput, { type: T }>;
      if (!predicate(typed)) continue;
      this.cursor = index + 1;
      return Promise.resolve(typed);
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((waiter) => waiter.timer === timer);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(
          new Error(
            `timed out waiting for ${type}; saw ${this.outputs.map((output) => output.type).join(', ')}`,
          ),
        );
      }, timeoutMs);
      this.waiters.push({
        predicate: (output) =>
          output.type === type && predicate(output as Extract<SupervisorOutput, { type: T }>),
        resolve: (output) => resolve(output as Extract<SupervisorOutput, { type: T }>),
        timer,
      });
    });
  }
}

interface Harness {
  stdin: PassThrough;
  sink: OutputSink;
  done: Promise<void>;
}

const openHarnesses: Harness[] = [];

function createHarness(): Harness {
  const stdin = new PassThrough();
  const sink = new OutputSink();
  const done = runSupervisor({ stdin, stdout: sink, runnerPath: fixture, graceMs: GRACE_MS });
  const entry = { stdin, sink, done };
  openHarnesses.push(entry);
  return entry;
}

function sendFrame(stdin: PassThrough, frame: SupervisorInputFrame): void {
  stdin.write(`${JSON.stringify(frame)}\n`);
}

function startFrame(
  runId: string,
  prompt: string,
  env: Record<string, string> = {},
): SupervisorInputFrame {
  return {
    type: 'start',
    runId,
    task: {
      prompt,
      model: 'test-model',
      maxTurns: 1,
      maxBudgetUsd: 1,
      userMessageUuid: USER_UUID,
    },
    env,
  };
}

afterEach(async () => {
  for (const entry of openHarnesses.splice(0)) {
    entry.stdin.end();
    await Promise.race([entry.done, Bun.sleep(3_000)]).catch(() => undefined);
  }
});

describe('sandbox supervisor and runner protocol', () => {
  it('enforces the ready -> start -> started -> settled handshake and single-active-run lock', async () => {
    const { stdin, sink } = createHarness();
    await sink.waitFor('ready');

    sendFrame(stdin, startFrame('run-a', 'hang-a', { RUN_MARKER: 'A' }));
    await sink.waitFor('started', (output) => output.runId === 'run-a');
    const firstEvent = await sink.waitFor(
      'event',
      (output) => output.runId === 'run-a' && output.event.type === 'text_delta',
    );
    expect(firstEvent.event).toMatchObject({ type: 'text_delta', text: 'run:hang-a:A' });

    sendFrame(stdin, startFrame('run-b', 'plain-b', { RUN_MARKER: 'B' }));
    expect(await sink.waitFor('rejected', (output) => output.runId === 'run-b')).toMatchObject({
      code: 'BUSY',
    });

    sendFrame(stdin, { type: 'cancel', runId: 'run-unknown' });
    expect(
      await sink.waitFor('rejected', (output) => output.runId === 'run-unknown'),
    ).toMatchObject({ code: 'NOT_ACTIVE' });

    sendFrame(stdin, { type: 'cancel', runId: 'run-a' });
    expect(await sink.waitFor('settled', (output) => output.runId === 'run-a')).toMatchObject({
      stopped: true,
    });

    sendFrame(stdin, startFrame('run-b', 'plain-b', { RUN_MARKER: 'B' }));
    await sink.waitFor('started', (output) => output.runId === 'run-b');
    const secondEvent = await sink.waitFor(
      'event',
      (output) => output.runId === 'run-b' && output.event.type === 'text_delta',
    );
    expect(secondEvent.event).toMatchObject({ type: 'text_delta', text: 'run:plain-b:B' });
    expect(await sink.waitFor('settled', (output) => output.runId === 'run-b')).toMatchObject({
      stopped: true,
      code: 0,
      signal: null,
    });
  });

  it('converges cancellation and process-group teardown, reporting stopped: false when unconfirmed', async () => {
    const { stdin, sink } = createHarness();
    await sink.waitFor('ready');

    sendFrame(stdin, startFrame('run-cancel', 'hang-c', { RUN_MARKER: 'C' }));
    await sink.waitFor('started', (output) => output.runId === 'run-cancel');
    await sink.waitFor('event', (output) => output.runId === 'run-cancel');

    sendFrame(stdin, { type: 'cancel', runId: 'run-cancel' });
    sendFrame(stdin, { type: 'cancel', runId: 'run-cancel' });
    expect(await sink.waitFor('settled', (output) => output.runId === 'run-cancel')).toMatchObject({
      stopped: true,
    });
    expect(
      sink.outputs.some(
        (output) =>
          output.type === 'event' &&
          output.runId === 'run-cancel' &&
          output.event.type === 'run_finished' &&
          output.event.status === 'cancelled',
      ),
    ).toBe(true);

    sendFrame(stdin, startFrame('run-linger', 'linger-l'));
    await sink.waitFor('started', (output) => output.runId === 'run-linger');
    expect(await sink.waitFor('settled', (output) => output.runId === 'run-linger')).toMatchObject({
      stopped: true,
    });

    sendFrame(stdin, startFrame('run-stubborn', 'stubborn-s'));
    await sink.waitFor('started', (output) => output.runId === 'run-stubborn');
    const stderr = await sink.waitFor(
      'stderr',
      (output) => output.runId === 'run-stubborn' && output.text.includes('grandchild-pid:'),
    );
    const pid = Number(/grandchild-pid:(\d+)/.exec(stderr.text)?.[1]);
    expect(Number.isFinite(pid)).toBe(true);

    try {
      const settled = await sink.waitFor('settled', (output) => output.runId === 'run-stubborn');
      expect(settled.stopped).toBe(false);
      expect(settled.error).toContain('still running');
    } finally {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    }
  });

  it('assembles runner SDK options under dontAsk and enforces filesystem hook boundaries', async () => {
    runnerIo.reset([
      JSON.stringify({
        prompt: 'hi',
        model: 'test-model',
        maxTurns: 2,
        maxBudgetUsd: 1,
        userMessageUuid: USER_UUID,
        skills: ['demo-skill'],
        mcpServers: ['root-mcp'],
        subAgents: [{ slug: 'child', servers: ['child-mcp'], skills: [] }],
        extraAllowedTools: ['Read', 'Write', 'Edit'],
      }),
    ]);

    const events: Array<Record<string, unknown>> = [];
    const stdoutSpy = spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      events.push(JSON.parse(String(chunk)) as Record<string, unknown>);
      return true;
    });
    const stderrSpy = spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const { runRunner } = await import('../src/runner.js');
      await runRunner();
    } finally {
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
    }

    const options = runnerIo.options;
    expect(options).toBeDefined();
    expect(runnerIo.closed).toBe(true);
    expect(options?.settingSources).toEqual(['project']);
    expect(options?.permissionMode).toBe('dontAsk');
    expect(options).not.toHaveProperty('canUseTool');
    expect(options?.cwd).toBe('/workspace');
    expect(options?.skills).toEqual(['demo-skill']);
    expect(options?.settings).toMatchObject({
      autoMemoryEnabled: true,
      autoMemoryDirectory: '/mnt/agent-memory',
    });
    expect(options?.allowedTools).toEqual(
      expect.arrayContaining([
        'Read(//mnt/outputs/**)',
        'Edit(//mnt/outputs/**)',
        'Read(//mnt/inputs/**)',
        'Read(//mnt/agent-memory/**)',
        'Edit(//mnt/agent-memory/**)',
        'mcp__root-mcp__*',
      ]),
    );
    expect(options?.allowedTools).not.toContain('Read');
    expect(options?.allowedTools).not.toContain('Write');
    expect(options?.allowedTools).not.toContain('Edit');
    expect(options?.allowedTools).not.toContain('mcp__child-mcp__*');
    expect(events.at(-1)).toMatchObject({ type: 'run_finished', status: 'succeeded' });

    const preToolHooks = (options?.hooks?.PreToolUse ?? [])
      .filter((entry) => entry.matcher === undefined)
      .flatMap((entry) => entry.hooks);
    const runnerDecisions = await Promise.all(
      preToolHooks.map((hook) =>
        hook(
          {
            hook_event_name: 'PreToolUse',
            session_id: 's',
            transcript_path: '/tmp/t',
            cwd: '/workspace',
            tool_name: 'Read',
            tool_use_id: 't',
            tool_input: { file_path: '/workspace/.mcp.json' },
          },
          't',
          { signal: new AbortController().signal },
        ),
      ),
    );
    expect(runnerDecisions).toContainEqual(
      expect.objectContaining({
        hookSpecificOutput: expect.objectContaining({ permissionDecision: 'deny' }),
      }),
    );

    const root = await realpath(await mkdtemp(join(tmpdir(), 'sandbox-boundary-')));
    try {
      const memory = join(root, 'memory');
      const outputs = join(root, 'outputs');
      const inputs = join(root, 'inputs');
      const projectMemory = join(root, 'agent-memory');
      await mkdir(memory);
      await mkdir(outputs);
      await mkdir(inputs);
      await mkdir(join(projectMemory, 'child'), { recursive: true });
      await mkdir(join(projectMemory, 'sibling'), { recursive: true });
      await writeFile(join(memory, 'MEMORY.md'), '# memory');
      await writeFile(join(outputs, 'report.csv'), 'a,b');
      await writeFile(join(inputs, 'brief.pdf'), 'pdf');
      await writeFile(join(projectMemory, 'child', 'MEMORY.md'), '# child');
      await writeFile(join(projectMemory, 'sibling', 'MEMORY.md'), '# sibling');
      await writeFile(join(root, 'outside.md'), 'secret');
      await symlink(join(root, 'outside.md'), join(memory, 'link.md'));
      await link(join(root, 'outside.md'), join(outputs, 'hard.csv'));

      const hook = createFileBoundaryHook({
        memoryDir: memory,
        outputsDir: outputs,
        inputsDir: inputs,
        projectMemoryDir: projectMemory,
        subAgentSlugs: new Set(['child']),
      });

      const check = (tool: string, filePath: string, agent?: { id: string; type: string }) => {
        const event: PreToolUseHookInput = {
          hook_event_name: 'PreToolUse',
          session_id: 's',
          transcript_path: '/tmp/t',
          cwd: memory,
          tool_name: tool,
          tool_input: { file_path: filePath },
          tool_use_id: 't',
          ...(agent === undefined ? {} : { agent_id: agent.id, agent_type: agent.type }),
        };
        return hook(event, 't', { signal: new AbortController().signal });
      };

      const allow = {
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' },
      };
      const deny = {
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' },
      };

      expect(await check('Read', join(memory, 'MEMORY.md'))).toMatchObject(allow);
      expect(await check('Write', join(outputs, 'report.csv'))).toMatchObject(allow);
      expect(await check('Read', join(inputs, 'brief.pdf'))).toMatchObject(allow);
      expect(await check('Write', join(inputs, 'brief.pdf'))).toMatchObject(deny);
      expect(await check('Write', join(memory, 'notes.txt'))).toMatchObject(deny);
      expect(await check('Read', `${memory}/../outside.md`)).toMatchObject(deny);
      expect(await check('Read', join(memory, 'link.md'))).toMatchObject(deny);
      expect(await check('Read', join(outputs, 'hard.csv'))).toMatchObject(deny);
      expect(await check('Glob', join(outputs, 'report.csv'))).toMatchObject(deny);

      const childAgent = { id: 'a-1', type: 'child' };
      expect(
        await check('Write', join(projectMemory, 'child', 'MEMORY.md'), childAgent),
      ).toMatchObject(allow);
      expect(
        await check('Read', join(projectMemory, 'sibling', 'MEMORY.md'), childAgent),
      ).toMatchObject(deny);
      expect(await check('Read', join(memory, 'MEMORY.md'), childAgent)).toMatchObject(deny);
      expect(await check('Read', join(outputs, 'report.csv'), childAgent)).toMatchObject(deny);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
