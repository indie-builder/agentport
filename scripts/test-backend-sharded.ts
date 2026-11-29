import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
  type IsolatedRedis,
  startRedisContainer,
  stopRedisContainer,
  UNAVAILABLE,
} from '../packages/worker/test/global-setup.js';
import type { IsolatedDatabase } from '../packages/worker/test/isolated-db.js';
import { BACKEND_DIST_PACKAGES, ensureDistFresh } from './check-dist-fresh.js';
import { loadTestEnv, resolveMainCheckoutRoot } from './test-env.js';

const filterPattern = /(?:^|\/)(?:[^/]+\.(?:test|spec)\.[cm]?[jt]sx?|[^/]+_test\.[cm]?[jt]sx?)$/;
const PURE_UNIT_TEST_PATTERN = /^packages\/(?:core|sandbox|shared)\/test(?:\/|$)/;
const PACKAGE_TOKEN_PATTERN = /^[a-zA-Z0-9._-]+$/;
const REDIS_DBS_PER_CONTAINER = 15;

const normalizeRelPath = (relPath: string): string =>
  relPath.replace(/\\/g, '/').replace(/^\.\//, '');

export const isPureUnitTestPath = (relPath: string): boolean =>
  PURE_UNIT_TEST_PATTERN.test(normalizeRelPath(relPath));

type ShardedCliOptions = {
  autoBuild: boolean;
  packages: string[];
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
        'Invalid backend package in --packages: "web" (only backend packages or "tests" allowed)',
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

const parseShardedArgs = (argv: readonly string[]): ShardedCliOptions => {
  let autoBuild = false;
  const packageSet = new Set<string>();
  let shards: number | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === '--auto-build') {
      autoBuild = true;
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
      if (next === undefined || next.startsWith('-')) {
        throw new Error('Missing value for --shards');
      }
      shards = parsePositiveInt(next, '--shards');
    } else if (arg.startsWith('--shards=')) {
      shards = parsePositiveInt(arg.slice('--shards='.length), '--shards');
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return {
    autoBuild,
    packages: [...packageSet],
    shards,
  };
};

const filterTestFiles = (files: readonly string[], packages: readonly string[]): string[] => {
  if (packages.length === 0) return [...files];
  return files.filter((file) => {
    const normalized = normalizeRelPath(file);
    return packages.some((pkg) =>
      pkg === 'tests' ? normalized.startsWith('tests/') : normalized.startsWith(`packages/${pkg}/`),
    );
  });
};

type TimingsSource = 'local' | 'main' | 'none';

type LoadedTimings = {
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

const filterTimingsByExisting = (
  timings: Record<string, number>,
  existingSet: ReadonlySet<string>,
): Record<string, number> =>
  Object.fromEntries(Object.entries(timings).filter(([file]) => existingSet.has(file)));

const loadTimings = (root: string, existingSet: ReadonlySet<string>): LoadedTimings => {
  const localPath = join(root, 'tmp', 'ci-test-timings.json');
  if (existsSync(localPath)) {
    const timings = filterTimingsByExisting(readTimingsFile(localPath), existingSet);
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

  const timings = filterTimingsByExisting(readTimingsFile(mainPath), existingSet);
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

const collectTestFiles = (rootDir: string): string[] => walk(rootDir, rootDir).sort();

type Shard = { files: string[]; load: number };

type ShardPlan =
  | { kind: 'pure-unit'; files: string[] }
  | { kind: 'integration'; files: string[]; load: number };

type ShardSpec = {
  index: number;
  files: string[];
  parallel: number;
  env: Record<string, string | undefined>;
};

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

const partitionShards = (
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

const withRedisDb = (redisUrl: string, dbIndex: number): string => {
  const url = new URL(redisUrl);
  url.pathname = `/${dbIndex}`;
  return url.toString();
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

  const tmpDir = join(root, 'tmp');
  const timingsPath = join(tmpDir, 'ci-test-timings.json');

  const hasActiveFilter = options.packages.length > 0;

  const allFiles = collectTestFiles(root);
  const files = filterTestFiles(allFiles, options.packages);
  if (files.length === 0) {
    if (hasActiveFilter) {
      console.log('test shards: 0 matching backend test files; skipping');
      return;
    }
    console.error('test shards: no backend test files found');
    process.exit(1);
  }

  const pureUnitFiles = files.filter(isPureUnitTestPath);
  const integrationFiles = files.filter((file) => !isPureUnitTestPath(file));

  const defaultShards = 6;
  const envRequested = Number(process.env.CI_TEST_SHARDS ?? defaultShards);
  const envShards =
    Number.isInteger(envRequested) && envRequested > 0 ? envRequested : defaultShards;
  const shardCount = options.shards ?? envShards;

  const existingSet = new Set(allFiles);
  const { timings, source: timingsSource } = loadTimings(root, existingSet);

  const plans: ShardPlan[] = [];
  if (pureUnitFiles.length > 0) {
    plans.push({ kind: 'pure-unit', files: pureUnitFiles });
  }
  if (integrationFiles.length > 0) {
    const integrationBudget = pureUnitFiles.length > 0 ? Math.max(1, shardCount - 1) : shardCount;
    const integrationShardCount = Math.min(integrationBudget, integrationFiles.length);
    for (const shard of partitionShards(integrationFiles, timings, integrationShardCount)) {
      if (shard.files.length > 0) {
        plans.push({ kind: 'integration', ...shard });
      }
    }
  }

  const effectiveShards = plans.length;
  const assigned = plans.flatMap((plan) => plan.files);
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

  const runShard = async (spec: ShardSpec): Promise<ShardResult> => {
    const outfile = join(tmpDir, `junit-shard-${spec.index}.xml`);
    rmSync(outfile, { force: true });
    const started = performance.now();
    const child = Bun.spawn(
      [
        process.execPath,
        'test',
        '--isolate',
        `--parallel=${spec.parallel}`,
        '--timeout=20000',
        '--reporter=junit',
        `--reporter-outfile=${outfile}`,
        ...spec.files,
      ],
      {
        cwd: root,
        env: spec.env,
        stdin: 'inherit',
        stdout: 'inherit',
        stderr: 'inherit',
      },
    );
    children.add(child);
    const code = await child.exited;
    children.delete(child);
    return {
      index: spec.index,
      files: spec.files,
      code,
      seconds: (performance.now() - started) / 1000,
      outfile,
    };
  };

  const pureUnitSpec = (index: number, filesToRun: string[]): ShardSpec => ({
    index,
    files: filesToRun,
    parallel: 2,
    env: {
      ...process.env,
      ...UNAVAILABLE,
      AGENTPORT_BACKEND_TEST: '1',
      AGENTPORT_ISOLATED_DB: '0',
    },
  });

  const integrationCount = plans.filter((plan) => plan.kind === 'integration').length;
  const createdDatabases: IsolatedDatabase[] = [];
  const createdRedis: IsolatedRedis[] = [];

  let results: ShardResult[] = [];
  let wall = 0;
  let setupError: unknown;
  let teardownError: unknown;
  let pureUnitPromise: Promise<ShardResult> | undefined;
  const runStarted = performance.now();

  try {
    const pureUnitIndex = plans.findIndex((plan) => plan.kind === 'pure-unit');
    const pureUnitPlan = pureUnitIndex >= 0 ? plans[pureUnitIndex] : undefined;
    if (pureUnitPlan && !interrupted) {
      pureUnitPromise = runShard(pureUnitSpec(pureUnitIndex, pureUnitPlan.files));
    }

    const integrationSpecs: ShardSpec[] = [];

    if (integrationCount > 0) {
      loadTestEnv(root);
      const { createIsolatedDatabase } = await import('../packages/worker/test/isolated-db.js');

      const containerCount = Math.ceil(integrationCount / REDIS_DBS_PER_CONTAINER);
      const [dbSettled, redisSettled] = await Promise.all([
        Promise.allSettled(
          Array.from({ length: integrationCount }, () => createIsolatedDatabase('backend_test')),
        ),
        Promise.allSettled(Array.from({ length: containerCount }, () => startRedisContainer())),
      ]);

      const dbSlots: Array<IsolatedDatabase | null> = [];
      const redisSlots: Array<IsolatedRedis | null> = [];
      const setupErrors: unknown[] = [];

      for (const item of dbSettled) {
        if (item.status === 'fulfilled') {
          dbSlots.push(item.value);
          if (item.value !== null) createdDatabases.push(item.value);
        } else {
          setupErrors.push(item.reason);
        }
      }
      for (const item of redisSettled) {
        if (item.status === 'fulfilled') {
          redisSlots.push(item.value);
          if (item.value !== null) createdRedis.push(item.value);
        } else {
          setupErrors.push(item.reason);
        }
      }

      if (setupErrors.length > 0) {
        throw setupErrors.length === 1
          ? setupErrors[0]
          : new AggregateError(setupErrors, 'backend tests: setup failed');
      }

      if (!interrupted) {
        const pgUnavailable = dbSlots.some((db) => db === null);
        const redisUnavailable = redisSlots.some((redis) => redis === null);
        if (pgUnavailable) {
          console.warn('backend tests: PostgreSQL unavailable, database-backed suites will skip');
        }
        const missing = [
          ...(pgUnavailable ? ['PostgreSQL'] : []),
          ...(redisUnavailable ? ['Redis'] : []),
        ];
        if (missing.length > 0) {
          throw new Error(
            `backend tests: missing infrastructure (${missing.join(', ')}); dependent suites were skipped, not passed`,
          );
        }

        console.info(
          `backend tests: ${createdDatabases.length} PostgreSQL database(s), ${createdRedis.length} Redis container(s)`,
        );

        let integrationIdx = 0;
        for (const [index, plan] of plans.entries()) {
          if (plan.kind !== 'integration') continue;
          const db = dbSlots[integrationIdx];
          const redis = redisSlots[Math.floor(integrationIdx / REDIS_DBS_PER_CONTAINER)];
          const dbIndex = (integrationIdx % REDIS_DBS_PER_CONTAINER) + 1;
          integrationIdx += 1;
          if (!db || !redis) {
            throw new Error('backend tests: missing allocated shard infrastructure');
          }
          integrationSpecs.push({
            index,
            files: plan.files,
            parallel: 1,
            env: {
              ...process.env,
              AGENTPORT_BACKEND_TEST: '1',
              AGENTPORT_ISOLATED_DB: plan.files.length === 1 ? '1' : '0',
              DATABASE_URL: db.url,
              REDIS_URL: withRedisDb(redis.url, dbIndex),
              DB_POOL_MAX: process.env.DB_POOL_MAX ?? '4',
            },
          });
        }
      }
    }

    if (!interrupted) {
      const integrationPromise = Promise.all(integrationSpecs.map((spec) => runShard(spec)));
      const [pureUnitResult, integrationResults] = await Promise.all([
        pureUnitPromise,
        integrationPromise,
      ]);
      results = [...(pureUnitResult ? [pureUnitResult] : []), ...integrationResults].sort(
        (a, b) => a.index - b.index,
      );
    }
  } catch (error) {
    setupError = error;
  } finally {
    const teardownResults = await Promise.allSettled([
      ...(pureUnitPromise ? [pureUnitPromise] : []),
      ...createdDatabases.map((db) => db.close()),
      ...createdRedis.map((redis) => stopRedisContainer(redis)),
    ]);
    const teardownFailures = teardownResults.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : [],
    );
    if (teardownFailures.length > 0) {
      teardownError =
        teardownFailures.length === 1
          ? teardownFailures[0]
          : new AggregateError(teardownFailures, 'backend tests: teardown failed');
    }
    wall = (performance.now() - runStarted) / 1000;
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
  }

  if (setupError !== undefined) {
    console.error(setupError);
    if (teardownError !== undefined) {
      console.error('backend tests: teardown also failed:', teardownError);
    }
    process.exitCode = interrupted === 'SIGINT' ? 130 : interrupted === 'SIGTERM' ? 143 : 1;
    return;
  }

  if (interrupted) {
    if (teardownError !== undefined) {
      console.error('backend tests: teardown failed:', teardownError);
    }
    process.exitCode = interrupted === 'SIGINT' ? 130 : 143;
    return;
  }

  let failed = teardownError !== undefined;
  if (teardownError !== undefined) {
    console.error('backend tests: teardown failed:', teardownError);
  }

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

  const prunedTimings = filterTimingsByExisting({ ...timings, ...measured }, existingSet);
  writeFileSync(timingsPath, JSON.stringify(prunedTimings, null, 2));
  if (!failed) for (const result of results) rmSync(result.outfile, { force: true });
  process.exitCode = failed ? 1 : 0;
}

if (import.meta.main) {
  await main();
}
