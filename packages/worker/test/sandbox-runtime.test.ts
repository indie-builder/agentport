import { describe, expect, it } from 'bun:test';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import * as S from '@agentport/shared';
import pino from 'pino';

import { createSandboxEnvFactory } from '../src/handlers.js';
import { startModelProxy } from '../src/model-proxy.js';
import { DockerSandboxProvider, type Sandbox, type SandboxChild, type SandboxProvider } from '../src/sandbox/docker.js';
import { SessionSandboxes } from '../src/sandbox/sessions.js';

const logger = pino({ level: 'silent' });
const enc = new TextEncoder();

function makeFakeProc(opts: {
  stdoutChunks?: string[];
  stderrChunks?: string[];
  exitCode?: number;
  delayMs?: number;
  onWrite?: (data: string) => void;
}) {
  const stdinWrites: string[] = [];
  let killed: NodeJS.Signals | number | undefined;
  const exitedP = Promise.withResolvers<number>();
  let exitCode: number | null = null;
  const stdout = new ReadableStream<Uint8Array>({
    start(ctrl) {
      setTimeout(() => {
        for (const s of opts.stdoutChunks ?? []) ctrl.enqueue(enc.encode(s));
        ctrl.close();
      }, opts.delayMs ?? 0);
    },
  });
  const stderr = new ReadableStream<Uint8Array>({
    start(ctrl) {
      setTimeout(() => {
        for (const s of opts.stderrChunks ?? []) ctrl.enqueue(enc.encode(s));
        ctrl.close();
      }, opts.delayMs ?? 0);
    },
  });
  setTimeout(
    () => {
      exitCode = opts.exitCode ?? 0;
      exitedP.resolve(exitCode);
    },
    (opts.delayMs ?? 0) + 1,
  );

  const child: SandboxChild = {
    stdin: {
      write(data) {
        const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
        stdinWrites.push(text);
        opts.onWrite?.(text);
        return text.length;
      },
    },
    stdout,
    stderr,
    exited: exitedP.promise,
    get exitCode() {
      return exitCode;
    },
    get signalCode() {
      return null;
    },
    kill(sig) {
      killed = sig ?? 'SIGTERM';
    },
  };
  return { child, stdinWrites, getKilled: () => killed };
}

