import { afterEach, describe, expect, it } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { type CliConfig, readCliConfig, resolveAuth, resolveCliVersion, runCli, writeCliConfig } from '../src/index.js';

const REPO_ROOT = Bun.fileURLToPath(new URL('../../../', import.meta.url));
const CLI_ENTRY = Bun.fileURLToPath(new URL('../src/index.ts', import.meta.url));

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

function mkTempDir(prefix = 'agentport-cli-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function runSubprocess(args: readonly string[], env?: Record<string, string | undefined>, stdinText?: string) {
  const proc = Bun.spawn([process.execPath, CLI_ENTRY, ...args], {
    cwd: REPO_ROOT,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      ...env,
    },
    stdin: stdinText !== undefined ? new Blob([stdinText]) : 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

function startMockServer(handler: (req: Request, url: URL, bodyText: string) => Response | Promise<Response>) {
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: async (req) => handler(req, new URL(req.url), await req.text()),
  });
  servers.push(server);
  return server.url.toString().replace(/\/+$/, '');
}

async function withCapturedTty(fn: () => Promise<number>) {
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  const origIsTty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdoutChunks.push(typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderrChunks.push(typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    const code = await fn();
    return { code, stdout: stdoutChunks.join(''), stderr: stderrChunks.join('') };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
    if (origIsTty) Object.defineProperty(process.stdout, 'isTTY', origIsTty);
    else Reflect.deleteProperty(process.stdout, 'isTTY');
  }
}

afterEach(async () => {
  while (servers.length) await servers.pop()?.stop(true);
  while (tempDirs.length) rmSync(tempDirs.pop() ?? '', { recursive: true, force: true });
});

describe('version resolution & CLI --version output', () => {
  it('outputs workspace version 0.14.0 via --version and --version --json with pure stdout', async () => {
    const piped = await runSubprocess(['--version']);
    expect(piped.exitCode).toBe(0);
    expect(JSON.parse(piped.stdout)).toEqual({ version: '0.14.0' });
    expect(piped.stderr).toBe('');

    const asJson = await runSubprocess(['--version', '--json']);
    expect(asJson.exitCode).toBe(0);
    expect(JSON.parse(asJson.stdout)).toEqual({ version: '0.14.0' });
    expect(asJson.stderr).toBe('');

    const tty = await withCapturedTty(() => runCli(['--version']));
    expect(tty.code).toBe(0);
    expect(tty.stdout.trim()).toBe('0.14.0');
    expect(tty.stderr).toBe('');
  });

  it('prefers own ../package.json over ../../../package.json and only falls back when missing or 0.0.0', async () => {
    const root = mkTempDir();
    const cliEntryUrl = Bun.pathToFileURL(join(root, 'packages', 'cli', 'src', 'commands.ts'));
    mkdirSync(join(root, 'packages', 'cli', 'src'), { recursive: true });

    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'unrelated-parent', version: '9.9.9' }));
    writeFileSync(
      join(root, 'packages', 'cli', 'package.json'),
      JSON.stringify({ name: '@agentport/cli', version: '1.2.3' }),
    );
    expect(await resolveCliVersion(cliEntryUrl)).toBe('1.2.3');

    writeFileSync(
      join(root, 'packages', 'cli', 'package.json'),
      JSON.stringify({ name: '@agentport/cli', version: '0.0.0' }),
    );
    expect(await resolveCliVersion(cliEntryUrl)).toBe('9.9.9');

    writeFileSync(join(root, 'packages', 'cli', 'package.json'), JSON.stringify({ name: '@agentport/cli' }));
    expect(await resolveCliVersion(cliEntryUrl)).toBe('9.9.9');

    rmSync(join(root, 'package.json'));
    writeFileSync(
      join(root, 'packages', 'cli', 'package.json'),
      JSON.stringify({ name: '@agentport/cli', version: '0.0.0' }),
    );
    expect(await resolveCliVersion(cliEntryUrl)).toBe('0.0.0');
  });
});

