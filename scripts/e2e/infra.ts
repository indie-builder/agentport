import type { ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '../../packages/db/src/client.js';
import {
  type IsolatedRedis,
  startRedisContainer,
  stopRedisContainer,
} from '../../packages/worker/test/global-setup.js';
import {
  createIsolatedDatabase,
  type IsolatedDatabase,
} from '../../packages/worker/test/isolated-db.js';
import { parseExecutionContract } from '../../tests/support/execution-stack.js';
import { cleanupExecutionImages, ensureSandboxImage, startWrenRuntime } from './docker.js';
import { type FakeAnthropic, startFakeAnthropic } from './fake-anthropic.js';
import {
  assert,
  fail,
  freePort,
  info,
  logStep,
  pollUntil,
  run,
  spawnService,
  stopChild,
} from './proc.js';

export interface StackConfig {
  repo: string;
  mode: string;
  executionMode: boolean;
  suiteMode: boolean;
  withWorker: boolean;
  realModel: boolean;
  needFakeModel: boolean;
  uiPort: number;
  adminUser: string;
  adminPassword: string;
  executionToken: string;
  executionOutput: string;
  abort: AbortController;
}

export interface StackContext {
  config: StackConfig;
  image: string;
  fakePort: number;
  baseUrl: string;
  workspacesDir: string;
  runRoot: string;
  database: IsolatedDatabase;
  redis: IsolatedRedis;
  dbClient: ReturnType<typeof createDb>['client'];
  fake?: FakeAnthropic;
  apiProcess?: ChildProcess;
  workerProcess?: ChildProcess;
  browserProcess?: ChildProcess;
  wrenRuntimeProcess?: ChildProcess;
  wrenRuntimeUrl?: string;
  duckdbDir?: string;
  executionContract?: ReturnType<typeof parseExecutionContract>;
  executionTags: Set<string>;
  sseAbort?: AbortController;
  apiTail: () => string;
  workerTail: () => string;
  wrenTail: () => string;
}

const randB64 = () =>
  crypto.getRandomValues(new Uint8Array(32)).toBase64({ alphabet: 'base64url', omitPadding: true });

export async function setupStack(
  config: StackConfig,
  adminDatabaseUrl: string,
): Promise<StackContext> {
  const executionTags = new Set<string>();
  const { image, imageId } = await ensureSandboxImage(
    config,
    process.env.SANDBOX_IMAGE ?? 'agentport/sandbox:dev',
    executionTags,
  );

  logStep('启动隔离 PostgreSQL（随机库）与临时 Redis 容器');
  const database = await createIsolatedDatabase('e2e_channel', adminDatabaseUrl);
  if (!database) fail('PostgreSQL 不可用：无法创建临时库');
  info(`临时库：${database.name}（.env 指向的库未改动）`);
  const redis = await startRedisContainer();
  if (!redis) fail('Redis 不可用：无法创建临时容器');
  info(
    `临时 Redis：${new URL(redis.url).host} db=${new URL(redis.url).pathname.replace('/', '') || '0'}`,
  );

  const dbClient = createDb(database.url).client;
  const runRoot = await realpath(await mkdtemp(join(tmpdir(), 'agentport-e2e-channel-')));
  const workspacesDir = join(runRoot, 'workspaces'),
    knowledgeDir = join(runRoot, 'knowledge');
  await Promise.all([
    mkdir(workspacesDir, { recursive: true }),
    mkdir(knowledgeDir, { recursive: true }),
  ]);
  info(`临时工作区：${workspacesDir}`);

  const fakePort = config.executionMode
    ? await freePort()
    : Number(process.env.E2E_CHANNEL_FAKE_PORT ?? 4318);
  const apiPort =
    config.mode === 'assert' || config.executionMode ? await freePort() : config.uiPort;
  const baseUrl = `http://127.0.0.1:${apiPort}`;
  const ctx: StackContext = {
    config,
    image,
    fakePort,
    baseUrl,
    workspacesDir,
    runRoot,
    database,
    redis,
    dbClient,
    executionTags,
    apiTail: () => '',
    workerTail: () => '',
    wrenTail: () => '',
  };

  if (config.needFakeModel) {
    logStep(`启动假 Anthropic SSE（端口 ${fakePort}）`);
    ctx.fake = await startFakeAnthropic(
      fakePort,
      config.executionMode
        ? { token: config.executionToken, getContract: () => ctx.executionContract }
        : undefined,
    );
    info(`http://127.0.0.1:${fakePort}`);
  }
  const wrenPython = config.executionMode
    ? (process.env.E2E_WREN_RUNTIME_PYTHON ?? process.env.WREN_RUNTIME_TEST_PYTHON)
    : undefined;
  if (wrenPython !== undefined) ctx.wrenRuntimeUrl = await startWrenRuntime(ctx, wrenPython);

  const webDist = join(config.repo, 'packages/web/dist');
  if (config.mode !== 'assert') {
    logStep('构建 web 静态产物');
    const built = await run('bun', ['run', '--filter', '@agentport/web', 'build'], {
      repo: config.repo,
      timeoutMs: 600_000,
      signal: config.abort.signal,
    });
    if (built.code !== 0) fail(`构建 web 失败：${built.stderr.trim().slice(-2000)}`);
    if (!existsSync(join(webDist, 'index.html')))
      fail(`web 构建完成但缺少 ${join(webDist, 'index.html')}`);
  }

  const sharedEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? '',
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    LANG: process.env.LANG ?? 'C.UTF-8',
    WEBHOOK_PRIVATE_HOST_ALLOWLIST: '127.0.0.1',
    NODE_ENV: 'development',
    LOG_LEVEL: 'info',
    DATABASE_URL: database.url,
    REDIS_URL: redis.url,
    APP_SECRET_KEY: randB64(),
    WORKSPACES_DIR: workspacesDir,
    KNOWLEDGE_DIR: knowledgeDir,
    SANDBOX_IMAGE: image,
    ...(process.env.DOCKER_HOST !== undefined ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}),
    ...(process.env.DOCKER_CONFIG !== undefined
      ? { DOCKER_CONFIG: process.env.DOCKER_CONFIG }
      : {}),
    ...(ctx.wrenRuntimeUrl ? { WREN_RUNTIME_URL: ctx.wrenRuntimeUrl } : {}),
  };
  const app = (pkg: string) => ({
    cmd: 'bun',
    args: [join(config.repo, pkg, 'src/index.ts')],
    cwd: join(config.repo, pkg),
    signal: config.abort.signal,
  });

  logStep('启动 api 子进程');
  const api = await spawnService({
    ...app('packages/api'),
    name: 'api',
    env: {
      ...sharedEnv,
      PORT: String(apiPort),
      SELF_URL: baseUrl,
      JWT_SECRET: randB64(),
      ADMIN_USER: config.adminUser,
      ADMIN_PASSWORD: config.adminPassword,
      RATE_LIMIT_DISABLED: '1',
      CORS_ORIGINS: baseUrl,
      WEB_DIST: webDist,
      ...(config.needFakeModel ? { ANTHROPIC_BASE_URL: `http://127.0.0.1:${fakePort}` } : {}),
    },
    tailLines: 100,
    readyTimeoutMs: 60_000,
    readyLabel: 'API /health/ready',
    isReady: async () => (await fetch(`${baseUrl}/health/ready`).catch(() => null))?.status === 200,
  });
  ctx.apiProcess = api.child;
  ctx.apiTail = api.tail;
  info(`api ready：${baseUrl}`);

  if (!config.suiteMode || config.withWorker) {
    logStep(
      `启动 worker 子进程（真实 Docker 沙盒 + SDK，模型${config.realModel ? '用真实凭证' : '指向假 SSE'}）`,
    );
    const modelEnv = config.realModel
      ? {
          ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL ?? '',
          ANTHROPIC_AUTH_TOKEN: process.env.ANTHROPIC_AUTH_TOKEN ?? '',
          ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? '',
        }
      : {
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${fakePort}`,
          ANTHROPIC_AUTH_TOKEN: 'e2e-channel-fake-token',
          ANTHROPIC_API_KEY: '',
        };
    const worker = await spawnService({
      ...app('packages/worker'),
      name: 'worker',
      detached: config.executionMode,
      env: {
        ...sharedEnv,
        ...modelEnv,
        MODEL_PROXY_PORT: String(await freePort()),
        HOST_WORKSPACES_DIR: workspacesDir,
        SANDBOX_API_URL: `http://host.docker.internal:${apiPort}`,
        SANDBOX_EGRESS: 'open',
        SANDBOX_MAX_ACTIVE: '2',
        SANDBOX_IDLE_TIMEOUT_MS: '30000',
        SCHEDULE_RECONCILE_MS: '1000',
        AGENT_MAX_CONCURRENT: '1',
        AGENT_TIMEOUT_MS: '120000',
      },
      tailLines: 140,
      readyTimeoutMs: 120_000,
      readyLabel: 'worker 就绪日志 "worker started"',
      isReady: async (o) => o.includes('worker started'),
    });
    ctx.workerProcess = worker.child;
    ctx.workerTail = worker.tail;
    info('worker 已启动');
    const [defaultEnv] = await pollUntil(
      '默认运行环境登记',
      30_000,
      async () => {
        const rows = await dbClient.unsafe<{ image_id: string }[]>(
          'select v.image_id from runtime_environments e join runtime_environment_versions v on v.id = e.online_version_id where e.is_default = true limit 1',
        );
        return rows.length ? rows : null;
      },
      config.abort.signal,
    );
    if (!config.suiteMode)
      assert(
        defaultEnv?.image_id === imageId,
        `默认运行环境使用本次沙盒镜像（${defaultEnv?.image_id}）`,
      );
  }

  if (config.executionMode) {
    const workerPid = ctx.workerProcess?.pid ?? fail('worker 未启动');
    const inspected = await run('docker', ['inspect', '--format', '{{.Id}}', redis.name], {
      repo: config.repo,
    });
    if (inspected.code !== 0) fail(inspected.stderr);
    ctx.executionContract = parseExecutionContract({
      kind: 'e2e-channel-execution',
      appUrl: baseUrl,
      databaseUrl: database.url,
      databaseName: database.name,
      redisUrl: redis.url,
      redisContainerId: inspected.stdout.trim(),
      fakeModelUrl: `http://127.0.0.1:${fakePort}`,
      sandboxImage: image,
      ownerPid: process.pid,
      workerPid,
      token: config.executionToken,
      ...(ctx.wrenRuntimeUrl ? { wrenRuntimeUrl: ctx.wrenRuntimeUrl } : {}),
      ...(ctx.duckdbDir ? { duckdbDir: ctx.duckdbDir } : {}),
    });
    await writeFile(
      join(runRoot, 'execution-contract.json'),
      JSON.stringify(ctx.executionContract),
      { flag: 'wx', mode: 0o600 },
    );
    info(
      `本轮隔离资源：${JSON.stringify({ database: database.name, redisContainerId: ctx.executionContract.redisContainerId, workerPid, appUrl: baseUrl })}`,
    );
  }
  return ctx;
}

