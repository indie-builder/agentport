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

export type WorkspacePackage = (typeof WORKSPACE_PACKAGES)[number];

type CiMode = 'full' | 'fast' | 'changed' | 'changed:fast';

export type StageName =
  | 'lint:biome'
  | 'lint:focus'
  | 'lint:design'
  | 'lint:contract'
  | 'lint:contract:test'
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
  | 'openui:audit'
  | 'test'
  | 'test:web'
  | 'scripts:test'
  | 'e2e'
  | 'audit:high';

export type CiOptions = {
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

export type CiPlanInput = {
  options: CiOptions;
  changedFiles: string[];
  deletedOrRenamedFiles?: string[];
  resolvedBase?: string | undefined;
};

export type CiPlan = {
  mode: CiMode;
  fullRun: boolean;
  changedFiles: string[];
  affectedPackages: WorkspacePackage[];
  stages: PlannedStage[];
};

const BACKEND_PACKAGES: readonly WorkspacePackage[] = [
  'shared',
  'contract',
  'core',
  'db',
  'sandbox',
  'worker',
  'api',
];

const TEST_CHECKED_PACKAGES: readonly WorkspacePackage[] = [
  'shared',
  'contract',
  'core',
  'db',
  'sandbox',
  'api',
  'worker',
  'web',
];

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

const FULL_RUN_CONFIG_FILES = new Set([
  'package.json',
  'bun.lock',
  'tsconfig.json',
  'tsconfig.base.json',
  'bunfig.toml',
]);

const WORKSPACE_PACKAGE_SET = new Set<string>(WORKSPACE_PACKAGES);

const isWorkspacePackage = (value: string): value is WorkspacePackage =>
  WORKSPACE_PACKAGE_SET.has(value);

const normalizeRepoPath = (filePath: string): string =>
  filePath.replace(/\\/g, '/').replace(/^\.\//, '');

export const parseCiArgs = (argv: readonly string[]): CiOptions => {
  const options: CiOptions = {
    fast: false,
    changed: false,
    base: undefined,
    json: false,
    verbose: false,
    e2e: false,
    security: false,
    help: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (arg === '--fast') {
      options.fast = true;
    } else if (arg === '--json') {
      options.json = true;
    } else if (arg === '--verbose') {
      options.verbose = true;
    } else if (arg === '--e2e') {
      options.e2e = true;
    } else if (arg === '--security') {
      options.security = true;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--changed') {
      options.changed = true;
      const next = argv[index + 1];
      if (next !== undefined && !next.startsWith('-')) {
        options.base = next;
        index += 1;
      }
    } else if (arg.startsWith('--changed=')) {
      options.changed = true;
      const value = arg.slice('--changed='.length);
      if (value.length === 0) {
        throw new Error('Missing base ref after --changed=');
      }
      options.base = value;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
};

export const parseGitStatusPorcelain = (
  raw: string,
): { changedFiles: string[]; deletedOrRenamedFiles: string[] } => {
  const tokens = raw.split('\0');
  const changedFiles: string[] = [];
  const deletedOrRenamedFiles: string[] = [];

  for (let index = 0; index < tokens.length; index += 1) {
    const entry = tokens[index];
    if (!entry || entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const filePath = normalizeRepoPath(entry.slice(3));
    changedFiles.push(filePath);
    if (xy.includes('D')) {
      deletedOrRenamedFiles.push(filePath);
    }
    if (xy.includes('R') || xy.includes('C')) {
      const origPath = tokens[index + 1];
      if (origPath) {
        const normalizedOrig = normalizeRepoPath(origPath);
        index += 1;
        if (xy.includes('R')) {
          changedFiles.push(normalizedOrig);
          deletedOrRenamedFiles.push(normalizedOrig);
        }
      }
    }
  }

  return { changedFiles, deletedOrRenamedFiles };
};

export const parseGitDiffNameStatus = (
  raw: string,
): { changedFiles: string[]; deletedOrRenamedFiles: string[] } => {
  const tokens = raw.split('\0');
  const changedFiles: string[] = [];
  const deletedOrRenamedFiles: string[] = [];

  for (let index = 0; index < tokens.length; index += 1) {
    const status = tokens[index];
    if (!status) continue;
    const code = status[0];
    if (code === 'R' || code === 'C') {
      const firstPath = tokens[index + 1];
      const secondPath = tokens[index + 2];
      index += 2;
      if (secondPath) {
        changedFiles.push(normalizeRepoPath(secondPath));
      }
      if (code === 'R' && firstPath) {
        const normalizedOld = normalizeRepoPath(firstPath);
        changedFiles.push(normalizedOld);
        deletedOrRenamedFiles.push(normalizedOld);
      }
    } else {
      const filePath = tokens[index + 1];
      index += 1;
      if (filePath) {
        const normalized = normalizeRepoPath(filePath);
        changedFiles.push(normalized);
        if (code === 'D') {
          deletedOrRenamedFiles.push(normalized);
        }
      }
    }
  }

  return { changedFiles, deletedOrRenamedFiles };
};

export const computeAffectedPackages = (changedFiles: readonly string[]): WorkspacePackage[] => {
  const direct = new Set<WorkspacePackage>();
  for (const rawFile of changedFiles) {
    const file = normalizeRepoPath(rawFile);
    const match = /^packages\/([^/]+)\/(.+)$/.exec(file);
    if (!match) continue;
    const pkg = match[1];
    const rest = match[2];
    if (!pkg || !rest || !isWorkspacePackage(pkg)) continue;
    if (rest.toLowerCase().endsWith('.md')) continue;
    direct.add(pkg);
  }

  const visited = new Set<WorkspacePackage>(direct);
  const queue: WorkspacePackage[] = [...direct];
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current) continue;
    for (const dependent of DIRECT_DEPENDENTS[current]) {
      if (!visited.has(dependent)) {
        visited.add(dependent);
        queue.push(dependent);
      }
    }
  }

  return WORKSPACE_PACKAGES.filter((pkg) => visited.has(pkg));
};

const isFormalTriggerFile = (file: string): boolean =>
  file.startsWith('formal/') ||
  file === 'scripts/verify-formal.ts' ||
  file.startsWith('packages/worker/src/runs/') ||
  file.startsWith('packages/worker/src/scheduling/') ||
  file === 'packages/worker/src/knowledge/scheduler.ts' ||
  file.startsWith('packages/api/src/modules/chat/') ||
  file.startsWith('packages/api/src/modules/runs/') ||
  file.startsWith('packages/db/src/repo/runs') ||
  file.startsWith('packages/db/src/schema');

const isOpenuiCheckTriggerFile = (file: string): boolean =>
  file.startsWith('packages/web/src/openui/') ||
  file.startsWith('packages/core/src/generated/') ||
  file.startsWith('packages/core/src/openui') ||
  file.startsWith('packages/shared/src/openui/') ||
  file === 'scripts/generate-openui-meta.mjs' ||
  file === 'scripts/check-openui.mjs' ||
  file === 'package.json';

const isDbMigrationTriggerFile = (file: string): boolean =>
  file.startsWith('packages/db/src/schema') ||
  file.startsWith('packages/db/migrations/') ||
  file === 'packages/db/drizzle.config.ts' ||
  file === 'packages/db/package.json' ||
  file.startsWith('packages/shared/src/') ||
  file === 'scripts/check-db-migrations.ts';

const isScriptsTestTriggerFile = (file: string): boolean =>
  /^scripts\/ci[^/]*\.ts$/.test(file) ||
  file === 'scripts/check-file-lines.mjs' ||
  file.startsWith('scripts/check-ratchets') ||
  file.startsWith('scripts/check-dist-fresh') ||
  file.startsWith('scripts/check-db-migrations') ||
  file.startsWith('scripts/test-backend-sharded') ||
  file.startsWith('scripts/test-env') ||
  file.startsWith('scripts/baselines/');

const isDockerTestTriggerFile = (file: string): boolean =>
  file === 'Dockerfile' ||
  file.startsWith('packages/sandbox/') ||
  file.startsWith('packages/worker/src/sandbox/') ||
  file.startsWith('packages/worker/src/runtime-environments/') ||
  file.startsWith('packages/shared/src/sandbox') ||
  file.startsWith('packages/shared/src/runtime-environment') ||
  file === 'packages/api/src/modules/chat/use-cases.ts' ||
  file === 'packages/api/src/queue/session-cleanup.ts' ||
  isDockerTestFile(file) ||
  file.startsWith('packages/worker/test/fixtures/session-sandbox-') ||
  file === 'packages/worker/test/fixtures/session-task.mjs';

const isBackupTestTriggerFile = (file: string): boolean =>
  file === 'docker-compose.yml' ||
  file.startsWith('scripts/backup') ||
  file.startsWith('scripts/restore') ||
  isBackupTestFile(file) ||
  file === 'packages/worker/test/fixtures/backup-script-harness.ts';

const SANDBOX_CONTRACT_TRIGGER_FILES = new Set([
  'docker-compose.yml',
  '.dockerignore',
  'scripts/up.sh',
]);

const buildBackendTestArgs = ({
  fullRun,
  affectedBackendPackages,
  workerAffected,
  testSupportChanged,
  backendTestEntryChanged,
  dockerTestActive,
  backupTestActive,
}: {
  fullRun: boolean;
  affectedBackendPackages: readonly WorkspacePackage[];
  workerAffected: boolean;
  testSupportChanged: boolean;
  backendTestEntryChanged: boolean;
  dockerTestActive: boolean;
  backupTestActive: boolean;
}): string[] => {
  if (fullRun) return ['run', 'test:sharded'];
  if (testSupportChanged || backendTestEntryChanged) {
    return [
      'run',
      'test:sharded',
      ...(dockerTestActive ? [] : ['--exclude-docker']),
      ...(backupTestActive ? [] : ['--exclude-backup']),
    ];
  }
  if (affectedBackendPackages.length > 0) {
    const args = ['run', 'test:sharded', `--packages=${affectedBackendPackages.join(',')}`];
    if (!dockerTestActive) args.push('--exclude-docker');
    else if (!workerAffected) args.push('--only-docker');
    if (!backupTestActive) args.push('--exclude-backup');
    else if (!workerAffected) args.push('--only-backup');
    return args;
  }
  return [
    'run',
    'test:sharded',
    ...(dockerTestActive ? ['--only-docker'] : []),
    ...(backupTestActive ? ['--only-backup'] : []),
  ];
};

const BACKEND_TEST_ENTRYPOINT_FILES = new Set([
  'scripts/test-backend.ts',
  'scripts/test-backend-sharded.ts',
  'scripts/test-env.ts',
  'packages/worker/test/setup-env.ts',
  'packages/worker/test/global-setup.ts',
  'packages/worker/test/isolated-db.ts',
]);

const isJsOrTsFile = (file: string): boolean => /\.(?:[cm]?[jt]sx?)$/.test(file);

const isPackageJsonFile = (file: string): boolean =>
  file === 'package.json' || file.endsWith('/package.json');

const resolveMode = (options: CiOptions): CiMode => {
  if (options.changed) {
    return options.fast ? 'changed:fast' : 'changed';
  }
  return options.fast ? 'fast' : 'full';
};

export const planCi = (input: CiPlanInput): CiPlan => {
  const { options } = input;
  const changedFiles = [...new Set(input.changedFiles.map(normalizeRepoPath))].sort();
  const deletedOrRenamedFiles = [
    ...new Set((input.deletedOrRenamedFiles ?? []).map(normalizeRepoPath)),
  ].sort();

  const mode = resolveMode(options);
  const noChanges = options.changed && changedFiles.length === 0;
  const hasRootConfigChange = changedFiles.some((file) => FULL_RUN_CONFIG_FILES.has(file));
  const fullRun = !options.changed || hasRootConfigChange;
  const affectedPackages = noChanges
    ? []
    : fullRun
      ? [...WORKSPACE_PACKAGES]
      : computeAffectedPackages(changedFiles);

  const affectedSet = new Set<WorkspacePackage>(affectedPackages);
  const anyPackageAffected = affectedPackages.length > 0;
  const affectedBackendPackages = BACKEND_PACKAGES.filter((pkg) => affectedSet.has(pkg));
  const anyBackendAffected = affectedBackendPackages.length > 0;
  const webAffected = affectedSet.has('web');

  const stageFromFlag = (
    stage: StageName,
    args: string[],
    active: boolean,
    opts: {
      fastSkipped?: boolean;
      fixHint?: string;
      dependsOn?: StageName[];
    } = {},
  ): PlannedStage => {
    const fastBlocked = Boolean(opts.fastSkipped && options.fast);
    const enabled = !noChanges && active && !fastBlocked;
    const skipReason = enabled
      ? undefined
      : noChanges
        ? 'no changes'
        : fastBlocked
          ? '--fast'
          : 'unchanged';
    return {
      stage,
      args,
      enabled,
      skipReason,
      fixHint: opts.fixHint,
      dependsOn: opts.dependsOn ?? [],
    };
  };

  const vitestConfigChanged = changedFiles.includes('vitest.config.ts');
  const tsconfigScriptsChanged = changedFiles.includes('tsconfig.scripts.json');
  const tsconfigE2eChanged = changedFiles.includes('tsconfig.e2e.json');
  const tsconfigTestsChanged = changedFiles.includes('tsconfig.tests.json');
  const openuiCheckActive = fullRun || changedFiles.some(isOpenuiCheckTriggerFile);
  const openuiAuditActive =
    openuiCheckActive ||
    changedFiles.includes('packages/web/test/openui-coverage-registry.json') ||
    changedFiles.includes('scripts/audit-openui-coverage.mjs') ||
    deletedOrRenamedFiles.some((file) => file.startsWith('packages/web/test/'));
  const dbMigrationActive = fullRun || changedFiles.some(isDbMigrationTriggerFile);
  const dockerTestActive = changedFiles.some(isDockerTestTriggerFile);
  const backupTestActive = changedFiles.some(isBackupTestTriggerFile);
  const testSupportChanged = changedFiles.some((file) => file.startsWith('tests/support/'));
  const backendTestEntryChanged = changedFiles.some((file) =>
    BACKEND_TEST_ENTRYPOINT_FILES.has(file),
  );
  const sandboxContractChanged = changedFiles.some((file) =>
    SANDBOX_CONTRACT_TRIGGER_FILES.has(file),
  );
  const testBackendPackages = BACKEND_PACKAGES.filter(
    (pkg) => affectedSet.has(pkg) || (pkg === 'sandbox' && sandboxContractChanged),
  );
  const typecheckBackendActive =
    fullRun ||
    anyPackageAffected ||
    dbMigrationActive ||
    tsconfigTestsChanged ||
    vitestConfigChanged ||
    ((openuiCheckActive ||
      dockerTestActive ||
      backupTestActive ||
      sandboxContractChanged ||
      testSupportChanged ||
      backendTestEntryChanged) &&
      !options.fast);
  const typecheckWebActive =
    fullRun || webAffected || vitestConfigChanged || (openuiCheckActive && !options.fast);
  const testActive =
    fullRun ||
    testBackendPackages.length > 0 ||
    testSupportChanged ||
    backendTestEntryChanged ||
    dockerTestActive ||
    backupTestActive;
  const coreTestsInTestStage =
    testActive &&
    !options.fast &&
    (fullRun || testSupportChanged || backendTestEntryChanged || affectedSet.has('core'));
  const testArgs = buildBackendTestArgs({
    fullRun,
    affectedBackendPackages: testBackendPackages,
    workerAffected: affectedSet.has('worker'),
    testSupportChanged,
    backendTestEntryChanged,
    dockerTestActive,
    backupTestActive,
  });
  const webFullTestTrigger =
    fullRun ||
    vitestConfigChanged ||
    changedFiles.includes('packages/web/vitest.config.ts') ||
    changedFiles.includes('packages/web/test/setup.ts') ||
    changedFiles.some(
      (file) =>
        file.startsWith('packages/web/') && (file.endsWith('.css') || file.endsWith('.json')),
    ) ||
    affectedSet.has('shared') ||
    affectedSet.has('contract') ||
    affectedSet.has('core');
  const webTestActive = fullRun || webAffected || vitestConfigChanged;
  const webTestArgs =
    options.changed && !webFullTestTrigger && input.resolvedBase
      ? [
          'run',
          'test:web',
          '--',
          '--maxWorkers=4',
          `--changed=${input.resolvedBase}`,
          '--passWithNoTests',
        ]
      : ['run', 'test:web', '--', '--maxWorkers=4'];

  const stages: PlannedStage[] = [
    stageFromFlag(
      'lint:biome',
      ['run', 'lint'],
      fullRun || changedFiles.some((file) => /\.(?:[cm]?[jt]sx?|jsonc?)$/.test(file)),
      { fixHint: 'bun run lint:fix' },
    ),
    stageFromFlag(
      'lint:focus',
      ['run', 'lint:focus'],
      fullRun || webAffected || changedFiles.includes('scripts/check-focus-contract.mjs'),
    ),
    stageFromFlag(
      'lint:design',
      ['run', 'lint:design'],
      fullRun || webAffected || changedFiles.includes('packages/web/.oxlintrc.json'),
    ),
    stageFromFlag(
      'lint:contract',
      ['run', 'lint:contract'],
      fullRun ||
        anyPackageAffected ||
        changedFiles.includes('Dockerfile') ||
        changedFiles.includes('scripts/check-project-contract.mjs') ||
        changedFiles.some((file) => file.startsWith('scripts/contract/')),
    ),
    stageFromFlag(
      'lint:contract:test',
      ['run', 'lint:contract:test'],
      fullRun ||
        changedFiles.includes('scripts/check-project-contract.mjs') ||
        changedFiles.includes('scripts/check-project-contract.test.ts') ||
        changedFiles.some((file) => file.startsWith('scripts/contract/')),
    ),
    stageFromFlag('lint:db', ['run', 'lint:db'], dbMigrationActive, {
      fixHint: 'bun run db:generate',
      dependsOn: ['typecheck:backend'],
    }),
    stageFromFlag(
      'lint:deadcode',
      ['run', 'lint:deadcode'],
      fullRun ||
        changedFiles.some(
          (file) => isJsOrTsFile(file) || isPackageJsonFile(file) || file === 'knip.json',
        ) ||
        deletedOrRenamedFiles.some((file) => /^(?:packages|scripts|tests)\//.test(file)),
    ),
    stageFromFlag(
      'lint:ratchet',
      ['run', 'lint:ratchet'],
      fullRun ||
        changedFiles.some(
          (file) =>
            isJsOrTsFile(file) ||
            file === 'scripts/check-ratchets.mjs' ||
            file === 'scripts/baselines/suppressions.json',
        ),
      { fixHint: 'bun run ratchet:tighten' },
    ),
    stageFromFlag(
      'lint:lines',
      ['run', 'lint:lines'],
      fullRun ||
        changedFiles.some((file) => /\.(?:[jt]sx?|mjs|json)$/.test(file)) ||
        changedFiles.includes('scripts/check-file-lines.mjs') ||
        changedFiles.includes('scripts/baselines/file-lines.json'),
      { fixHint: 'bun run ratchet:tighten' },
    ),
    stageFromFlag(
      'lint:docs',
      ['run', 'lint:docs'],
      fullRun ||
        changedFiles.some((file) => file.toLowerCase().endsWith('.md')) ||
        changedFiles.includes('scripts/check-docs.mjs') ||
        deletedOrRenamedFiles.some((file) => /^(?:packages|scripts|tests)\//.test(file)),
    ),
    stageFromFlag('typecheck:backend', ['run', 'typecheck:backend'], typecheckBackendActive),
    stageFromFlag('typecheck:web', ['run', 'typecheck:web'], typecheckWebActive, {
      dependsOn: ['typecheck:backend'],
    }),
    stageFromFlag(
      'typecheck:scripts',
      ['run', 'typecheck:scripts'],
      fullRun ||
        anyPackageAffected ||
        testSupportChanged ||
        tsconfigScriptsChanged ||
        changedFiles.some((file) => file.startsWith('scripts/')),
      { dependsOn: ['typecheck:backend'] },
    ),
    stageFromFlag(
      'typecheck:e2e',
      ['run', 'typecheck:e2e'],
      fullRun ||
        anyBackendAffected ||
        tsconfigE2eChanged ||
        changedFiles.some((file) => file.startsWith('tests/')),
      { dependsOn: ['typecheck:backend'] },
    ),
    stageFromFlag(
      'typecheck:tests',
      ['run', 'typecheck:tests'],
      fullRun || tsconfigTestsChanged || TEST_CHECKED_PACKAGES.some((pkg) => affectedSet.has(pkg)),
      { dependsOn: ['typecheck:backend'] },
    ),
    stageFromFlag(
      'formal',
      ['run', 'verify:formal'],
      fullRun || changedFiles.some(isFormalTriggerFile),
      { fastSkipped: true },
    ),
    stageFromFlag(
      'build:web',
      ['run', '--filter', '@agentport/web', 'build'],
      fullRun || webAffected,
      { fastSkipped: true, dependsOn: ['typecheck:backend'] },
    ),
    stageFromFlag(
      'openui:check',
      coreTestsInTestStage ? ['run', 'openui:check', '--', '--no-tests'] : ['run', 'openui:check'],
      openuiCheckActive,
      {
        fastSkipped: true,
        fixHint: 'bun run openui:spec',
        dependsOn: ['typecheck:backend'],
      },
    ),
    stageFromFlag('openui:audit', ['run', 'openui:audit'], openuiAuditActive),
    stageFromFlag('test', testArgs, testActive, {
      fastSkipped: true,
      dependsOn: ['typecheck:backend'],
    }),
    stageFromFlag('test:web', webTestArgs, webTestActive, {
      fastSkipped: true,
      dependsOn: ['typecheck:backend'],
    }),
    stageFromFlag(
      'scripts:test',
      [
        'test',
        '--cwd',
        'scripts',
        './ci-planner.test.ts',
        './test-backend-sharded.test.ts',
        './check-ratchets.test.ts',
        './check-dist-fresh.test.ts',
        './check-db-migrations.test.ts',
        './test-env.test.ts',
      ],
      fullRun || changedFiles.some(isScriptsTestTriggerFile),
    ),
  ];

  if (options.e2e) {
    stages.push(
      stageFromFlag('e2e', ['run', 'e2e:suite'], true, {
        fastSkipped: true,
        dependsOn: [
          'typecheck:backend',
          'typecheck:web',
          'typecheck:e2e',
          'build:web',
          'openui:check',
          'openui:audit',
          'test',
          'test:web',
        ],
      }),
    );
  }

  if (options.security) {
    stages.push(
      stageFromFlag('audit:high', ['run', 'audit:high'], true, {
        fixHint: 'bun audit --registry https://registry.npmjs.org',
      }),
    );
  }

  return {
    mode,
    fullRun,
    changedFiles,
    affectedPackages,
    stages,
  };
};