describe('worker sandbox runtime optimizations', () => {
  it('carries CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC in sandbox runtime env', () => {
    expect(S.SANDBOX_RUNTIME_ENV.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe('1');
    const env = createSandboxEnvFactory(
      { SANDBOX_EGRESS: 'open' },
      { url: 'http://host.docker.internal:3426', issueToken: (id) => `tok-${id}` },
    )('http://api', 'run_1');
    expect(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe('1');
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe('tok-run_1');

    const sesEnv = createSandboxEnvFactory(
      { SANDBOX_EGRESS: 'open' },
      { url: 'http://host.docker.internal:3426', issueToken: () => 'should-not-use' },
    )('http://api', 'run_1', 'stok_abc');
    expect(sesEnv.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe('1');
    expect(sesEnv.ANTHROPIC_AUTH_TOKEN).toBe('stok_abc');
  });

  it('binds and unbinds session tokens dynamically in model-proxy without DB lookup', async () => {
    const seenAuth: Array<{ runId: string; conversationId?: string; agentId?: string }> = [];
    let resolveRunCalls = 0;
    const upstream = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => Response.json({ id: 'msg_1', type: 'message' }),
    });
    const proxy = await startModelProxy({
      logger,
      upstreamBaseUrl: `http://127.0.0.1:${upstream.port}`,
      apiKey: 'sk-upstream-secret',
      resolveRun: async (t) => {
        resolveRunCalls += 1;
        return t === 'run_per' ? { runId: 'run_per' } : null;
      },
      checkOutbound: async ({ runId, agentId, body }) => {
        seenAuth.push({ runId, ...(agentId ? { agentId } : {}) });
        return { blocked: false, body };
      },
    });
    if (!proxy) throw new Error('proxy failed to start');

    const post = async (token: string) => {
      const res = await fetch(`${proxy.localUrl}/v1/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'claude-test' }),
      });
      await res.text();
      return res.status;
    };

    try {
      const stok = 'stok_session_1';
      proxy.bindSessionRun(stok, { runId: 'run_1', conversationId: 'conv_1', agentId: 'agt_1' });
      expect(await post(stok)).toBe(200);
      expect(seenAuth.at(-1)).toEqual({ runId: 'run_1', agentId: 'agt_1' });
      expect(resolveRunCalls).toBe(0);

      // 错误 runId 的解绑不得误清当前绑定。
      proxy.unbindSessionRun(stok, 'run_other');
      expect(await post(stok)).toBe(200);

      // 空闲解绑后严格返回 401 且不触发 DB resolveRun。
      proxy.unbindSessionRun(stok, 'run_1');
      expect(await post(stok)).toBe(401);
      expect(resolveRunCalls).toBe(0);

      // 下一轮绑定到新 runId 恢复 200 并归属到 run_2。
      proxy.bindSessionRun(stok, { runId: 'run_2', conversationId: 'conv_1', agentId: 'agt_1' });
      expect(await post(stok)).toBe(200);
      expect(seenAuth.at(-1)).toEqual({ runId: 'run_2', agentId: 'agt_1' });
      expect(resolveRunCalls).toBe(0);

      proxy.revokeSessionToken(stok);
      expect(await post(stok)).toBe(401);

      proxy.issueToken('run_per');
      expect(await post('run_per')).toBe(200);
      expect(resolveRunCalls).toBe(2);
    } finally {
      await proxy.close();
      await upstream.stop(true);
    }
  });

  it('uses single-command docker run, caches verified images, and invalidates/retries missing tag cache', async () => {
    const cmdCalls: string[][] = [];
    const spawnCalls: string[][] = [];
    let tagInspectMissing = false;
    let spawnAttempt = 0;

    const provider = new DockerSandboxProvider({
      memory: '1g',
      cpus: 1,
      pids: 128,
      egress: 'open',
      runCmd: async ({ args }) => {
        cmdCalls.push(args);
        if (args[0] === 'image' && args[1] === 'inspect') {
          if (tagInspectMissing) return { code: 1, aborted: false, stdout: '', stderr: 'No such image' };
          return { code: 0, aborted: false, stdout: 'sha256:aaa', stderr: '' };
        }
        if (args[0] === 'pull') {
          tagInspectMissing = false;
          return { code: 0, aborted: false, stdout: 'Pulled', stderr: '' };
        }
        return { code: 0, aborted: false, stdout: '', stderr: '' };
      },
      spawnRun: (args) => {
        spawnCalls.push(args);
        spawnAttempt += 1;
        if (spawnAttempt === 4) {
          return makeFakeProc({
            exitCode: 125,
            stderrChunks: ['docker: Error response from daemon: No such image: agentport/sandbox:dev\n'],
          }).child;
        }
        if (spawnAttempt === 6) {
          return makeFakeProc({
            exitCode: 125,
            stderrChunks: ["Unable to find image 'agentport/sandbox:dev' locally\n"],
          }).child;
        }
        return makeFakeProc({
          stdoutChunks: ['{"type":"ready"}\n'],
          stderrChunks: [],
          exitCode: 0,
        }).child;
      },
    });

    const shaImg = `sha256:${'b'.repeat(64)}`;
    const sig = new AbortController().signal;
    await provider.create({
      image: shaImg,
      workspaceDir: '/tmp/ws',
      env: { K: 'V' },
      name: 'sbx-1',
      init: true,
      signal: sig,
    });
    await provider.create({ image: shaImg, workspaceDir: '/tmp/ws', env: { K: 'V' }, name: 'sbx-2', signal: sig });
    expect(cmdCalls.filter((c) => c[0] === 'image' && c[1] === 'inspect')).toHaveLength(1);
    expect(cmdCalls.some((c) => c[0] === 'create' || c[0] === 'start')).toBe(false);
    expect(spawnCalls[0]).toEqual(
      expect.arrayContaining(['run', '--pull=never', '--rm', '-i', '--init', '--name', 'sbx-1', '--read-only', shaImg]),
    );

    // tag 镜像：首次 inspect 后缓存；下次命中缓存且运行报 No such image 时失效重试并重放 stdin。
    await provider.create({
      image: 'agentport/sandbox:dev',
      workspaceDir: '/tmp/ws',
      env: {},
      name: 'sbx-3',
      signal: sig,
    });
    expect(cmdCalls.filter((c) => c[0] === 'image' && c[1] === 'inspect')).toHaveLength(2);

    tagInspectMissing = true;
    const sbx4 = await provider.create({
      image: 'agentport/sandbox:dev',
      workspaceDir: '/tmp/ws',
      env: {},
      name: 'sbx-4',
      signal: sig,
    });
    await sbx4.child.stdin.write('{"type":"probe"}\n');
    const out4 = await new Response(sbx4.child.stdout).text();
    expect(await sbx4.child.exited).toBe(0);
    expect(out4).toContain('{"type":"ready"}');
    expect(cmdCalls.filter((c) => c[0] === 'image' && c[1] === 'inspect')).toHaveLength(3);
    expect(cmdCalls.filter((c) => c[0] === 'pull')).toHaveLength(1);
    expect(spawnCalls).toHaveLength(5);

    tagInspectMissing = true;
    const sbx5 = await provider.create({
      image: 'agentport/sandbox:dev',
      workspaceDir: '/tmp/ws',
      env: {},
      name: 'sbx-5',
      signal: sig,
    });
    const out5 = await new Response(sbx5.child.stdout).text();
    expect(await sbx5.child.exited).toBe(0);
    expect(out5).toContain('{"type":"ready"}');
    expect(cmdCalls.filter((c) => c[0] === 'pull')).toHaveLength(2);
    expect(spawnCalls).toHaveLength(7);

    const abortAc = new AbortController();
    abortAc.abort();
    expect(
      provider.create({ image: shaImg, workspaceDir: '/tmp/ws', env: {}, signal: abortAc.signal }),
    ).rejects.toThrow(/aborted/);
    await provider.destroyAll();
  });

  it('evicts idle session sandboxes asynchronously on reclaim and waits for them on close()', async () => {
    const destroyed: string[] = [];
    const revokedTokens: string[] = [];
    const destroyRelease = Promise.withResolvers<void>();
    let seq = 0;

    const provider: SandboxProvider = {
      async create(options): Promise<Sandbox> {
        const id = options.name ?? `sbx-${++seq}`;
        const exited = Promise.withResolvers<number>();
        const child = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          exitCode: null as number | null,
          signalCode: null as NodeJS.Signals | null,
          exited: exited.promise,
          kill: () => {
            child.exitCode = 0;
            child.stdout.end();
            child.stderr.end();
            exited.resolve(0);
          },
        });
        setTimeout(() => child.stdout.write(`${JSON.stringify({ type: 'ready' })}\n`), 0);
        return { id, child: child as unknown as Sandbox['child'] };
      },
      async destroy(sbx) {
        if (sbx.id === destroyed[0] || destroyed.length === 0) {
          destroyed.push(sbx.id);
          await destroyRelease.promise;
        } else {
          destroyed.push(sbx.id);
        }
        sbx.child.kill('SIGKILL');
      },
      async destroyById(id) {
        destroyed.push(id);
      },
    };

    const sessions = new SessionSandboxes({
      provider,
      idleTimeoutMs: 60_000,
      maxActive: 1,
      logger,
      onSessionDestroy: (tok) => revokedTokens.push(tok),
      resolveRuntimeEnvironment: async () => ({
        environmentId: 'rte_1',
        environmentName: 'default',
        versionId: 'rtv_1',
        imageId: `sha256:${'c'.repeat(64)}`,
      }),
    });

    const spec = (conversationId: string) => ({
      agentId: 'agt_1',
      conversationId,
      runtimeEnvironmentId: null,
      workspaceDir: `/tmp/ws-${conversationId}`,
      outputsDir: `/tmp/out-${conversationId}`,
      inputsDir: `/tmp/in-${conversationId}`,
      sessionsDir: `/tmp/ses-${conversationId}`,
    });

    const lease1 = await sessions.acquire(spec('conv_1'), new AbortController().signal, 'run_1');
    await lease1.release({ reuse: true });

    // maxActive=1 下创建 conv_2 应立即成功，不被缓慢的 conv_1 destroy 阻塞。
    const acqStart = performance.now();
    const lease2 = await Promise.race([
      sessions.acquire(spec('conv_2'), new AbortController().signal, 'run_2'),
      Bun.sleep(500).then(() => {
        throw new Error('acquire blocked on background idle eviction');
      }),
    ]);
    expect(performance.now() - acqStart).toBeLessThan(200);
    expect(destroyed).toEqual([lease1.sandboxId]);
    expect(revokedTokens).toEqual([lease1.sessionToken]);
    await lease2.release({ reuse: true });

    // close() 必须等待后台驱逐完成。
    let closeDone = false;
    const closing = sessions.close().then(() => {
      closeDone = true;
    });
    await Bun.sleep(20);
    expect(closeDone).toBe(false);
    destroyRelease.resolve();
    await closing;
    expect(closeDone).toBe(true);
    expect(revokedTokens).toContain(lease2.sessionToken);
  });
});
