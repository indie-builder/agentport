import { join } from 'node:path';
import { printFailureDiagnostics } from './e2e/diagnostics.js';
import { cleanupStack, type StackConfig, type StackContext, setupStack } from './e2e/infra.js';
import { assert, info, logStep, shellQuote } from './e2e/proc.js';
import { runAssertScenario, runBrowserE2e } from './e2e/scenarios.js';
import { loadTestEnv } from './test-env.js';

const REPO = Bun.fileURLToPath(new URL('..', import.meta.url));
const MODE = process.env.E2E_CHANNEL_MODE ?? 'assert';
const E2E_RUN_ARGS = process.argv.slice(2);
if (E2E_RUN_ARGS[0] === '--') E2E_RUN_ARGS.shift();

const EXECUTION_MODE = MODE === 'execution';
const SUITE_MODE = MODE === 'suite';
const WITH_WORKER = process.env.E2E_CHANNEL_WITH_WORKER === '1';
const REAL_MODEL = SUITE_MODE && process.env.E2E_CHANNEL_REAL_MODEL === '1';
const executionToken = crypto.getRandomValues(new Uint8Array(32)).toHex();

const config: StackConfig = {
  repo: REPO,
  mode: MODE,
  executionMode: EXECUTION_MODE,
  suiteMode: SUITE_MODE,
  withWorker: WITH_WORKER,
  realModel: REAL_MODEL,
  needFakeModel: !SUITE_MODE || (WITH_WORKER && !REAL_MODEL),
  uiPort: Number(process.env.E2E_CHANNEL_UI_PORT ?? 3310),
  adminUser: 'admin',
  adminPassword: 'e2e-channel-admin-password',
  executionToken,
  executionOutput: join(REPO, '.e2e', `execution-${executionToken.slice(0, 24)}`),
  abort: new AbortController(),
};

let executionSignalExitCode: number | undefined;
if (EXECUTION_MODE) {
  const interrupt = (signal: NodeJS.Signals): void => {
    if (config.abort.signal.aborted) return;
    executionSignalExitCode = signal === 'SIGINT' ? 130 : 143;
    process.exitCode = executionSignalExitCode;
    config.abort.abort(new Error(`execution 收到 ${signal}`));
  };
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
}

async function runStackMode(ctx: StackContext): Promise<number> {
  const env: Record<string, string> = {
    E2E_APP_URL: ctx.baseUrl,
    E2E_DATABASE_URL: ctx.database.url,
    E2E_REDIS_URL: ctx.redis.url,
    E2E_ADMIN_USER: config.adminUser,
    E2E_ADMIN_PASSWORD: config.adminPassword,
    ...(EXECUTION_MODE
      ? { E2E_EXECUTION_CONTRACT: join(ctx.runRoot, 'execution-contract.json') }
      : {}),
    ...(config.needFakeModel ? { E2E_FAKE_MODEL_URL: `http://127.0.0.1:${ctx.fakePort}` } : {}),
    ...(SUITE_MODE && !WITH_WORKER ? { E2E_WORKER_PAUSED: '1' } : {}),
  };
  console.log('\n========== 浏览器 E2E 栈已就绪 ==========');
  for (const [k, v] of Object.entries(env)) console.log(`export ${k}=${shellQuote(v)}`);
  console.log(`栈地址：${ctx.baseUrl}\n==========================================`);

  if (MODE === 'stack') {
    console.log('栈常驻中；按 Ctrl-C 结束并清理。');
    await new Promise<void>((resolve) => {
      const stop = () => {
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
        resolve();
      };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    });
    return 0;
  }
  logStep(
    EXECUTION_MODE
      ? '运行浏览器 E2E（e2e.execution.config.ts）'
      : SUITE_MODE
        ? '运行默认 E2E 套件（e2e.config.ts）'
        : '运行浏览器 E2E：tests/channels.e2e.ts',
  );
  if (E2E_RUN_ARGS.length) info(`透传 e2e 参数：${E2E_RUN_ARGS.join(' ')}`);
  const code = await runBrowserE2e(ctx, env, E2E_RUN_ARGS);
  if (code !== 0) console.error(`浏览器 E2E 失败（exit ${code}）`);
  return code;
}

const startedAt = Date.now();
let ctx: StackContext | undefined,
  mainError: unknown,
  browserExitCode = 0;
try {
  loadTestEnv(REPO);
  const adminDatabaseUrl = process.env.DATABASE_URL;
  assert(adminDatabaseUrl, '找到 .env 的 DATABASE_URL（只作为建临时库的管理连接）');
  ctx = await setupStack(config, adminDatabaseUrl);
  if (MODE === 'assert') await runAssertScenario(ctx, startedAt);
  else {
    browserExitCode = await runStackMode(ctx);
    if (browserExitCode !== 0) process.exitCode = browserExitCode;
  }
} catch (err) {
  mainError = err;
} finally {
  if (ctx) {
    if (!config.abort.signal.aborted && (mainError !== undefined || browserExitCode !== 0))
      await printFailureDiagnostics(ctx).catch((err: unknown) =>
        console.error(`失败现场诊断输出出错：${String(err)}`),
      );
    console.log('\n==> 清理');
    try {
      await cleanupStack(ctx);
      console.log('清理完成');
    } catch (err) {
      console.error(`清理失败：${String(err)}`);
      process.exitCode = 1;
    }
  }
}

if (mainError !== undefined) {
  console.error(
    `\n端到端验证失败：${mainError instanceof Error ? mainError.stack : String(mainError)}`,
  );
  process.exitCode = 1;
}
if (executionSignalExitCode !== undefined) process.exitCode = executionSignalExitCode;
