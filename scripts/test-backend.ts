import { existsSync, statSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { UNAVAILABLE } from '../packages/worker/test/global-setup.js';
import { BACKEND_DIST_PACKAGES, ensureDistFresh } from './check-dist-fresh.js';
import { isPureUnitTestPath } from './test-backend-sharded.js';
import { loadTestEnv } from './test-env.js';

const VALUE_FLAGS = new Set([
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

function collectTargets(args: readonly string[]): string[] {
  const targets: string[] = [];
  let afterSep = false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (!a) continue;
    if (afterSep) targets.push(a);
    else if (a === '--') afterSep = true;
    else if (a.startsWith('-')) {
      if (!a.includes('=')) {
        const next = args[i + 1];
        if (
          (a === '--bail' && next && /^\d+$/.test(next)) ||
          (VALUE_FLAGS.has(a) && next !== undefined)
        )
          i += 1;
      }
    } else targets.push(a);
  }
  return targets;
}

const root = Bun.fileURLToPath(new URL('..', import.meta.url));
process.chdir(root);
const rawArgs = process.argv.slice(2);
const autoBuild = rawArgs.includes('--auto-build');
const args = rawArgs.filter((a) => a !== '--auto-build');

try {
  ensureDistFresh({ root, packages: BACKEND_DIST_PACKAGES, autoBuild });
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}

const targets = collectTargets(args);
const allPure =
  targets.length > 0 &&
  targets.every((t) => isPureUnitTestPath(relative(root, resolve(root, t)).replace(/\\/g, '/')));
const hasWatch = args.includes('--watch') || args.includes('--watch=true');
const hasParallel = args.some((a) => a === '--parallel' || a.startsWith('--parallel='));
const singlePath = targets.length === 1 && targets[0] ? resolve(root, targets[0]) : null;
const isSingleFile =
  !hasWatch && singlePath !== null && existsSync(singlePath) && statSync(singlePath).isFile();
const parallelArgs = hasParallel ? [] : [`--parallel=${isSingleFile ? 1 : 2}`];

let child: ReturnType<typeof Bun.spawn> | undefined;
let interrupted: 'SIGINT' | 'SIGTERM' | undefined;
const onSig = (sig: 'SIGINT' | 'SIGTERM') => {
  interrupted = sig;
  child?.kill(sig);
};
process.on('SIGINT', onSig);
process.on('SIGTERM', onSig);

const spawnTest = (env: Record<string, string | undefined>) => {
  child = Bun.spawn(
    [process.execPath, 'test', '--isolate', ...parallelArgs, '--timeout=20000', ...args],
    {
      cwd: root,
      env,
      stdin: 'inherit',
      stdout: 'inherit',
      stderr: 'inherit',
    },
  );
  return child.exited;
};

let code = 1;
try {
  if (allPure) {
    if (!interrupted)
      code = await spawnTest({
        ...process.env,
        ...UNAVAILABLE,
        AGENTPORT_BACKEND_TEST: '1',
        AGENTPORT_ISOLATED_DB: '0',
      });
  } else {
    loadTestEnv(root);
    const { default: setup } = await import('../packages/worker/test/global-setup.js');
    const infra = await setup();
    try {
      if (!interrupted) {
        const isolated =
          isSingleFile && infra.env.DATABASE_URL !== UNAVAILABLE.DATABASE_URL ? '1' : '0';
        code = await spawnTest({
          ...process.env,
          ...infra.env,
          AGENTPORT_BACKEND_TEST: '1',
          AGENTPORT_ISOLATED_DB: isolated,
        });
      }
    } finally {
      await infra.close();
    }
  }
} catch (err) {
  console.error(err);
  code = 1;
} finally {
  process.off('SIGINT', onSig);
  process.off('SIGTERM', onSig);
}
process.exitCode = interrupted === 'SIGINT' ? 130 : interrupted === 'SIGTERM' ? 143 : code;
