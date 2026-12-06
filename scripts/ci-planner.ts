import { availableParallelism } from 'node:os';

export const BACKEND_PACKAGES = ['shared', 'contract', 'core', 'db', 'sandbox', 'worker', 'api'] as const;
const WORKSPACE_PACKAGES = [...BACKEND_PACKAGES, 'web'] as const;
type WorkspacePackage = (typeof WORKSPACE_PACKAGES)[number];
type CiMode = 'full' | 'fast' | 'changed' | 'changed:fast';

export type StageName =
  | 'lint:fmt'
  | 'lint:oxlint'
  | 'lint:focus'
  | 'lint:design'
  | 'lint:contract'
  | 'lint:db'
  | 'lint:deadcode'
  | 'lint:ratchet'
  | 'lint:lines'
  | 'lint:docs'
  | 'emit:dist'
  | 'typecheck:backend'
  | 'typecheck:web'
  | 'typecheck:scripts'
  | 'typecheck:e2e'
  | 'typecheck:tests'
  | 'formal'
  | 'build:web'
  | 'openui:check'
  | 'test'
  | 'e2e'
  | 'audit:high';

type DirectExecSpec =
  | { kind: 'bun'; args: string[]; cwd?: string; env?: Record<string, string> }
  | { kind: 'bin'; bin: string; args: string[]; cwd?: string; env?: Record<string, string> };

export type PlannedStage = {
  stage: StageName;
  args: string[];
  exec?: DirectExecSpec;
  enabled: boolean;
  skipReason: string | undefined;
  fixHint: string | undefined;
  dependsOn: StageName[];
};

type CiOptions = {
  fast: boolean;
  changed: boolean;
  base: string | undefined;
  json: boolean;
  verbose: boolean;
  e2e: boolean;
  security: boolean;
  noCache: boolean;
  help: boolean;
};

const TEST_CHECKED_PACKAGES: readonly WorkspacePackage[] = ['core', 'sandbox', 'api', 'worker'];
const DIRECT_DEPENDENTS: Record<WorkspacePackage, readonly WorkspacePackage[]> = {
  shared: ['contract', 'core', 'db', 'sandbox', 'worker', 'api', 'web'],
  core: ['db', 'worker', 'api', 'web'],
  contract: ['api', 'web'],
  db: ['worker', 'api'],
  sandbox: [],
  worker: [],
  api: [],
  web: [],
};
const FULL_RUN_CONFIGS = new Set(['package.json', 'bun.lock', 'tsconfig.json', 'tsconfig.base.json', 'bunfig.toml']);
export const SANDBOX_TRIGGERS = new Set(['docker-compose.yml', '.dockerignore', 'scripts/up.sh']);
export const DIST_TOOLING_FILES = new Set(['scripts/emit-backend-dist.ts', 'scripts/check-dist-fresh.ts']);
export const BACKEND_TEST_ENTRIES = new Set([
  ...DIST_TOOLING_FILES,
  'scripts/ci.ts',
  'scripts/ci-planner.ts',
  'scripts/ci-cache.ts',
  'scripts/test-backend.ts',
  'scripts/test-backend-sharded.ts',
  'scripts/test-env.ts',
  'packages/worker/test/setup-env.ts',
  'packages/worker/test/global-setup.ts',
  'packages/worker/test/isolated-db.ts',
]);
const WS_SET = new Set<string>(WORKSPACE_PACKAGES);
const norm = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '');
const isJsOrTs = (f: string) => /\.(?:[cm]?[jt]sx?)$/.test(f);
export const isTsConfig = (f: string) =>
  /^tsconfig(?:\.[^/]+)?\.json$/.test(f) || /^packages\/[^/]+\/tsconfig(?:\.[^/]+)?\.json$/.test(f);
export const isTypeAwareInput = (f: string) =>
  isTsConfig(f) || /^packages\/[^/]+\/package\.json$/.test(f) || f === 'packages/core/src/generated/openui.spec.json';