describe('config persistence (0600) & auth precedence', () => {
  it('writes config file with 0600 permissions even when replacing an existing looser file', async () => {
    const dir = mkTempDir();
    const configPath = join(dir, 'nested', 'config.json');
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, '{"activeProfile":"default","profiles":{}}', { mode: 0o644 });
    chmodSync(configPath, 0o644);

    const cfg: CliConfig = {
      activeProfile: 'prod',
      profiles: { prod: { url: 'https://agentport.example', token: 'atk_1234567890abcdef' } },
    };
    await writeCliConfig(cfg, configPath);

    expect(statSync(configPath).mode & 0o777).toBe(0o600);
    expect(await readCliConfig(configPath)).toEqual(cfg);
  });

  it('enforces auth precedence: CLI flags > env > --profile > activeProfile', () => {
    const config: CliConfig = {
      activeProfile: 'dev',
      profiles: {
        dev: { url: 'https://dev.example/', token: 'atk_dev_token_1111' },
        prod: { url: 'https://prod.example/', token: 'atk_prod_token_2222' },
      },
    };
    const origUrl = process.env.AGENTPORT_URL;
    const origToken = process.env.AGENTPORT_TOKEN;
    try {
      delete process.env.AGENTPORT_URL;
      delete process.env.AGENTPORT_TOKEN;

      expect(resolveAuth({ config, configPath: '/tmp/cfg.json' })).toEqual({
        url: 'https://dev.example',
        token: 'atk_dev_token_1111',
        profile: 'dev',
      });

      expect(resolveAuth({ profile: 'prod', config, configPath: '/tmp/cfg.json' })).toEqual({
        url: 'https://prod.example',
        token: 'atk_prod_token_2222',
        profile: 'prod',
      });

      process.env.AGENTPORT_URL = 'https://env.example/';
      process.env.AGENTPORT_TOKEN = 'atk_env_token_3333';
      expect(resolveAuth({ profile: 'prod', config, configPath: '/tmp/cfg.json' })).toEqual({
        url: 'https://env.example',
        token: 'atk_env_token_3333',
        profile: null,
      });

      expect(
        resolveAuth({
          url: 'https://flag.example/',
          token: 'atk_flag_token_4444',
          profile: 'prod',
          config,
          configPath: '/tmp/cfg.json',
        }),
      ).toEqual({
        url: 'https://flag.example',
        token: 'atk_flag_token_4444',
        profile: null,
      });

      delete process.env.AGENTPORT_URL;
      delete process.env.AGENTPORT_TOKEN;
      expect(() => resolveAuth({ profile: 'missing', config, configPath: '/tmp/cfg.json' })).toThrow(
        '未找到配置 profile "missing"',
      );
    } finally {
      if (origUrl === undefined) delete process.env.AGENTPORT_URL;
      else process.env.AGENTPORT_URL = origUrl;
      if (origToken === undefined) delete process.env.AGENTPORT_TOKEN;
      else process.env.AGENTPORT_TOKEN = origToken;
    }
  });

  it('writes 0600 credentials on login --no-verify and masks tokens in config list --json', async () => {
    const dir = mkTempDir();
    const configPath = join(dir, 'config.json');
    const env = { AGENTPORT_CONFIG_PATH: configPath };

    const loginRes = await runSubprocess(
      ['login', '--url', 'https://cli.example/', '--token', 'atk_supersecret_9876', '--no-verify', '--json'],
      env,
    );
    expect(loginRes.exitCode).toBe(0);
    expect(loginRes.stderr).toBe('');
    expect(JSON.parse(loginRes.stdout)).toMatchObject({
      ok: true,
      profile: 'default',
      url: 'https://cli.example',
      configPath,
      verified: false,
    });
    expect(statSync(configPath).mode & 0o777).toBe(0o600);

    const listRes = await runSubprocess(['config', 'list', '--json'], env);
    expect(listRes.exitCode).toBe(0);
    expect(listRes.stderr).toBe('');
    const parsed = JSON.parse(listRes.stdout) as {
      activeProfile: string;
      profiles: Array<{ name: string; active: boolean; url: string; token: string }>;
    };
    expect(parsed.activeProfile).toBe('default');
    expect(parsed.profiles).toEqual([
      { name: 'default', active: true, url: 'https://cli.example', token: 'atk_supe...9876' },
    ]);
    expect(listRes.stdout).not.toContain('atk_supersecret_9876');
  });
});

