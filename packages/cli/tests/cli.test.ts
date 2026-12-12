import { afterEach, describe, expect, it } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { type CliConfig, readCliConfig, resolveAuth, resolveCliVersion, runCli, writeCliConfig } from '../src/index.js';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const CLI_ENTRY = fileURLToPath(new URL('../src/index.ts', import.meta.url));

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

function mkTempDir(prefix = 'agentport-cli-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function runSubprocess(args: readonly string[], env?: Record<string, string | undefined>) {
  const proc = Bun.spawn([process.execPath, CLI_ENTRY, ...args], {
    cwd: REPO_ROOT,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      ...env,
    },
    stdin: 'ignore',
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
    const cliEntryUrl = pathToFileURL(join(root, 'packages', 'cli', 'src', 'commands.ts'));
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