export function parseCiArgs(argv: readonly string[]): CiOptions {
  const o: CiOptions = {
    fast: false,
    changed: false,
    base: undefined,
    json: false,
    verbose: false,
    e2e: false,
    security: false,
    noCache: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a) continue;
    if (a === '--fast') o.fast = true;
    else if (a === '--json') o.json = true;
    else if (a === '--verbose') o.verbose = true;
    else if (a === '--e2e') o.e2e = true;
    else if (a === '--security') o.security = true;
    else if (a === '--no-cache') o.noCache = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else if (a === '--changed') {
      o.changed = true;
      const next = argv[i + 1];
      if (next && !next.startsWith('-')) {
        o.base = next;
        i += 1;
      }
    } else if (a.startsWith('--changed=')) {
      const val = a.slice('--changed='.length);
      if (!val) throw new Error('Missing base ref after --changed=');
      o.changed = true;
      o.base = val;
    } else throw new Error(`Unknown argument: ${a}`);
  }
  return o;
}

export function parseGitStatusPorcelain(raw: string) {
  const tokens = raw.split('\0');
  const changedFiles: string[] = [];
  const deletedOrRenamedFiles: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const e = tokens[i];
    if (!e || e.length < 4) continue;
    const xy = e.slice(0, 2);
    const p = norm(e.slice(3));
    changedFiles.push(p);
    if (xy.includes('D')) deletedOrRenamedFiles.push(p);
    if (xy.includes('R') || xy.includes('C')) {
      const orig = tokens[++i];
      if (orig && xy.includes('R')) {
        const no = norm(orig);
        changedFiles.push(no);
        deletedOrRenamedFiles.push(no);
      }
    }
  }
  return { changedFiles, deletedOrRenamedFiles };
}

export function parseGitDiffNameStatus(raw: string) {
  const tokens = raw.split('\0');
  const changedFiles: string[] = [];
  const deletedOrRenamedFiles: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const st = tokens[i];
    if (!st) continue;
    const c = st[0];
    if (c === 'R' || c === 'C') {
      const a = tokens[++i];
      const b = tokens[++i];
      if (b) changedFiles.push(norm(b));
      if (c === 'R' && a) {
        const na = norm(a);
        changedFiles.push(na);
        deletedOrRenamedFiles.push(na);
      }
    } else {
      const p = tokens[++i];
      if (p) {
        const np = norm(p);
        changedFiles.push(np);
        if (c === 'D') deletedOrRenamedFiles.push(np);
      }
    }
  }
  return { changedFiles, deletedOrRenamedFiles };
}

function computeAffectedPackages(changed: readonly string[]): WorkspacePackage[] {
  const visited = new Set<WorkspacePackage>();
  const queue: WorkspacePackage[] = [];
  for (const raw of changed) {
    const m = /^packages\/([^/]+)\/(.+)$/.exec(norm(raw));
    if (!m?.[1] || !m[2] || !WS_SET.has(m[1]) || m[2].toLowerCase().endsWith('.md')) continue;
    const pkg = m[1] as WorkspacePackage;
    if (!visited.has(pkg)) {
      visited.add(pkg);
      queue.push(pkg);
    }
  }
  for (let i = 0; i < queue.length; i += 1) {
    const cur = queue[i];
    if (!cur) continue;
    for (const dep of DIRECT_DEPENDENTS[cur]) {
      if (!visited.has(dep)) {
        visited.add(dep);
        queue.push(dep);
      }
    }
  }
  return WORKSPACE_PACKAGES.filter((p) => visited.has(p));
}

const isFormalTrigger = (f: string) =>
  f.startsWith('formal/') ||
  f === 'scripts/verify-formal.ts' ||
  f.startsWith('packages/worker/src/runs/') ||
  f.startsWith('packages/worker/src/scheduling/') ||
  f === 'packages/worker/src/knowledge/scheduler.ts' ||
  f.startsWith('packages/api/src/modules/chat/') ||
  f.startsWith('packages/api/src/modules/runs/') ||
  f.startsWith('packages/db/src/repo/runs') ||
  f.startsWith('packages/db/src/schema');