export async function cleanupStack(ctx: StackContext): Promise<void> {
  const exec = ctx.config.executionMode,
    keep = !exec && process.env.E2E_CHANNEL_KEEP === '1';
  ctx.sseAbort?.abort();
  for (const [child, label, wg] of [
    [ctx.browserProcess, '本轮浏览器 E2E', exec],
    [ctx.workerProcess, exec ? '本轮 worker/构建' : 'worker', exec],
    [ctx.apiProcess, 'api', false],
    [ctx.wrenRuntimeProcess, 'wren runtime', false],
  ] as const)
    await stopChild(child, label, wg);
  if (ctx.workerProcess?.pid !== undefined) {
    const listed = await run(
      'docker',
      [
        'ps',
        '-a',
        '--format',
        '{{.Names}}',
        '--filter',
        `name=agentport-${ctx.workerProcess.pid}-`,
      ],
      { repo: ctx.config.repo },
    ).catch(() => ({ code: -1, stdout: '', stderr: '' }));
    for (const name of listed.stdout.split('\n').filter(Boolean))
      await run('docker', ['rm', '-f', name], { repo: ctx.config.repo }).catch(() => undefined);
  }
  let imageErr: unknown;
  if (exec) {
    try {
      await cleanupExecutionImages(ctx);
    } catch (err) {
      imageErr = err;
    }
  }
  await Promise.all([
    ctx.fake?.close().catch(() => undefined),
    ctx.dbClient.close().catch(() => undefined),
  ]);
  if (keep) {
    console.error(
      `保留临时库：${ctx.database.name}（用 .env 的管理连接、库名换成本库即可复查）\n保留临时 Redis 容器：${ctx.redis.name}（${ctx.redis.url}；复查后 docker rm -f ${ctx.redis.name}）\n保留临时目录：${ctx.runRoot}`,
    );
  } else {
    await Promise.all([
      ctx.database.close().catch(() => undefined),
      stopRedisContainer(ctx.redis).catch(() => undefined),
    ]);
    if (imageErr === undefined)
      await rm(ctx.runRoot, { recursive: true, force: true }).catch(() => undefined);
    else console.error(`保留临时目录：${ctx.runRoot}`);
  }
  if (exec) await rm(ctx.config.executionOutput, { recursive: true, force: true });
  if (imageErr !== undefined) throw imageErr;
}
