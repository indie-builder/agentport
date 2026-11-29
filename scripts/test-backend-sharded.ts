import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { BACKEND_DIST_PACKAGES, ensureDistFresh } from './check-dist-fresh.js';
import { resolveMainCheckoutRoot } from './test-env.js';

const filterPattern = /(?:^|\/)(?:[^/]+\.(?:test|spec)\.[cm]?[jt]sx?|[^/]+_test\.[cm]?[jt]sx?)$/;
const DOCKER_TEST_PATTERN =
  /(?:^|\/)(?:[^/]+-docker(?:-[^/]+)?|session-sandbox-sdk-[^/]+)\.test\.[cm]?[jt]sx?$/;
const BACKUP_TEST_PATTERN = /^packages\/worker\/test\/backup-script-[^/]+\.test\.[cm]?[jt]sx?$/;
const PACKAGE_TOKEN_PATTERN = /^[a-zA-Z0-9._-]+$/;

const normalizeRelPath = (relPath: string): string =>
  relPath.replace(/\\/g, '/').replace(/^\.\//, '');

export const isDockerTestFile = (relPath: string): boolean =>
  DOCKER_TEST_PATTERN.test(normalizeRelPath(relPath));

export const isBackupTestFile = (relPath: string): boolean =>
  BACKUP_TEST_PATTERN.test(normalizeRelPath(relPath));

export type ShardedFilterOptions = {
  packages?: readonly string[] | undefined;
  excludeDocker?: boolean | undefined;
  excludeBackup?: boolean | undefined;
  onlyDocker?: boolean | undefined;
  onlyBackup?: boolean | undefined;
};

export type ShardedCliOptions = {
  autoBuild: boolean;
  packages: string[];
  excludeDocker: boolean;
  excludeBackup: boolean;
  onlyDocker: boolean;
  onlyBackup: boolean;
  shards: number | undefined;
};

const parsePackagesCsv = (raw: string): string[] => {
  const tokens = raw.split(',').map((item) => item.trim());
  if (raw.trim().length === 0 || tokens.some((item) => item.length === 0)) {
    throw new Error(`Invalid --packages value: "${raw}"`);
  }
  for (const token of tokens) {
    if (token === '.' || token === '..' || !PACKAGE_TOKEN_PATTERN.test(token)) {
      throw new Error(`Invalid package name in --packages: "${token}"`);
    }
    if (token === 'web') {
      throw new Error(
        'Invalid backend package in --packages: "web" (only backend packages or "tests" allowed; use bun run test:web)',
      );
    }
  }
  return tokens;
};

const parsePositiveInt = (raw: string, flag: string): number => {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${flag} value: "${raw}" (expected positive integer)`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid ${flag} value: "${raw}" (expected positive integer)`);
  }
  return parsed;
};

export const parseShardedArgs = (argv: readonly string[]): ShardedCliOptions => {
  let autoBuild = false;
  const packageSet = new Set<string>();
  let excludeDocker = false;
  let excludeBackup = false;
  let onlyDocker = false;
  let onlyBackup = false;
  let shards: number | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === '--auto-build') {
      autoBuild = true;
    } else if (arg === '--exclude-docker') {
      excludeDocker = true;
    } else if (arg === '--only-docker') {
      onlyDocker = true;
    } else if (arg === '--exclude-backup') {
      excludeBackup = true;
    } else if (arg === '--only-backup') {
      onlyBackup = true;
    } else if (arg === '--packages') {
      const next = argv[++i];
      if (next === undefined || next.startsWith('-')) {
        throw new Error('Missing value for --packages');
      }
      for (const pkg of parsePackagesCsv(next)) packageSet.add(pkg);
    } else if (arg.startsWith('--packages=')) {
      for (const pkg of parsePackagesCsv(arg.slice('--packages='.length))) packageSet.add(pkg);
    } else if (arg === '--shards') {
      const next = argv[++i];
      if (next === undefined || next.startsWith('--')) {
        throw new Error('Missing value for --shards');
      }
      shards = parsePositiveInt(next, '--shards');
    } else if (arg.startsWith('--shards=')) {
      shards = parsePositiveInt(arg.slice('--shards='.length), '--shards');
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (excludeDocker && onlyDocker) {
    throw new Error('Cannot combine --exclude-docker and --only-docker');
  }
  if (excludeBackup && onlyBackup) {
    throw new Error('Cannot combine --exclude-backup and --only-backup');
  }

  return {
    autoBuild,
    packages: [...packageSet],
    excludeDocker,
    excludeBackup,
    onlyDocker,
    onlyBackup,
    shards,
  };
};

