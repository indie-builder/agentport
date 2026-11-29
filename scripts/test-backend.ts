import { existsSync, statSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { UNAVAILABLE } from '../packages/worker/test/global-setup.js';
import { BACKEND_DIST_PACKAGES, ensureDistFresh } from './check-dist-fresh.js';
import { isPureUnitTestPath } from './test-backend-sharded.js';
import { loadTestEnv } from './test-env.js';

const BUN_TEST_VALUE_FLAGS = new Set([
  '--timeout',
  '--rerun-each',
  '--retry',
  '--seed',
  '--coverage-reporter',
  '--coverage-dir',
  '-t',
  '--test-name-pattern',
  '--reporter',
  '--reporter-outfile',
  '--max-concurrency',
  '--path-ignore-patterns',
  '--changed',
  '--parallel',
  '--parallel-delay',
  '--shard',
  '--timings',
  '--cwd',
  '--preload',
  '-r',
  '--env-file',
]);

function collectExplicitTargets(args: readonly string[]): string[] {
  const targets: string[] = [];
  let afterSeparator = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (afterSeparator) {
      targets.push(arg);
      continue;
    }
    if (arg === '--') {
      afterSeparator = true;
      continue;
    }
    if (arg.startsWith('-')) {
      if (!arg.includes('=')) {
        const next = args[i + 1];
        if (arg === '--bail') {
          if (next !== undefined && /^\d+$/.test(next)) i += 1;
        } else if (BUN_TEST_VALUE_FLAGS.has(arg) && next !== undefined) {
          i += 1;
        }
      }
      continue;
    }
    targets.push(arg);
  }
  return targets;
}

const root = Bun.fileURLToPath(new URL('..', import.meta.url));
process.chdir(root);

const rawArgs = process.argv.slice(2);
const autoBuild = rawArgs.includes('--auto-build');
const args = rawArgs.filter((arg) => arg !== '--auto-build');

try {
  ensureDistFresh({ root, packages: BACKEND_DIST_PACKAGES, autoBuild });
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

const explicitTargets = collectExplicitTargets(args);
const allPureUnit =
  explicitTargets.length > 0 &&
  explicitTargets.every((target) =>
    isPureUnitTestPath(relative(root, resolve(root, target)).replace(/\\/g, '/')),
  );
const hasWatch = args.includes('--watch') || args.includes('--watch=true');
const hasParallel = args.some((arg) => arg === '--parallel' || arg.startsWith('--parallel='));
const singleTargetPath =
  explicitTargets.length === 1 && explicitTargets[0] !== undefined
    ? resolve(root, explicitTargets[0])
    : null;
const isSingleFile =
  !hasWatch &&
  singleTargetPath !== null &&
  existsSync(singleTargetPath) &&
  statSync(singleTargetPath).isFile();
const parallelArgs = hasParallel ? [] : [`--parallel=${isSingleFile ? 1 : 2}`];

let child: ReturnType<typeof Bun.spawn> | undefined;
let interrupted: 'SIGINT' | 'SIGTERM' | undefined;
const interrupt = (signal: 'SIGINT' | 'SIGTERM') => {
  interrupted = signal;
  child?.kill(signal);
};
process.on('SIGINT', interrupt);
process.on('SIGTERM', interrupt);

let code = 1;
try {
  if (allPureUnit) {
    if (!interrupted) {
      child = Bun.spawn(
        [process.execPath, 'test', '--isolate', ...parallelArgs, '--timeout=20000', ...args],
        {
          cwd: root,
          env: {
            ...process.env,
            ...UNAVAILABLE,
            AGENTPORT_BACKEND_TEST: '1',
            AGENTPORT_ISOLATED_DB: '0',
          },
          stdin: 'inherit',
          stdout: 'inherit',
          stderr: 'inherit',
        },
      );
      code = await child.exited;
    }
  } else {
    loadTestEnv(root);
    const { default: setup } = await import('../packages/worker/test/global-setup.js');
    const infra = await setup();
    try {
      if (!interrupted) {
        const isolatedDb =
          isSingleFile && infra.env.DATABASE_URL !== UNAVAILABLE.DATABASE_URL ? '1' : '0';

        child = Bun.spawn(
          [process.execPath, 'test', '--isolate', ...parallelArgs, '--timeout=20000', ...args],
          {
            cwd: root,
            env: {
              ...process.env,
              ...infra.env,
              AGENTPORT_BACKEND_TEST: '1',
              AGENTPORT_ISOLATED_DB: isolatedDb,
            },
            stdin: 'inherit',
            stdout: 'inherit',
            stderr: 'inherit',
          },
        );
        code = await child.exited;
      }
    } finally {
      await infra.close();
    }
  }
} catch (error) {
  console.error(error);
  code = 1;
} finally {
  process.off('SIGINT', interrupt);
  process.off('SIGTERM', interrupt);
}
process.exitCode = interrupted === 'SIGINT' ? 130 : interrupted === 'SIGTERM' ? 143 : code;