const isOpenuiTrigger = (f: string) =>
  f.startsWith('packages/web/src/openui/') ||
  f.startsWith('packages/core/src/generated/') ||
  f.startsWith('packages/core/src/openui') ||
  f.startsWith('packages/shared/src/openui/') ||
  f === 'scripts/generate-openui-meta.mjs' ||
  f === 'scripts/check-openui.mjs' ||
  f === 'package.json';

const isDbTrigger = (f: string) =>
  f.startsWith('packages/db/src/schema') ||
  f.startsWith('packages/db/migrations/') ||
  f === 'packages/db/drizzle.config.ts' ||
  f === 'packages/db/package.json' ||
  f.startsWith('packages/shared/src/') ||
  f === 'scripts/check-db-migrations.ts';

export function planCi(input: { options: CiOptions; changedFiles: string[]; deletedOrRenamedFiles?: string[] }) {
  const { options } = input;
  const changedFiles = [...new Set(input.changedFiles.map(norm))].sort();
  const deleted = [...new Set((input.deletedOrRenamedFiles ?? []).map(norm))].sort();
  const mode: CiMode = options.changed ? (options.fast ? 'changed:fast' : 'changed') : options.fast ? 'fast' : 'full';
  const noChanges = options.changed && changedFiles.length === 0;
  const fullRun = !options.changed || changedFiles.some((f) => FULL_RUN_CONFIGS.has(f));
  const affectedPackages = noChanges ? [] : fullRun ? [...WORKSPACE_PACKAGES] : computeAffectedPackages(changedFiles);
  const affSet = new Set<WorkspacePackage>(affectedPackages);
  const anyPkg = affectedPackages.length > 0;
  const webAff = affSet.has('web');
  const anyBackend = BACKEND_PACKAGES.some((p) => affSet.has(p));

  const openuiActive = fullRun || changedFiles.some(isOpenuiTrigger);
  const dbActive = fullRun || changedFiles.some(isDbTrigger);
  const testSupChg = changedFiles.some((f) => f.startsWith('tests/support/'));
  const distToolingChg = changedFiles.some((f) => DIST_TOOLING_FILES.has(f));
  const backendEntryChg = changedFiles.some((f) => BACKEND_TEST_ENTRIES.has(f));
  const sandboxChg = changedFiles.some((f) => SANDBOX_TRIGGERS.has(f));
  const testPkgs = BACKEND_PACKAGES.filter((p) => affSet.has(p) || (p === 'sandbox' && sandboxChg));
  const tcBackend =
    fullRun ||
    anyPkg ||
    dbActive ||
    changedFiles.includes('tsconfig.tests.json') ||
    ((openuiActive || sandboxChg || testSupChg || backendEntryChg) && !options.fast);
  const tcWeb = fullRun || webAff || (openuiActive && !options.fast);
  const testActive = fullRun || testPkgs.length > 0 || testSupChg || backendEntryChg || distToolingChg;
  const emitDistActive = tcBackend || dbActive || webAff || openuiActive || testActive || distToolingChg || options.e2e;
  const coreInTest = testActive && !options.fast && (fullRun || testSupChg || backendEntryChg || affSet.has('core'));
  const testFlags =
    fullRun || testSupChg || backendEntryChg || !testPkgs.length ? [] : [`--packages=${testPkgs.join(',')}`];

  const mk = (
    stage: StageName,
    args: string[],
    active: boolean,
    opts: {
      exec?: DirectExecSpec;
      fastSkipped?: boolean;
      fixHint?: string;
      dependsOn?: StageName[];
    } = {},
  ): PlannedStage => {
    const fastBlocked = Boolean(opts.fastSkipped && options.fast);
    const enabled = !noChanges && active && !fastBlocked;
    return {
      stage,
      args,
      ...(opts.exec ? { exec: opts.exec } : {}),
      enabled,
      skipReason: enabled ? undefined : noChanges ? 'no changes' : fastBlocked ? '--fast' : 'unchanged',
      fixHint: opts.fixHint,
      dependsOn: opts.dependsOn ?? [],
    };
  };
  const bunExec = (...args: string[]): DirectExecSpec => ({ kind: 'bun', args });
  const cpus = availableParallelism();
  const backendThreads = String(Math.max(4, Math.floor(cpus / 2)));
  const checkThreads = String(Math.max(2, Math.floor(cpus / 3)));
  const designThreads = String(Math.max(2, Math.floor(cpus / 4)));

  const stages: PlannedStage[] = [
    mk(
      'lint:fmt',
      ['run', 'fmt:check'],
      fullRun ||
        changedFiles.some((f) => /\.(?:[cm]?[jt]sx?|jsonc?)$/.test(f)) ||
        changedFiles.includes('bunfig.toml') ||
        changedFiles.includes('.gitignore'),
      {
        exec: bunExec('fmt', '--no-script', '--check'),
        fixHint: 'bun run fmt',
      },
    ),
    mk(
      'lint:oxlint',
      ['run', 'lint:oxlint'],
      fullRun ||
        changedFiles.some((f) => isJsOrTs(f) || isTypeAwareInput(f)) ||
        changedFiles.includes('.oxlintrc.json') ||
        changedFiles.includes('.gitignore'),
      {
        exec: {
          kind: 'bin',
          bin: 'node_modules/.bin/oxlint',
          args: [
            '-c',
            '.oxlintrc.json',
            '--disable-nested-config',
            '--report-unused-disable-directives',
            '--type-aware',
            '--max-warnings',
            '0',
            '--threads',
            checkThreads,
          ],
        },
        fixHint: 'bun run lint:fix',
      },
    ),
    mk(
      'lint:focus',
      ['run', 'lint:focus'],
      fullRun || webAff || changedFiles.includes('scripts/check-focus-contract.mjs'),
      { exec: bunExec('scripts/check-focus-contract.mjs') },
    ),
    mk(
      'lint:design',
      ['run', 'lint:design'],
      fullRun || webAff || changedFiles.includes('packages/web/.oxlintrc.json'),
      {
        exec: {
          kind: 'bin',
          bin: 'packages/web/node_modules/.bin/oxlint',
          args: ['--max-warnings', '0', '--threads', designThreads, 'src'],
          cwd: 'packages/web',
        },
      },
    ),
    mk(
      'lint:contract',
      ['run', 'lint:contract'],
      fullRun ||
        anyPkg ||
        changedFiles.includes('Dockerfile') ||
        changedFiles.includes('docker-compose.yml') ||
        changedFiles.includes('scripts/check-project-contract.mjs') ||
        changedFiles.some((f) => f.startsWith('scripts/contract/')),
      { exec: bunExec('scripts/check-project-contract.mjs') },
    ),
    mk('lint:db', ['run', 'lint:db'], dbActive, {
      exec: bunExec('scripts/check-db-migrations.ts'),
      fixHint: 'bun run db:generate',
      dependsOn: ['emit:dist'],
    }),
    mk(
      'lint:deadcode',
      ['run', 'lint:deadcode'],
      fullRun ||
        changedFiles.some(
          (f) => isJsOrTs(f) || f === 'package.json' || f.endsWith('/package.json') || f === 'knip.json',
        ) ||
        deleted.some((f) => /^(?:packages|scripts|tests)\//.test(f)),
      { exec: bunExec('node_modules/knip/bin/knip.js', '--no-progress', '--cache', '--cache-location', '.cache/knip') },
    ),
    mk(
      'lint:ratchet',
      ['run', 'lint:ratchet'],
      fullRun ||
        changedFiles.some(
          (f) => isJsOrTs(f) || f === 'scripts/check-ratchets.mjs' || f === 'scripts/baselines/suppressions.json',
        ),
      { exec: bunExec('scripts/check-ratchets.mjs'), fixHint: 'bun run ratchet:tighten' },
    ),
    mk(
      'lint:lines',
      ['run', 'lint:lines'],
      fullRun ||
        changedFiles.some((f) => /\.(?:[jt]sx?|mjs|json)$/.test(f)) ||
        changedFiles.includes('scripts/check-file-lines.mjs') ||
        changedFiles.includes('scripts/baselines/file-lines.json'),
      { exec: bunExec('scripts/check-file-lines.mjs'), fixHint: 'bun run ratchet:tighten' },
    ),
    mk(
      'lint:docs',
      ['run', 'lint:docs'],
      fullRun ||
        changedFiles.some((f) => f.toLowerCase().endsWith('.md')) ||
        changedFiles.includes('scripts/check-docs.mjs') ||
        deleted.some((f) => /^(?:packages|scripts|tests)\//.test(f)),
      { exec: bunExec('scripts/check-docs.mjs') },
    ),
    mk('emit:dist', ['scripts/emit-backend-dist.ts'], emitDistActive, {
      exec: bunExec('scripts/emit-backend-dist.ts'),
    }),
    mk('typecheck:backend', ['check', '-b', 'tsconfig.json'], tcBackend, {
      exec: bunExec('check', '--threads', backendThreads, '-b', 'tsconfig.json'),
    }),
    mk('typecheck:web', ['run', 'typecheck:web'], tcWeb, {
      exec: bunExec('check', '--threads', checkThreads, '-p', 'packages/web'),
    }),
    mk(
      'typecheck:scripts',
      ['run', 'typecheck:scripts'],
      fullRun ||
        anyPkg ||
        testSupChg ||
        changedFiles.includes('tsconfig.scripts.json') ||
        changedFiles.some((f) => f.startsWith('scripts/')),
      { exec: bunExec('check', '--threads', checkThreads, '-p', 'tsconfig.scripts.json') },
    ),
    mk(
      'typecheck:e2e',
      ['run', 'typecheck:e2e'],
      fullRun ||
        anyBackend ||
        changedFiles.includes('tsconfig.e2e.json') ||
        changedFiles.some((f) => f.startsWith('tests/')),
      { exec: bunExec('check', '--threads', checkThreads, '-p', 'tsconfig.e2e.json') },
    ),
    mk(
      'typecheck:tests',
      ['run', 'typecheck:tests'],
      fullRun || changedFiles.includes('tsconfig.tests.json') || TEST_CHECKED_PACKAGES.some((p) => affSet.has(p)),
      { exec: bunExec('check', '--threads', checkThreads, '-p', 'tsconfig.tests.json') },
    ),
    mk('formal', ['run', 'verify:formal'], fullRun || changedFiles.some(isFormalTrigger), {
      exec: bunExec('scripts/verify-formal.ts'),
      fastSkipped: true,
    }),
    mk('build:web', ['run', '--filter', '@agentport/web', 'build'], fullRun || webAff, {
      exec: {
        kind: 'bin',
        bin: 'packages/web/node_modules/.bin/vite',
        args: ['build'],
        cwd: 'packages/web',
        env: { NODE_ENV: 'production' },
      },
      fastSkipped: true,
      dependsOn: ['emit:dist'],
    }),
    mk(
      'openui:check',
      coreInTest ? ['run', 'openui:check', '--', '--no-tests'] : ['run', 'openui:check'],
      openuiActive,
      {
        exec: bunExec('scripts/check-openui.mjs', ...(coreInTest ? ['--no-tests'] : [])),
        fastSkipped: true,
        fixHint: 'bun run openui:spec',
        dependsOn: ['emit:dist'],
      },
    ),
    mk('test', ['run', 'test:sharded', ...testFlags], testActive, {
      exec: bunExec('scripts/test-backend-sharded.ts', ...testFlags),
      fastSkipped: true,
      dependsOn: ['emit:dist'],
    }),
  ];

  if (options.e2e) {
    stages.push(
      mk('e2e', ['run', 'e2e:suite'], true, {
        fastSkipped: true,
        dependsOn: [
          'emit:dist',
          'typecheck:backend',
          'typecheck:web',
          'typecheck:e2e',
          'build:web',
          'openui:check',
          'test',
        ],
      }),
    );
  }
  if (options.security) {
    stages.push(
      mk('audit:high', ['run', 'audit:high'], true, {
        exec: bunExec('audit', '--audit-level=high', '--registry', 'https://registry.npmjs.org'),
        fixHint: 'bun audit --registry https://registry.npmjs.org',
      }),
    );
  }
  return { mode, fullRun, changedFiles, affectedPackages, stages };
}