/**
 * Filter enumerated backend test files by workspace packages and execution tiers.
 *
 * - `packages`: when non-empty, restricts package selection to `packages/<pkg>/` (or `tests/` for `'tests'`);
 *   when empty/omitted and neither `onlyDocker` nor `onlyBackup` is set, starts from all files.
 * - `excludeDocker` / `excludeBackup`: dropped from the package/base branch (`isDockerTestFile` / `isBackupTestFile`).
 * - `onlyDocker` / `onlyBackup`: union filter — keeps matching tier files (`isDockerTestFile` / `isBackupTestFile`),
 *   and when `packages` is also set, unions package matches (minus excluded tiers) with requested `only*` tiers.
 * - Combining `excludeDocker` with `onlyDocker` (or `excludeBackup` with `onlyBackup`) throws.
 */
export const filterTestFiles = (
  files: readonly string[],
  options: ShardedFilterOptions,
): string[] => {
  if (options.excludeDocker && options.onlyDocker) {
    throw new Error('Cannot combine excludeDocker and onlyDocker');
  }
  if (options.excludeBackup && options.onlyBackup) {
    throw new Error('Cannot combine excludeBackup and onlyBackup');
  }

  const packages = options.packages ?? [];
  const hasPackages = packages.length > 0;
  const hasOnlyTier = Boolean(options.onlyDocker || options.onlyBackup);

  const matchesPackage = (relPath: string): boolean =>
    packages.some((pkg) =>
      pkg === 'tests' ? relPath.startsWith('tests/') : relPath.startsWith(`packages/${pkg}/`),
    );

  const isExcludedTier = (relPath: string): boolean =>
    Boolean(
      (options.excludeDocker && isDockerTestFile(relPath)) ||
        (options.excludeBackup && isBackupTestFile(relPath)),
    );

  const matchesOnlyTier = (relPath: string): boolean =>
    Boolean(
      (options.onlyDocker && isDockerTestFile(relPath)) ||
        (options.onlyBackup && isBackupTestFile(relPath)),
    );

  return files.filter((file) => {
    const normalized = normalizeRelPath(file);
    const includeByPackage = hasPackages
      ? matchesPackage(normalized) && !isExcludedTier(normalized)
      : !hasOnlyTier && !isExcludedTier(normalized);
    return includeByPackage || matchesOnlyTier(normalized);
  });
};

export type TimingsSource = 'local' | 'main' | 'none';

export type LoadedTimings = {
  timings: Record<string, number>;
  source: TimingsSource;
};

const readTimingsFile = (filePath: string): Record<string, number> => {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return {};
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const valid: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      valid[key] = value;
    }
  }
  return valid;
};

export const loadTimings = (root: string): LoadedTimings => {
  const localPath = join(root, 'tmp', 'ci-test-timings.json');
  if (existsSync(localPath)) {
    const timings = readTimingsFile(localPath);
    return {
      timings,
      source: Object.keys(timings).length > 0 ? 'local' : 'none',
    };
  }

  const mainRoot = resolveMainCheckoutRoot(root);
  if (!mainRoot) {
    return { timings: {}, source: 'none' };
  }

  const mainPath = join(mainRoot, 'tmp', 'ci-test-timings.json');
  if (!existsSync(mainPath)) {
    return { timings: {}, source: 'none' };
  }

  const timings = readTimingsFile(mainPath);
  return {
    timings,
    source: Object.keys(timings).length > 0 ? 'main' : 'none',
  };
};
const ignoredSegments = new Set([
  'node_modules',
  '.git',
  '.claude',
  '.agents',
  'dist',
  'docs',
  'scripts',
  'data',
  'tmp',
]);
const ignoredPrefixes = ['packages/web', 'tests/fixtures'];

