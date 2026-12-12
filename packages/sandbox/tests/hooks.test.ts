import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as S from '@agentport/shared';

import { buildSandboxHooks } from '../src/hooks.js';

const BASE_UUID = '00000000-0000-4000-8000-000000000001';

function makeTask(overrides: Partial<S.SandboxTaskInput> = {}): S.SandboxTask {
  return S.sandboxTaskSchema.parse({
    prompt: 'hello',
    model: 'claude-sonnet-5-5',
    maxTurns: 10,
    maxBudgetUsd: 2,
    userMessageUuid: BASE_UUID,
    mcpServers: ['docs'],
    skills: ['summarize'],
    subAgents: [{ slug: 'researcher', servers: ['docs'], skills: ['research-skill'] }],
    ...overrides,
  });
}

function preToolInput(
  toolName: string,
  toolInput: Record<string, unknown>,
  extra: { agent_id?: string; agent_type?: string } = {},
) {
  return {
    hook_event_name: 'PreToolUse' as const,
    session_id: 'sess-1',
    transcript_path: '/tmp/transcript.jsonl',
    cwd: S.WORKSPACE_CONTAINER_DIR,
    tool_name: toolName,
    tool_input: toolInput,
    tool_use_id: 'tu-1',
    ...extra,
  };
}

function decisionOf(out: unknown): { decision?: string; reason?: string } {
  if (typeof out !== 'object' || out === null || !('hookSpecificOutput' in out)) return {};
  const specific = (out as { hookSpecificOutput?: Record<string, unknown> }).hookSpecificOutput;
  if (!specific) return {};
  return {
    ...(typeof specific.permissionDecision === 'string' ? { decision: specific.permissionDecision } : {}),
    ...(typeof specific.permissionDecisionReason === 'string' ? { reason: specific.permissionDecisionReason } : {}),
  };
}

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

