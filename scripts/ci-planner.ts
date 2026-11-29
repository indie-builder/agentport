import { isBackupTestFile, isDockerTestFile } from './test-backend-sharded.js';

const WORKSPACE_PACKAGES = [
  'shared',
  'contract',
  'core',
  'db',
  'sandbox',
  'worker',
  'api',
  'web',
] as const;
type WorkspacePackage = (typeof WORKSPACE_PACKAGES)[number];
type CiMode = 'full' | 'fast' | 'changed' | 'changed:fast';

export type StageName =
  | 'lint:biome'
  | 'lint:focus'
  | 'lint:design'
  | 'lint:contract'
  | 'lint:db'
  | 'lint:deadcode'
  | 'lint:ratchet'
  | 'lint:lines'
  | 'lint:docs'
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

type CiOptions = {
  fast: boolean;
  changed: boolean;
  base: string | undefined;
  json: boolean;
  verbose: boolean;
  e2e: boolean;
  security: boolean;
  help: boolean;
};
export type PlannedStage = {
  stage: StageName;
  args: string[];
  enabled: boolean;
  skipReason: string | undefined;
  fixHint: string | undefined;
  dependsOn: StageName[];
};

const BACKEND_PACKAGES = WORKSPACE_PACKAGES.slice(0, 7) as readonly WorkspacePackage[];
const TEST_CHECKED_PACKAGES: readonly WorkspacePackage[] = ['core', 'sandbox', 'api', 'worker'];
const DIRECT_DEPENDENTS: Partial<Record<WorkspacePackage, readonly WorkspacePackage[]>> = {
  shared: ['contract', 'core', 'db', 'sandbox', 'worker', 'api', 'web'],
  core: ['db', 'worker', 'api', 'web'],
  contract: ['api', 'web'],
  db: ['worker', 'api'],
};
const FULL_RUN_CONFIG_FILES = new Set(
  'package.json bun.lock tsconfig.json tsconfig.base.json bunfig.toml'.split(' '),
);
const WORKSPACE_PACKAGE_SET = new Set<string>(WORKSPACE_PACKAGES);
const norm = (p: string): string => p.replace(/\\/g, '/').replace(/^\.\//, '');

const TC_DEP: StageName[] = ['typecheck:backend'];
const STAGE_META: Partial<
  Record<StageName, { args?: string[]; deps?: StageName[]; fix?: string; fast?: boolean }>
> = {
  'lint:biome': { args: ['run', 'lint'], fix: 'bun run lint:fix' },
  'lint:db': { deps: TC_DEP, fix: 'bun run db:generate' },
  'lint:ratchet': { fix: 'bun run ratchet:tighten' },
  'lint:lines': { fix: 'bun run ratchet:tighten' },
  'typecheck:web': { deps: TC_DEP },
  'typecheck:scripts': { deps: TC_DEP },
  'typecheck:e2e': { deps: TC_DEP },
  'typecheck:tests': { deps: TC_DEP },
  formal: { args: ['run', 'verify:formal'], fast: true },
  'build:web': { args: ['run', '--filter', '@agentport/web', 'build'], deps: TC_DEP, fast: true },
  'openui:check': { deps: TC_DEP, fix: 'bun run openui:spec', fast: true },
  test: { deps: TC_DEP, fast: true },
  e2e: {
    args: ['run', 'e2e:suite'],
    deps: [
      'typecheck:backend',
      'typecheck:web',
      'typecheck:e2e',
      'build:web',
      'openui:check',
      'test',
    ],
    fast: true,
  },
  'audit:high': { fix: 'bun audit --registry https://registry.npmjs.org' },
};

export const parseCiArgs = (argv: readonly string[]): CiOptions => {
  const opts: CiOptions = {
    fast: false,
    changed: false,
    base: undefined,
    json: false,
    verbose: false,
    e2e: false,
    security: false,
    help: false,
  };
  const flags: Record<string, 'fast' | 'json' | 'verbose' | 'e2e' | 'security' | 'help'> = {
    '--fast': 'fast',
    '--json': 'json',
    '--verbose': 'verbose',
    '--e2e': 'e2e',
    '--security': 'security',
    '--help': 'help',
    '-h': 'help',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    const key = flags[arg];
    if (key) opts[key] = true;
    else if (arg === '--changed') {
      opts.changed = true;
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        opts.base = next;
        i += 1;
      }
    } else if (arg.startsWith('--changed=')) {
      opts.changed = true;
      const val = arg.slice(10);
      if (!val) throw new Error('Missing base ref after --changed=');
      opts.base = val;
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
};

function collectGitPaths(raw: string, mode: 'status' | 'diff') {
  const tokens = raw.split('\0');
  const changedFiles: string[] = [];
  const deletedOrRenamedFiles: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const head = tokens[i];
    if (!head || (mode === 'status' && head.length < 4)) continue;
    const code = mode === 'status' ? head.slice(0, 2) : (head[0] ?? '');
    if (code.includes('R') || code.includes('C')) {
      const a = mode === 'status' ? head.slice(3) : tokens[++i];
      const b = tokens[++i];
      if (a) {
        changedFiles.push(norm(a));
        if (code.includes('R') && mode === 'diff') deletedOrRenamedFiles.push(norm(a));
      }
      if (b) {
        changedFiles.push(norm(b));
        if (code.includes('R') && mode === 'status') deletedOrRenamedFiles.push(norm(b));
      }
    } else {
      const f = mode === 'status' ? head.slice(3) : tokens[++i];
      if (f) {
        changedFiles.push(norm(f));
        if (code.includes('D')) deletedOrRenamedFiles.push(norm(f));
      }
    }
  }
  return { changedFiles, deletedOrRenamedFiles };
}

export const parseGitStatusPorcelain = (raw: string) => collectGitPaths(raw, 'status');
export const parseGitDiffNameStatus = (raw: string) => collectGitPaths(raw, 'diff');

const computeAffectedPackages = (changedFiles: readonly string[]): WorkspacePackage[] => {
  const direct = new Set<WorkspacePackage>();
  for (const rawFile of changedFiles) {
    const m = /^packages\/([^/]+)\/(.+)$/.exec(norm(rawFile));
    if (m?.[1] && m[2] && WORKSPACE_PACKAGE_SET.has(m[1]) && !m[2].toLowerCase().endsWith('.md'))
      direct.add(m[1] as WorkspacePackage);
  }
  const visited = new Set<WorkspacePackage>(direct);
  const queue = [...direct];
  for (const current of queue) {
    for (const dep of DIRECT_DEPENDENTS[current] ?? []) {
      if (!visited.has(dep)) {
        visited.add(dep);
        queue.push(dep);
      }
    }
  }
  return WORKSPACE_PACKAGES.filter((pkg) => visited.has(pkg));
};

const FORMAL_RE =
  /^(?:formal\/|scripts\/verify-formal\.ts$|packages\/worker\/src\/(?:runs\/|scheduling\/|knowledge\/scheduler\.ts$)|packages\/api\/src\/modules\/(?:chat|runs)\/|packages\/db\/src\/(?:repo\/runs|schema))/;
const OPENUI_RE =
  /^(?:packages\/web\/src\/openui\/|packages\/core\/src\/(?:generated\/|openui)|packages\/shared\/src\/openui\/|scripts\/(?:generate-openui-meta\.mjs|check-openui\.mjs)$|package\.json$)/;
const DB_RE =
  /^(?:packages\/db\/(?:src\/schema|migrations\/|(?:drizzle\.config\.ts|package\.json)$)|packages\/shared\/src\/|scripts\/check-db-migrations\.ts$)/;
const DOCKER_RE =
  /^(?:Dockerfile$|packages\/sandbox\/|packages\/worker\/src\/(?:sandbox|runtime-environments)\/|packages\/shared\/src\/(?:sandbox|runtime-environment)|packages\/api\/src\/(?:modules\/chat\/use-cases\.ts|queue\/session-cleanup\.ts)$|packages\/worker\/test\/fixtures\/(?:session-sandbox-|session-task\.mjs$))/;
const BACKUP_RE =
  /^(?:docker-compose\.yml$|scripts\/(?:backup|restore)|packages\/worker\/test\/fixtures\/backup-script-harness\.ts$)/;
const SANDBOX_CONTRACT_FILES = new Set(['docker-compose.yml', '.dockerignore', 'scripts/up.sh']);
const BACKEND_TEST_ENTRIES = new Set(
  'scripts/test-backend.ts scripts/test-backend-sharded.ts scripts/test-env.ts packages/worker/test/setup-env.ts packages/worker/test/global-setup.ts packages/worker/test/isolated-db.ts'.split(
    ' ',
  ),
);

function buildBackendTestArgs(
  fullRun: boolean,
  pkgs: readonly WorkspacePackage[],
  workerAffected: boolean,
  supportOrEntry: boolean,
  dockerActive: boolean,
  backupActive: boolean,
): string[] {
  if (fullRun) return ['run', 'test:sharded'];
  if (supportOrEntry)
    return [
      'run',
      'test:sharded',
      ...(dockerActive ? [] : ['--exclude-docker']),
      ...(backupActive ? [] : ['--exclude-backup']),
    ];
  if (pkgs.length > 0) {
    return [
      'run',
      'test:sharded',
      `--packages=${pkgs.join(',')}`,
      ...(!dockerActive ? ['--exclude-docker'] : !workerAffected ? ['--only-docker'] : []),
      ...(!backupActive ? ['--exclude-backup'] : !workerAffected ? ['--only-backup'] : []),
    ];
  }
  return [
    'run',
    'test:sharded',
    ...(dockerActive ? ['--only-docker'] : []),
    ...(backupActive ? ['--only-backup'] : []),
  ];
}

export const planCi = (input: {
  options: CiOptions;
  changedFiles: string[];
  deletedOrRenamedFiles?: string[];
}) => {
  const { options } = input;
  const changedFiles = [...new Set(input.changedFiles.map(norm))].sort();
  const deleted = [...new Set((input.deletedOrRenamedFiles ?? []).map(norm))].sort();
  const mode: CiMode = options.changed
    ? options.fast
      ? 'changed:fast'
      : 'changed'
    : options.fast
      ? 'fast'
      : 'full';
  const noChanges = options.changed && changedFiles.length === 0;
  const fullRun = !options.changed || changedFiles.some((f) => FULL_RUN_CONFIG_FILES.has(f));
  const affectedPackages = noChanges
    ? []
    : fullRun
      ? [...WORKSPACE_PACKAGES]
      : computeAffectedPackages(changedFiles);

  const affectedSet = new Set<WorkspacePackage>(affectedPackages);
  const anyPkg = affectedPackages.length > 0;
  const anyBackend = BACKEND_PACKAGES.some((pkg) => affectedSet.has(pkg));
  const webAffected = affectedSet.has('web');
  const has = (re: RegExp) => changedFiles.some((f) => re.test(f));

  const openuiActive = fullRun || has(OPENUI_RE);
  const dbActive = fullRun || has(DB_RE);
  const dockerActive = changedFiles.some((f) => DOCKER_RE.test(f) || isDockerTestFile(f));
  const backupActive = changedFiles.some((f) => BACKUP_RE.test(f) || isBackupTestFile(f));
  const testSupport = has(/^tests\/support\//);
  const entryChanged = changedFiles.some((f) => BACKEND_TEST_ENTRIES.has(f));
  const sandboxChanged = changedFiles.some((f) => SANDBOX_CONTRACT_FILES.has(f));
  const testBackendPkgs = BACKEND_PACKAGES.filter(
    (p) => affectedSet.has(p) || (p === 'sandbox' && sandboxChanged),
  );
  const typecheckBackendActive =
    fullRun ||
    anyPkg ||
    dbActive ||
    changedFiles.includes('tsconfig.tests.json') ||
    ((openuiActive ||
      dockerActive ||
      backupActive ||
      sandboxChanged ||
      testSupport ||
      entryChanged) &&
      !options.fast);
  const testActive =
    fullRun ||
    testBackendPkgs.length > 0 ||
    testSupport ||
    entryChanged ||
    dockerActive ||
    backupActive;
  const coreInTest =
    testActive &&
    !options.fast &&
    (fullRun || testSupport || entryChanged || affectedSet.has('core'));
  const deletedRepoFile = deleted.some((f) => /^(?:packages|scripts|tests)\//.test(f));
  const jsOrTs = has(/\.(?:[cm]?[jt]sx?)$/);

  const entries: [StageName, boolean, string[]?][] = [
    ['lint:biome', fullRun || has(/\.(?:[cm]?[jt]sx?|jsonc?)$/)],
    ['lint:focus', fullRun || webAffected || has(/^scripts\/check-focus-contract\.mjs$/)],
    ['lint:design', fullRun || webAffected || has(/^packages\/web\/\.oxlintrc\.json$/)],
    [
      'lint:contract',
      fullRun ||
        anyPkg ||
        has(/^(?:Dockerfile$|scripts\/(?:check-project-contract\.mjs$|contract\/))/),
    ],
    ['lint:db', dbActive],
    [
      'lint:deadcode',
      fullRun || deletedRepoFile || jsOrTs || has(/(?:(?:^|\/)package\.json|^knip\.json)$/),
    ],
    [
      'lint:ratchet',
      fullRun || jsOrTs || has(/^scripts\/(?:check-ratchets\.mjs|baselines\/suppressions\.json)$/),
    ],
    [
      'lint:lines',
      fullRun ||
        has(
          /(?:\.(?:[jt]sx?|mjs|json)|^scripts\/(?:check-file-lines\.mjs|baselines\/file-lines\.json))$/,
        ),
    ],
    ['lint:docs', fullRun || deletedRepoFile || has(/(?:\.md$|^scripts\/check-docs\.mjs$)/i)],
    ['typecheck:backend', typecheckBackendActive],
    ['typecheck:web', fullRun || webAffected || (openuiActive && !options.fast)],
    [
      'typecheck:scripts',
      fullRun || anyPkg || testSupport || has(/^(?:tsconfig\.scripts\.json$|scripts\/)/),
    ],
    ['typecheck:e2e', fullRun || anyBackend || has(/^(?:tsconfig\.e2e\.json$|tests\/)/)],
    [
      'typecheck:tests',
      fullRun ||
        has(/^tsconfig\.tests\.json$/) ||
        TEST_CHECKED_PACKAGES.some((p) => affectedSet.has(p)),
    ],
    ['formal', fullRun || has(FORMAL_RE)],
    ['build:web', fullRun || webAffected],
    [
      'openui:check',
      openuiActive,
      coreInTest ? ['run', 'openui:check', '--', '--no-tests'] : ['run', 'openui:check'],
    ],
    [
      'test',
      testActive,
      buildBackendTestArgs(
        fullRun,
        testBackendPkgs,
        affectedSet.has('worker'),
        testSupport || entryChanged,
        dockerActive,
        backupActive,
      ),
    ],
    ...(options.e2e ? [['e2e', true] as [StageName, boolean]] : []),
    ...(options.security ? [['audit:high', true] as [StageName, boolean]] : []),
  ];

  const stages: PlannedStage[] = entries.map(([stage, active, customArgs]) => {
    const meta = STAGE_META[stage] ?? {};
    const fastBlocked = Boolean(meta.fast && options.fast);
    const enabled = !noChanges && active && !fastBlocked;
    return {
      stage,
      args: customArgs ?? meta.args ?? ['run', stage],
      enabled,
      skipReason: enabled
        ? undefined
        : noChanges
          ? 'no changes'
          : fastBlocked
            ? '--fast'
            : 'unchanged',
      fixHint: meta.fix,
      dependsOn: meta.deps ?? [],
    };
  });

  return { mode, fullRun, changedFiles, affectedPackages, stages };
};