const ignored = (path: string) =>
  path.split('/').some((segment) => ignoredSegments.has(segment)) ||
  ignoredPrefixes.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));

const walk = (dir: string, baseDir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const abs = join(dir, entry.name);
    const rel = relative(baseDir, abs).replace(/\\/g, '/');
    if (entry.isDirectory()) return ignored(rel) ? [] : walk(abs, baseDir);
    return entry.isFile() && filterPattern.test(rel) ? [rel] : [];
  });

export const collectTestFiles = (rootDir: string): string[] => walk(rootDir, rootDir).sort();

export type Shard = { files: string[]; load: number };

const computeDefaultWeight = (timings: Record<string, number>): number => {
  const positive = Object.values(timings)
    .filter((value) => typeof value === 'number' && Number.isFinite(value) && value > 0)
    .sort((a, b) => a - b);
  if (positive.length === 0) return 1_000;
  const mid = Math.floor(positive.length / 2);
  const median =
    positive.length % 2 === 1
      ? (positive[mid] ?? 1_000)
      : ((positive[mid - 1] ?? 1_000) + (positive[mid] ?? 1_000)) / 2;
  return Math.max(500, Math.round(median));
};

export const partitionShards = (
  files: readonly string[],
  timings: Record<string, number>,
  shardCount: number,
): Shard[] => {
  const count = Math.max(1, Math.trunc(shardCount));
  const shards: Shard[] = Array.from({ length: count }, () => ({ files: [], load: 0 }));
  const hasTimings = Object.keys(timings).length > 0;

  if (!hasTimings) {
    files.forEach((file, index) => {
      shards[index % count]?.files.push(file);
    });
    return shards;
  }

  const defaultWeight = computeDefaultWeight(timings);
  const weightOf = (file: string): number => {
    const raw = Object.hasOwn(timings, file) ? timings[file] : undefined;
    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : defaultWeight;
  };

  const sorted = [...files].sort((a, b) => weightOf(b) - weightOf(a) || a.localeCompare(b));
  for (const file of sorted) {
    const weight = weightOf(file);
    const shard = shards.reduce((min, current) =>
      current.load < min.load ||
      (current.load === min.load && current.files.length < min.files.length)
        ? current
        : min,
    );
    shard.files.push(file);
    shard.load += weight;
  }

  return shards;
};

type ShardResult = {
  index: number;
  files: string[];
  code: number;
  seconds: number;
  outfile: string;
};

type Suite = { file: string; tests: number; failures: number; skipped: number; ms: number };