afterEach(async () => {
  while (servers.length) await servers.pop()?.stop(true);
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('subAgentBoundaryHook', () => {
  test('enforces bound MCP servers and skills for registered subagents', async () => {
    const task = makeTask({
      mcpServers: ['docs', 'admin'],
      skills: ['summarize'],
      subAgents: [{ slug: 'researcher', servers: ['docs'], skills: ['research-skill'] }],
    });
    const ac = new AbortController();
    const hooks = buildSandboxHooks(task, ['plugin_p_srv'], ['p:pskill'], false, ac.signal, () => {});
    const subHook = hooks.PreToolUse[0]!.hooks[1]!;
    const opts = { signal: ac.signal };
    const subCtx = { agent_id: 'sub-1', agent_type: 'researcher' };

    expect(
      decisionOf(await subHook(preToolInput('mcp__docs__search', { q: 'hi' }, subCtx), undefined, opts)).decision,
    ).toBe('allow');
    expect(decisionOf(await subHook(preToolInput('mcp__admin__delete', {}, subCtx), undefined, opts)).decision).toBe(
      'deny',
    );
    expect(decisionOf(await subHook(preToolInput('mcp__unknown__ping', {}, subCtx), undefined, opts)).decision).toBe(
      'deny',
    );
    expect(
      decisionOf(await subHook(preToolInput('Skill', { skill: 'research-skill' }, subCtx), undefined, opts)).decision,
    ).toBe('allow');
    expect(
      decisionOf(await subHook(preToolInput('Skill', { skill: 'summarize' }, subCtx), undefined, opts)).decision,
    ).toBe('deny');
    expect(
      decisionOf(await subHook(preToolInput('Skill', { skill: 'p:pskill' }, subCtx), undefined, opts)).decision,
    ).toBe('deny');
    expect(decisionOf(await subHook(preToolInput('Skill', {}, subCtx), undefined, opts)).decision).toBe('deny');
    expect(await subHook(preToolInput('Bash', { command: 'ls' }, subCtx), undefined, opts)).toEqual({});
  });

  test('fails closed when unregistered subagent calls MCP or Skill tools', async () => {
    const task = makeTask({
      mcpServers: ['docs'],
      skills: ['summarize'],
      subAgents: [{ slug: 'researcher', servers: ['docs'], skills: ['research-skill'] }],
    });
    const ac = new AbortController();
    const hooks = buildSandboxHooks(task, ['plugin_p_srv'], ['p:pskill'], false, ac.signal, () => {});
    const [fileHook, subHook] = hooks.PreToolUse[0]!.hooks as [
      (typeof hooks.PreToolUse)[0]['hooks'][number],
      (typeof hooks.PreToolUse)[0]['hooks'][number],
    ];
    const opts = { signal: ac.signal };

    for (const ctx of [{ agent_id: 'sub-2', agent_type: 'general-purpose' }, { agent_id: 'sub-3' }]) {
      const mcpBound = decisionOf(await subHook(preToolInput('mcp__docs__search', {}, ctx), undefined, opts));
      expect(mcpBound.decision).toBe('deny');
      expect(mcpBound.reason).toContain('unregistered sub-agents');

      const mcpUnknown = decisionOf(await subHook(preToolInput('mcp__other__tool', {}, ctx), undefined, opts));
      expect(mcpUnknown.decision).toBe('deny');

      const skillBound = decisionOf(await subHook(preToolInput('Skill', { skill: 'summarize' }, ctx), undefined, opts));
      expect(skillBound.decision).toBe('deny');
      expect(skillBound.reason).toContain('Unregistered sub-agents');

      const skillPlugin = decisionOf(await subHook(preToolInput('Skill', { skill: 'p:pskill' }, ctx), undefined, opts));
      expect(skillPlugin.decision).toBe('deny');

      const skillEmpty = decisionOf(await subHook(preToolInput('Skill', {}, ctx), undefined, opts));
      expect(skillEmpty.decision).toBe('deny');

      // Built-in non-file tools fall through subAgentBoundaryHook; file tools stay governed by fileBoundaryHook.
      expect(await subHook(preToolInput('Bash', { command: 'echo ok' }, ctx), undefined, opts)).toEqual({});
      expect(
        decisionOf(await fileHook(preToolInput('Read', { file_path: '/workspace/CLAUDE.md' }, ctx), undefined, opts))
          .decision,
      ).toBe('deny');
    }
  });

  test('allows parent skills and MCP servers on main thread even when agent_type is set', async () => {
    const task = makeTask({
      mcpServers: ['docs'],
      skills: ['summarize'],
      subAgents: [{ slug: 'child', servers: ['child-only'], skills: ['child-skill'] }],
    });
    const ac = new AbortController();
    const hooks = buildSandboxHooks(task, ['plugin_p_srv'], ['p:pskill'], false, ac.signal, () => {});
    const subHook = hooks.PreToolUse[0]!.hooks[1]!;
    const opts = { signal: ac.signal };
    const mainCtx = { agent_type: 'primary-agent' };

    expect(decisionOf(await subHook(preToolInput('mcp__docs__search', {}, mainCtx), undefined, opts)).decision).toBe(
      'allow',
    );
    expect(decisionOf(await subHook(preToolInput('mcp__child-only__run', {}, mainCtx), undefined, opts)).decision).toBe(
      'deny',
    );
    expect(
      decisionOf(await subHook(preToolInput('Skill', { skill: 'p:pskill' }, mainCtx), undefined, opts)).decision,
    ).toBe('allow');
    expect(
      decisionOf(await subHook(preToolInput('Skill', { skill: 'child-skill' }, mainCtx), undefined, opts)).decision,
    ).toBe('deny');
  });
});

describe('approvalHook', () => {
  function setupApprovalEnv(handler: (req: Request) => Response | Promise<Response>) {
    const dir = mkdtempSync(join(tmpdir(), 'sandbox-hooks-test-'));
    tempDirs.push(dir);
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: handler,
    });
    servers.push(server);

    const serverName = 'payments';
    const serverId = 'srv_1';
    const mcpPath = join(dir, '.mcp.json');
    writeFileSync(
      mcpPath,
      JSON.stringify({
        mcpServers: {
          [serverName]: {
            type: 'http',
            url: `http://127.0.0.1:${server.port}${S.mcpEndpointPath(serverId)}`,
            headers: {
              authorization: 'Bearer tok-123',
              [S.APPROVAL_RUN_ID_HEADER]: 'run_1',
            },
          },
        },
      }),
    );

    const task = makeTask({
      mcpServers: [serverName],
      mcpServerIds: { [serverName]: serverId },
      mcpApprovalTools: [{ server: serverName, tool: 'charge' }],
    });
    const ac = new AbortController();
    const hooks = buildSandboxHooks(task, [], [], false, ac.signal, () => {}, undefined, {
      mcpConfigPath: mcpPath,
      approvalBackoffMs: 5,
    });
    const approvalHook = hooks.PreToolUse[1]!.hooks[0]!;
    return {
      call: () =>
        approvalHook(preToolInput(`mcp__${serverName}__charge`, { amount: 100 }), undefined, { signal: ac.signal }),
      mcpPath,
    };
  }

  test('handles missing and malformed .mcp.json gracefully without throwing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sandbox-hooks-missing-'));
    tempDirs.push(dir);
    const missingPath = join(dir, '.mcp.json');
    const task = makeTask({
      mcpServers: ['payments'],
      mcpServerIds: { payments: 'srv_1' },
      mcpApprovalTools: [{ server: 'payments', tool: 'charge' }],
    });
    const ac = new AbortController();
    const hooks = buildSandboxHooks(task, [], [], false, ac.signal, () => {}, undefined, {
      mcpConfigPath: missingPath,
      approvalBackoffMs: 5,
    });
    const approvalHook = hooks.PreToolUse[1]!.hooks[0]!;

    const missingOut = decisionOf(
      await approvalHook(preToolInput('mcp__payments__charge', {}), undefined, { signal: ac.signal }),
    );
    expect(missingOut.decision).toBe('deny');
    expect(missingOut.reason).toContain('无法读取平台工具审批连接');

    writeFileSync(missingPath, '{not-valid-json');
    const malformedOut = decisionOf(
      await approvalHook(preToolInput('mcp__payments__charge', {}), undefined, { signal: ac.signal }),
    );
    expect(malformedOut.decision).toBe('deny');
    expect(malformedOut.reason).toContain('无法读取平台工具审批连接');
  });

  test('trips circuit breaker after 3 consecutive 5xx responses', async () => {
    let count = 0;
    const { call } = setupApprovalEnv(() => {
      count += 1;
      return new Response('upstream error', { status: 503 });
    });

    const out = decisionOf(await call());
    expect(count).toBe(3);
    expect(out.decision).toBe('deny');
    expect(out.reason).toContain('服务不可达');
  });

  test('trips circuit breaker after 3 consecutive malformed 200 responses', async () => {
    let count = 0;
    const { call } = setupApprovalEnv(() => {
      count += 1;
      return count === 1
        ? new Response('not-json', { status: 200 })
        : Response.json({ invalid: 'shape' }, { status: 200 });
    });

    const out = decisionOf(await call());
    expect(count).toBe(3);
    expect(out.decision).toBe('deny');
    expect(out.reason).toContain('服务不可达');
  });

  test('resets failure count only after a valid non-5xx response parses', async () => {
    let step = 0;
    const { call } = setupApprovalEnv(() => {
      step += 1;
      if (step === 1 || step === 2) return new Response('err', { status: 500 });
      if (step === 3) return Response.json({ status: 'pending', approvalId: 'ap-1', expiresAt: null });
      if (step === 4 || step === 5) return new Response('err', { status: 502 });
      return Response.json({ status: 'approved', approvalId: 'ap-1', expiresAt: null });
    });

    const out = await call();
    expect(step).toBe(6);
    expect(out).toEqual({});
  });
});