describe('runs instruct --idempotency-key & --json stdout purity', () => {
  it('sends Idempotency-Key and outputs aligned metadata on runs instruct --json', async () => {
    const captured: { auth?: string | null; key?: string | null; body?: unknown } = {};
    const baseUrl = startMockServer((req, url, bodyText) => {
      if (req.method === 'POST' && url.pathname === '/api/v1/runs/run_abc/instructions') {
        captured.auth = req.headers.get('authorization');
        captured.key = req.headers.get('idempotency-key');
        captured.body = JSON.parse(bodyText);
        return Response.json(
          { id: 'rin_1', runId: 'run_abc', createdAt: '2026-01-01T00:00:00.000Z' },
          {
            status: 201,
            headers: {
              'x-request-id': 'req_cli_1',
              'idempotency-key': captured.key ?? '',
              'idempotency-replayed': 'true',
            },
          },
        );
      }
      return new Response('not found', { status: 404 });
    });

    const dir = mkTempDir();
    const configPath = join(dir, 'config.json');
    const res = await runSubprocess(
      [
        'runs',
        'instruct',
        'run_abc',
        'continue please',
        '--idempotency-key',
        'cli-instr-key-1',
        '--url',
        baseUrl,
        '--token',
        'atk_cli_1234',
        '--json',
      ],
      { AGENTPORT_CONFIG_PATH: configPath },
    );

    expect(res.exitCode).toBe(0);
    expect(res.stderr).toBe('');
    expect(captured).toEqual({
      auth: 'Bearer atk_cli_1234',
      key: 'cli-instr-key-1',
      body: { content: 'continue please' },
    });
    expect(JSON.parse(res.stdout)).toEqual({
      id: 'rin_1',
      runId: 'run_abc',
      createdAt: '2026-01-01T00:00:00.000Z',
      requestId: 'req_cli_1',
      idempotencyKey: 'cli-instr-key-1',
      replayed: true,
    });
  });

  it('routes Problem errors strictly to stderr and keeps stdout empty under --json', async () => {
    const baseUrl = startMockServer(
      () =>
        new Response(
          JSON.stringify({
            status: 404,
            code: 'NOT_FOUND',
            message: 'Run not found',
            requestId: 'req_missing_1',
            retryable: false,
            resource: 'run',
            resourceId: 'run_missing',
          }),
          { status: 404, headers: { 'content-type': 'application/problem+json' } },
        ),
    );

    const dir = mkTempDir();
    const res = await runSubprocess(
      ['runs', 'get', 'run_missing', '--url', baseUrl, '--token', 'atk_cli_1234', '--json'],
      { AGENTPORT_CONFIG_PATH: join(dir, 'config.json') },
    );

    expect(res.exitCode).toBe(1);
    expect(res.stdout).toBe('');
    expect(JSON.parse(res.stderr)).toEqual({
      error: {
        code: 'NOT_FOUND',
        status: 404,
        message: 'Run not found',
        retryable: false,
        requestId: 'req_missing_1',
        resource: 'run',
        resourceId: 'run_missing',
      },
    });
  });

  it('keeps stdout strictly JSON even when --wait prints status lines to stderr on TTY', async () => {
    let poll = 0;
    const baseUrl = startMockServer((req, url) => {
      if (req.method === 'POST' && url.pathname === '/api/v1/runs') {
        return Response.json(
          { runId: 'run_wait_1', conversationId: 'conv_1', status: 'queued', metadata: {} },
          { status: 202, headers: { 'x-request-id': 'req_wait_1' } },
        );
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/runs/run_wait_1') {
        poll += 1;
        return Response.json({
          id: 'run_wait_1',
          agentId: 'agt_1',
          conversationId: 'conv_1',
          createdAt: '2026-01-01T00:00:00.000Z',
          startedAt: '2026-01-01T00:00:01.000Z',
          endedAt: poll > 1 ? '2026-01-01T00:00:02.000Z' : null,
          error: null,
          outputText: poll > 1 ? 'all done' : null,
          costUsd: 0.002,
          turns: 1,
          inputTokens: 10,
          outputTokens: 20,
          status: poll > 1 ? 'succeeded' : 'running',
          trigger: 'event',
          errorKind: null,
          pendingAction: null,
          metadata: {},
        });
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/runs/run_wait_1/events') {
        return new Response('', { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return new Response('not found', { status: 404 });
    });

    const dir = mkTempDir();
    const origCfg = process.env.AGENTPORT_CONFIG_PATH;
    process.env.AGENTPORT_CONFIG_PATH = join(dir, 'config.json');
    const res = await withCapturedTty(() =>
      runCli([
        'runs',
        'create',
        'agt_1',
        'hello',
        '--wait',
        '--poll-interval',
        '100',
        '--url',
        baseUrl,
        '--token',
        'atk_tty_1234',
        '--json',
      ]),
    ).finally(() => {
      if (origCfg === undefined) delete process.env.AGENTPORT_CONFIG_PATH;
      else process.env.AGENTPORT_CONFIG_PATH = origCfg;
    });

    expect(res.code).toBe(0);
    expect(res.stderr).toBe('');
    expect(JSON.parse(res.stdout)).toMatchObject({
      id: 'run_wait_1',
      status: 'succeeded',
      outputText: 'all done',
    });
  });
});

describe('developer workflow commands: agents trial, runs watch, runs instruct & --help', () => {
  const sseResponse = (chunks: readonly string[]) =>
    new Response(chunks.join(''), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });

  it('exposes agents trial, runs watch, and runs instruct in --help and --help --json without legacy runs steer', async () => {
    const jsonHelp = await runSubprocess(['--help', '--json']);
    expect(jsonHelp.exitCode).toBe(0);
    expect(jsonHelp.stderr).toBe('');
    const parsed = JSON.parse(jsonHelp.stdout) as { commands: Array<{ name: string; usage: string }> };
    const names = parsed.commands.map((c) => c.name);
    expect(names).toContain('agents trial');
    expect(names).toContain('runs watch');
    expect(names).toContain('runs instruct');
    expect(names).not.toContain('runs steer');

    const ttyHelp = await withCapturedTty(() => runCli(['--help']));
    expect(ttyHelp.code).toBe(0);
    expect(ttyHelp.stdout).toContain('agents trial');
    expect(ttyHelp.stdout).toContain('runs watch');
    expect(ttyHelp.stdout).toContain('runs instruct');
    expect(ttyHelp.stdout).not.toContain('runs steer');
  });

  it('runs agents trial in TTY and --json modes, streaming progress and downloading outputs into --output-dir', async () => {
    let getCount = 0;
    const baseUrl = startMockServer((req, url, bodyText) => {
      if (req.method === 'POST' && url.pathname === '/api/v1/runs') {
        const body = JSON.parse(bodyText) as { agentId: string; message: string };
        expect(body.agentId).toBe('agt_trial_1');
        expect(body.message).toBe('生成周报');
        return Response.json(
          { runId: 'run_trial_1', conversationId: 'conv_trial_1', status: 'queued', metadata: {} },
          { status: 202, headers: { 'x-request-id': 'req_trial_1', 'idempotency-key': 'trial-k1' } },
        );
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/runs/run_trial_1') {
        getCount += 1;
        const done = getCount % 2 === 0;
        return Response.json({
          id: 'run_trial_1',
          agentId: 'agt_trial_1',
          conversationId: 'conv_trial_1',
          createdAt: '2026-01-01T00:00:00.000Z',
          startedAt: '2026-01-01T00:00:01.000Z',
          endedAt: done ? '2026-01-01T00:00:03.000Z' : null,
          error: null,
          outputText: done ? '周报已生成。' : null,
          costUsd: 0.005,
          turns: 2,
          inputTokens: 50,
          outputTokens: 80,
          status: done ? 'succeeded' : 'running',
          trigger: 'event',
          errorKind: null,
          pendingAction: null,
          metadata: {},
          outputs: done
            ? [{ path: 'reports/weekly.md', mediaType: 'text/markdown', size: 15, sha256: 'sha_weekly' }]
            : [],
        });
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/runs/run_trial_1/events') {
        return sseResponse([
          'id: 1-0\ndata: {"type":"tool_start","toolUseId":"tu_1","name":"write_file"}\n\n',
          'id: 2-0\ndata: {"type":"tool_result","toolUseId":"tu_1","content":"ok","todos":[{"content":"写周报","status":"completed","activeForm":"写周报"}]}\n\n',
          'id: 3-0\ndata: {"type":"text_delta","text":"周报已生成。"}\n\n',
          'id: 4-0\ndata: {"type":"run_finished","status":"succeeded","turns":2,"costUsd":0.005}\n\n',
        ]);
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/runs/run_trial_1/outputs/download') {
        expect(url.searchParams.get('path')).toBe('reports/weekly.md');
        return new Response('# Weekly Report', {
          status: 200,
          headers: {
            'content-type': 'text/markdown',
            'content-disposition': 'attachment; filename="weekly.md"',
          },
        });
      }
      return new Response('not found', { status: 404 });
    });

    const dir = mkTempDir();
    const outDirTty = join(dir, 'tty-out');
    const origCfg = process.env.AGENTPORT_CONFIG_PATH;
    process.env.AGENTPORT_CONFIG_PATH = join(dir, 'config.json');
    const tty = await withCapturedTty(() =>
      runCli([
        'agents',
        'trial',
        'agt_trial_1',
        '--prompt',
        '生成周报',
        '--output-dir',
        outDirTty,
        '--idempotency-key',
        'trial-k1',
        '--url',
        baseUrl,
        '--token',
        'atk_trial_1234',
      ]),
    ).finally(() => {
      if (origCfg === undefined) delete process.env.AGENTPORT_CONFIG_PATH;
      else process.env.AGENTPORT_CONFIG_PATH = origCfg;
    });

    expect(tty.code).toBe(0);
    expect(tty.stdout).toContain('周报已生成。');
    expect(tty.stdout).toContain('--- outputs ---');
    expect(tty.stdout).toContain('reports/weekly.md');
    expect(tty.stderr).toContain('[tool:start] write_file (tu_1)');
    expect(tty.stderr).toContain('[tool:result] tu_1 (todos 1/1)');
    expect(tty.stderr).toContain('[done] status=succeeded');
    expect(await Bun.file(join(outDirTty, 'reports', 'weekly.md')).text()).toBe('# Weekly Report');

    const outDirJson = join(dir, 'json-out');
    const jsonRes = await runSubprocess(
      [
        'agents',
        'trial',
        'agt_trial_1',
        '--prompt',
        '生成周报',
        '--output-dir',
        outDirJson,
        '--url',
        baseUrl,
        '--token',
        'atk_trial_1234',
        '--json',
      ],
      { AGENTPORT_CONFIG_PATH: join(dir, 'config.json') },
    );

    expect(jsonRes.exitCode).toBe(0);
    expect(jsonRes.stderr).toBe('');
    const lines = jsonRes.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines[0]).toMatchObject({ type: 'accepted', runId: 'run_trial_1' });
    const summary = lines.at(-1);
    expect(summary).toMatchObject({
      type: 'summary',
      run: { id: 'run_trial_1', status: 'succeeded' },
      outputs: [{ path: 'reports/weekly.md' }],
      downloaded: [{ path: 'reports/weekly.md', bytes: 15 }],
    });
    expect(await Bun.file(join(outDirJson, 'reports', 'weekly.md')).text()).toBe('# Weekly Report');
  });

  it('watches an active run with --last-event-id and --save-outputs, and rejects path traversal outputs', async () => {
    let getCount = 0;
    const seenLastEventIds: Array<string | null> = [];
    const baseUrl = startMockServer((req, url) => {
      if (req.method === 'GET' && url.pathname === '/api/v1/runs/run_watch_1') {
        getCount += 1;
        const done = getCount > 1;
        return Response.json({
          id: 'run_watch_1',
          agentId: 'agt_1',
          conversationId: 'conv_1',
          createdAt: '2026-01-01T00:00:00.000Z',
          startedAt: '2026-01-01T00:00:01.000Z',
          endedAt: done ? '2026-01-01T00:00:02.000Z' : null,
          error: null,
          outputText: done ? '完成' : null,
          costUsd: 0.001,
          turns: 1,
          inputTokens: 10,
          outputTokens: 20,
          status: done ? 'succeeded' : 'running',
          trigger: 'event',
          errorKind: null,
          pendingAction: null,
          metadata: {},
          outputs: done ? [{ path: 'out.txt', mediaType: 'text/plain', size: 5, sha256: 'sha_out' }] : [],
        });
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/runs/run_watch_1/events') {
        seenLastEventIds.push(req.headers.get('last-event-id'));
        return sseResponse([
          'id: 8-0\ndata: {"type":"text_delta","text":"完成"}\n\n',
          'id: 9-0\ndata: {"type":"run_finished","status":"succeeded","turns":1,"costUsd":0.001}\n\n',
        ]);
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/runs/run_watch_1/outputs/download') {
        return new Response('hello', { status: 200, headers: { 'content-type': 'text/plain' } });
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/runs/run_evil') {
        return Response.json({
          id: 'run_evil',
          agentId: 'agt_1',
          conversationId: 'conv_1',
          createdAt: '2026-01-01T00:00:00.000Z',
          startedAt: '2026-01-01T00:00:01.000Z',
          endedAt: '2026-01-01T00:00:02.000Z',
          error: null,
          outputText: 'done',
          costUsd: 0,
          turns: 1,
          inputTokens: 1,
          outputTokens: 1,
          status: 'succeeded',
          trigger: 'event',
          errorKind: null,
          pendingAction: null,
          metadata: {},
          outputs: [{ path: '../escape.txt', mediaType: 'text/plain', size: 3, sha256: 'sha_bad' }],
        });
      }
      return new Response('not found', { status: 404 });
    });

    const dir = mkTempDir();
    const saveDir = join(dir, 'saved');
    const res = await runSubprocess(
      [
        'runs',
        'watch',
        'run_watch_1',
        '--last-event-id',
        '7-0',
        '--save-outputs',
        saveDir,
        '--url',
        baseUrl,
        '--token',
        'atk_watch_1234',
        '--json',
      ],
      { AGENTPORT_CONFIG_PATH: join(dir, 'config.json') },
    );

    expect(res.exitCode).toBe(0);
    expect(seenLastEventIds).toEqual(['7-0']);
    expect(res.stderr).toBe('');
    expect(await Bun.file(join(saveDir, 'out.txt')).text()).toBe('hello');

    const bad = await runSubprocess(
      ['runs', 'watch', 'run_evil', '--save-outputs', saveDir, '--url', baseUrl, '--token', 'atk_watch_1234', '--json'],
      { AGENTPORT_CONFIG_PATH: join(dir, 'config.json') },
    );
    expect(bad.exitCode).toBe(1);
    expect(bad.stderr).toContain('非法的产出文件路径');
  });

  it('supports runs instruct via --message flag and via piped stdin', async () => {
    const received: Array<{ key: string | null; body: unknown }> = [];
    const baseUrl = startMockServer((req, url, bodyText) => {
      if (req.method === 'POST' && url.pathname === '/api/v1/runs/run_instr_1/instructions') {
        const key = req.headers.get('idempotency-key');
        received.push({ key, body: JSON.parse(bodyText) });
        return Response.json(
          { id: `rin_${received.length}`, runId: 'run_instr_1', createdAt: '2026-01-01T00:00:00.000Z' },
          {
            status: 201,
            headers: { 'x-request-id': `req_instr_${received.length}`, 'idempotency-key': key ?? '' },
          },
        );
      }
      return new Response('not found', { status: 404 });
    });

    const dir = mkTempDir();
    const env = { AGENTPORT_CONFIG_PATH: join(dir, 'config.json') };

    const viaFlag = await runSubprocess(
      [
        'runs',
        'instruct',
        'run_instr_1',
        '--message',
        '先补充风险分析',
        '--idempotency-key',
        'instr-flag-1',
        '--url',
        baseUrl,
        '--token',
        'atk_instr_1234',
        '--json',
      ],
      env,
    );
    expect(viaFlag.exitCode).toBe(0);
    expect(viaFlag.stderr).toBe('');
    expect(JSON.parse(viaFlag.stdout)).toMatchObject({
      id: 'rin_1',
      runId: 'run_instr_1',
      idempotencyKey: 'instr-flag-1',
    });

    const viaPipe = await runSubprocess(
      ['runs', 'instruct', 'run_instr_1', '--url', baseUrl, '--token', 'atk_instr_1234', '--json'],
      env,
      '从 stdin 管道追加结论\n',
    );
    expect(viaPipe.exitCode).toBe(0);
    expect(viaPipe.stderr).toBe('');
    expect(JSON.parse(viaPipe.stdout)).toMatchObject({ id: 'rin_2', runId: 'run_instr_1' });

    expect(received[0]).toEqual({ key: 'instr-flag-1', body: { content: '先补充风险分析' } });
    expect(received[1]?.body).toEqual({ content: '从 stdin 管道追加结论\n' });
  });
});

describe('agentport kb commands', () => {
  it('supports kb list, kb search (single & multi-base), kb docs, and kb ingest in --json and TTY modes', async () => {
    const ingested: unknown[] = [];
    const baseUrl = startMockServer((req, url, bodyText) => {
      if (req.method === 'GET' && url.pathname === '/api/v1/knowledge-bases') {
        return Response.json({
          items: [
            {
              id: 'kb_alpha',
              slug: 'alpha',
              name: '研发手册',
              description: '架构文档',
              status: 'active',
              updatedAt: '2026-01-01T00:00:00.000Z',
            },
          ],
          nextCursor: null,
        });
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/knowledge/search') {
        return Response.json({
          degraded: false,
          warnings: [],
          hits: [
            {
              baseId: 'kb_alpha',
              baseName: '研发手册',
              documentId: 'kdoc_1',
              documentTitle: '部署指南',
              chunkId: 'kchk_1',
              content: '运行 bun run up 启动服务',
              score: 0.88,
              locator: null,
              kind: 'document',
            },
          ],
        });
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/knowledge-bases/kb_alpha/search') {
        return Response.json({
          degraded: false,
          warnings: [],
          directAnswer: null,
          hits: [
            {
              chunkId: 'kchk_1',
              documentId: 'kdoc_1',
              versionId: 'kver_1',
              target: { kind: 'document', id: 'kdoc_1' },
              targetVersionId: 'kver_1',
              title: '部署指南',
              heading: '启动',
              quote: '运行 bun run up 启动服务',
              pageFrom: null,
              pageTo: null,
              locator: null,
              parentContent: null,
              sourceUrl: null,
              score: 0.95,
              scoreKind: 'rrf',
              scores: { keyword: 0.9, vector: 0.95, rrf: 0.95, rerank: null },
              image: null,
              faq: null,
            },
          ],
        });
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/knowledge-bases/kb_alpha/documents') {
        return Response.json({
          items: [
            {
              id: 'kdoc_1',
              baseId: 'kb_alpha',
              folderId: null,
              title: '部署指南',
              contentKind: 'document',
              status: 'ready',
              tags: ['ops'],
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-01-01T00:00:00.000Z',
            },
          ],
          nextCursor: null,
        });
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/knowledge-bases/kb_alpha/documents') {
        ingested.push(JSON.parse(bodyText));
        return Response.json({ documentId: 'kdoc_created', jobId: 'kjob_created' }, { status: 202 });
      }
      return Response.json({ status: 404, code: 'NOT_FOUND', message: 'not found', requestId: 'r1' }, { status: 404 });
    });

    const dir = mkTempDir();
    const docPath = join(dir, 'guide.md');
    writeFileSync(docPath, '# 发布清单\n\n步骤一：运行测试。\n');
    const env = { AGENTPORT_CONFIG_PATH: join(dir, 'config.json') };
    const authFlags = ['--url', baseUrl, '--token', 'atk_kb_test'];

    const listRes = await runSubprocess(['kb', 'list', ...authFlags, '--json'], env);
    expect(listRes.exitCode).toBe(0);
    expect(listRes.stderr).toBe('');
    expect(JSON.parse(listRes.stdout).items[0]?.id).toBe('kb_alpha');

    const searchAllRes = await runSubprocess(['kb', 'search', '如何启动', '--top-k', '5', ...authFlags, '--json'], env);
    expect(searchAllRes.exitCode).toBe(0);
    expect(JSON.parse(searchAllRes.stdout).hits[0]?.baseName).toBe('研发手册');

    const searchBaseRes = await runSubprocess(
      ['kb', 'search', '如何启动', '--base', 'kb_alpha', '--top-k', '3', ...authFlags, '--json'],
      env,
    );
    expect(searchBaseRes.exitCode).toBe(0);
    expect(JSON.parse(searchBaseRes.stdout).hits[0]?.title).toBe('部署指南');

    const docsRes = await runSubprocess(['kb', 'docs', 'kb_alpha', '--status', 'ready', ...authFlags, '--json'], env);
    expect(docsRes.exitCode).toBe(0);
    expect(JSON.parse(docsRes.stdout).items[0]?.tags).toEqual(['ops']);

    const ingestRes = await runSubprocess(
      [
        'kb',
        'ingest',
        'kb_alpha',
        '--title',
        '发布清单',
        '--file',
        docPath,
        '--tag',
        'release',
        ...authFlags,
        '--json',
      ],
      env,
    );
    expect(ingestRes.exitCode).toBe(0);
    expect(JSON.parse(ingestRes.stdout)).toEqual({ documentId: 'kdoc_created', jobId: 'kjob_created' });
    expect(ingested[0]).toEqual({
      title: '发布清单',
      content: '# 发布清单\n\n步骤一：运行测试。\n',
      tags: ['release'],
    });

    const ttySearch = await withCapturedTty(() =>
      runCli(['kb', 'search', '如何启动', '--url', baseUrl, '--token', 'atk_kb_test']),
    );
    expect(ttySearch.code).toBe(0);
    expect(ttySearch.stdout).toContain('研发手册');
    expect(ttySearch.stdout).toContain('部署指南');
  });
});