const attributes = (tag: string) =>
  Object.fromEntries([...tag.matchAll(/(\w+)="([^"]*)"/g)].map((match) => [match[1], match[2]]));

const readSuites = (outfile: string): Suite[] => {
  if (!existsSync(outfile)) return [];
  const xml = readFileSync(outfile, 'utf8');
  return [...xml.matchAll(/<testsuite\b([^>]*)>/g)].flatMap((match) => {
    const attrs = attributes(match[1] ?? '');
    const file = (attrs.file ?? attrs.name ?? '').replace(/^\.\//, '');
    if (!file || attrs.line) return [];
    return [
      {
        file,
        tests: Number(attrs.tests ?? 0),
        failures: Number(attrs.failures ?? 0),
        skipped: Number(attrs.skipped ?? 0),
        ms: Math.round(Number(attrs.time ?? 0) * 1000),
      },
    ];
  });
};

async function main(): Promise<void> {
  const root = Bun.fileURLToPath(new URL('..', import.meta.url));

  let options: ShardedCliOptions;
  try {
    options = parseShardedArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }

  for (const pkg of options.packages) {
    if (pkg !== 'tests' && !existsSync(join(root, 'packages', pkg))) {
      console.error(
        `test shards: unknown package "${pkg}" (expected workspace package under packages/ or "tests")`,
      );
      process.exit(1);
    }
  }

  try {
    ensureDistFresh({ root, packages: BACKEND_DIST_PACKAGES, autoBuild: options.autoBuild });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }

  const testBackend = Bun.fileURLToPath(new URL('./test-backend.ts', import.meta.url));
  const tmpDir = join(root, 'tmp');
  const timingsPath = join(tmpDir, 'ci-test-timings.json');

  const hasActiveFilter =
    options.packages.length > 0 ||
    options.excludeDocker ||
    options.excludeBackup ||
    options.onlyDocker ||
    options.onlyBackup;

  const allFiles = collectTestFiles(root);
  const files = filterTestFiles(allFiles, options);
  if (files.length === 0) {
    if (hasActiveFilter) {
      console.log('test shards: 0 matching backend test files; skipping');
      return;
    }
    console.error('test shards: no backend test files found');
    process.exit(1);
  }

  const defaultShards = 6;
  const envRequested = Number(process.env.CI_TEST_SHARDS ?? defaultShards);
  const envShards =
    Number.isInteger(envRequested) && envRequested > 0 ? envRequested : defaultShards;
  const shardCount = options.shards ?? envShards;
  const effectiveShards = Math.min(shardCount, files.length);

  const { timings, source: timingsSource } = loadTimings(root);
  const shards = partitionShards(files, timings, effectiveShards);

  const assigned = shards.flatMap((shard) => shard.files);
  if (new Set(assigned).size !== files.length || assigned.length !== files.length) {
    console.error(
      `test shards: partition mismatch (${assigned.length} assigned for ${files.length} files)`,
    );
    process.exit(1);
  }

  mkdirSync(tmpDir, { recursive: true });

  const children = new Set<ReturnType<typeof Bun.spawn>>();
  let interrupted: 'SIGINT' | 'SIGTERM' | undefined;
  const stop = (signal: 'SIGINT' | 'SIGTERM') => {
    interrupted ??= signal;
    for (const child of children) child.kill(signal);
  };
  const onSigint = () => stop('SIGINT');
  const onSigterm = () => stop('SIGTERM');
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);

  const runShard = async (index: number, shard: Shard): Promise<ShardResult> => {
    const outfile = join(tmpDir, `junit-shard-${index}.xml`);
    rmSync(outfile, { force: true });
    const started = performance.now();
    const child = Bun.spawn(
      [
        process.execPath,
        testBackend,
        '--reporter=junit',
        `--reporter-outfile=${outfile}`,
        '--parallel=1',
        ...shard.files,
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          AGENTPORT_DIST_FRESH_CHECKED: '1',
          DB_POOL_MAX: process.env.DB_POOL_MAX ?? '4',
        },
        stdin: 'inherit',
        stdout: 'inherit',
        stderr: 'inherit',
      },
    );
    children.add(child);
    const code = await child.exited;
    children.delete(child);
    return {
      index,
      files: shard.files,
      code,
      seconds: (performance.now() - started) / 1000,
      outfile,
    };
  };

  let results: ShardResult[] = [];
  let wall = 0;
  try {
    const started = performance.now();
    results = await Promise.all(
      shards.flatMap((shard, index) => (shard.files.length > 0 ? [runShard(index, shard)] : [])),
    );
    wall = (performance.now() - started) / 1000;
  } finally {
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
  }

  let failed = false;
  const totals = { tests: 0, failures: 0, skipped: 0 };
  const measured: Record<string, number> = {};
  const covered = new Set<string>();

  const timingsLabel =
    timingsSource === 'local' ? 'LPT' : timingsSource === 'main' ? 'LPT(main)' : 'round-robin';
  console.log(`\nbackend test shards (K=${effectiveShards}, timings=${timingsLabel})`);
  for (const result of results) {
    const suites = readSuites(result.outfile);
    const shardTotals = suites.reduce(
      (sum, suite) => ({
        tests: sum.tests + suite.tests,
        failures: sum.failures + suite.failures,
        skipped: sum.skipped + suite.skipped,
      }),
      { tests: 0, failures: 0, skipped: 0 },
    );
    const assignedSet = new Set(result.files);
    const reported = new Set(suites.map((suite) => suite.file));
    const missing = result.files.filter((file) => !reported.has(file));
    const foreign = [...reported].filter((file) => !assignedSet.has(file));
    const duplicated = suites.length !== reported.size;
    suites.forEach((suite) => {
      covered.add(suite.file);
      measured[suite.file] = suite.ms;
    });
    totals.tests += shardTotals.tests;
    totals.failures += shardTotals.failures;
    totals.skipped += shardTotals.skipped;
    const passed = shardTotals.tests - shardTotals.failures - shardTotals.skipped;
    const status =
      result.code === 0 && missing.length === 0 && foreign.length === 0 && !duplicated
        ? 'PASS'
        : 'FAIL';
    if (status === 'FAIL') failed = true;
    console.log(
      `shard ${result.index}  files=${String(result.files.length).padStart(3)}  ${status}  ` +
        `${result.seconds.toFixed(1).padStart(6)}s  ${passed} pass / ${shardTotals.skipped} skip / ${shardTotals.failures} fail`,
    );
    if (missing.length > 0) {
      console.error(`shard ${result.index}: ${missing.length} files produced no junit suite:`);
      for (const file of missing.slice(0, 20)) console.error(`  ${file}`);
    }
    if (foreign.length > 0) {
      console.error(`shard ${result.index}: ${foreign.length} junit suites not assigned here:`);
      for (const file of foreign.slice(0, 20)) console.error(`  ${file}`);
    }
    if (duplicated) {
      console.error(
        `shard ${result.index}: ${suites.length} junit suites for ${reported.size} distinct files`,
      );
    }
  }

  const uncovered = files.filter((file) => !covered.has(file));
  const extra = [...covered].filter((file) => !files.includes(file));
  if (uncovered.length > 0) {
    failed = true;
    console.error(`coverage: ${uncovered.length}/${files.length} files reported no junit suite`);
    for (const file of uncovered.slice(0, 20)) console.error(`  ${file}`);
  }
  if (extra.length > 0) {
    failed = true;
    console.error(`coverage: ${extra.length} junit suites outside the enumerated set`);
    for (const file of extra.slice(0, 20)) console.error(`  ${file}`);
  }

  const passed = totals.tests - totals.failures - totals.skipped;
  const expected = process.env.CI_TEST_EXPECTED?.match(/^(\d+)\/(\d+)\/(\d+)$/);
  if (expected) {
    const [pass, skip, fail] = expected.slice(1).map(Number);
    if (pass !== passed || skip !== totals.skipped || fail !== totals.failures) {
      failed = true;
      console.error(
        `totals: expected ${pass} pass / ${skip} skip / ${fail} fail, got ${passed} pass / ${totals.skipped} skip / ${totals.failures} fail`,
      );
    }
  }

  console.log(
    `coverage  ${covered.size}/${files.length} files ran, no duplicates  ` +
      `(partition ${new Set(assigned).size}=${files.length})`,
  );
  console.log(`totals    ${passed} pass / ${totals.skipped} skip / ${totals.failures} fail`);
  console.log(`wall      ${wall.toFixed(1)}s`);

  if (interrupted) {
    process.exitCode = interrupted === 'SIGINT' ? 130 : 143;
  } else {
    writeFileSync(timingsPath, JSON.stringify({ ...timings, ...measured }, null, 2));
    if (!failed) for (const result of results) rmSync(result.outfile, { force: true });
    process.exitCode = failed ? 1 : 0;
  }
}

if (import.meta.main) {
  await main();
}
