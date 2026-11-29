import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { BACKEND_DIST_PACKAGES, ensureDistFresh } from './check-dist-fresh.js';
import { resolveMainCheckoutRoot } from './test-env.js';

const TEST_FILE_RE = /(?:^|\/)(?:[^/]+\.(?:test|spec)\.[cm]?[jt]sx?|[^/]+_test\.[cm]?[jt]sx?)$/;
const DOCKER_RE =
  /(?:^|\/)(?:[^/]+-docker(?:-[^/]+)?|session-sandbox-sdk-[^/]+)\.test\.[cm]?[jt]sx?$/;
const BACKUP_RE = /^packages\/worker\/test\/backup-script-[^/]+\.test\.[cm]?[jt]sx?$/;
const norm = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '');

export const isDockerTestFile = (relPath: string) => DOCKER_RE.test(norm(relPath));
export const isBackupTestFile = (relPath: string) => BACKUP_RE.test(norm(relPath));

const failExit = (msg: string): never => {
  console.error(msg);
  process.exit(1);
};

function parseShardedArgs(argv: readonly string[]) {
  const opts = {
    autoBuild: false,
    packages: [] as string[],
    excludeDocker: false,
    excludeBackup: false,
    onlyDocker: false,
    onlyBackup: false,
    shards: undefined as number | undefined,
  };
  const pkgSet = new Set<string>();
  const bools: Record<
    string,
    'autoBuild' | 'excludeDocker' | 'onlyDocker' | 'excludeBackup' | 'onlyBackup'
  > = {
    '--auto-build': 'autoBuild',
    '--exclude-docker': 'excludeDocker',
    '--only-docker': 'onlyDocker',
    '--exclude-backup': 'excludeBackup',
    '--only-backup': 'onlyBackup',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    const key = bools[arg];
    if (key) {
      opts[key] = true;
    } else if (arg === '--packages' || arg.startsWith('--packages=')) {
      const val = arg === '--packages' ? argv[++i] : arg.slice(11);
      if (val === undefined || (arg === '--packages' && val.startsWith('-')))
        throw new Error('Missing value for --packages');
      const tokens = val.split(',').map((s) => s.trim());
      if (!val.trim() || tokens.some((s) => !s))
        throw new Error(`Invalid --packages value: "${val}"`);
      for (const t of tokens) {
        if (t === '.' || t === '..' || !/^[a-zA-Z0-9._-]+$/.test(t))
          throw new Error(`Invalid package name in --packages: "${t}"`);
        if (t === 'web')
          throw new Error(
            'Invalid backend package in --packages: "web" (only backend packages or "tests" allowed)',
          );
        pkgSet.add(t);
      }
    } else if (arg === '--shards' || arg.startsWith('--shards=')) {
      const val = arg === '--shards' ? argv[++i] : arg.slice(9);
      if (val === undefined || (arg === '--shards' && val.startsWith('--')))
        throw new Error('Missing value for --shards');
      const n = /^\d+$/.test(val.trim()) ? Number(val.trim()) : Number.NaN;
      if (!Number.isSafeInteger(n) || n <= 0)
        throw new Error(`Invalid --shards value: "${val}" (expected positive integer)`);
      opts.shards = n;
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  if (opts.excludeDocker && opts.onlyDocker)
    throw new Error('Cannot combine --exclude-docker and --only-docker');
  if (opts.excludeBackup && opts.onlyBackup)
    throw new Error('Cannot combine --exclude-backup and --only-backup');
  opts.packages = [...pkgSet];
  return opts;
}

function loadTimings(root: string): {
  timings: Record<string, number>;
  source: 'local' | 'main' | 'none';
} {
  const mainRoot = resolveMainCheckoutRoot(root);
  const paths: ['local' | 'main', string][] = [
    ['local', join(root, 'tmp', 'ci-test-timings.json')],
  ];
  if (mainRoot) paths.push(['main', join(mainRoot, 'tmp', 'ci-test-timings.json')]);
  for (const [source, filePath] of paths) {
    if (!existsSync(filePath)) continue;
    let raw: unknown = null;
    try {
      raw = JSON.parse(readFileSync(filePath, 'utf8'));
    } catch {}
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
      return { timings: {}, source: 'none' };
    const timings = Object.fromEntries(
      Object.entries(raw).filter(([, v]) => typeof v === 'number' && Number.isFinite(v) && v >= 0),
    ) as Record<string, number>;
    return { timings, source: Object.keys(timings).length > 0 ? source : 'none' };
  }
  return { timings: {}, source: 'none' };
}

const ignoredSegs = new Set(
  'node_modules .git .claude .agents dist docs scripts data tmp'.split(' '),
);
const walk = (dir: string, base: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const rel = relative(base, join(dir, e.name)).replace(/\\/g, '/');
    if (e.isDirectory()) {
      return rel.split('/').some((s) => ignoredSegs.has(s)) ||
        rel === 'packages/web' ||
        rel === 'tests/fixtures'
        ? []
        : walk(join(dir, e.name), base);
    }
    return e.isFile() && TEST_FILE_RE.test(rel) ? [rel] : [];
  });

function partitionShards(
  files: readonly string[],
  timings: Record<string, number>,
  shardCount: number,
) {
  const count = Math.max(1, Math.trunc(shardCount));
  const shards = Array.from({ length: count }, () => ({ files: [] as string[], load: 0 }));
  if (!Object.keys(timings).length) {
    files.forEach((f, i) => {
      shards[i % count]?.files.push(f);
    });
    return shards;
  }
  const pos = Object.values(timings)
    .filter((v) => v > 0)
    .sort((a, b) => a - b);
  const mid = Math.floor(pos.length / 2);
  const median = !pos.length
    ? 1_000
    : pos.length % 2
      ? (pos[mid] ?? 1_000)
      : ((pos[mid - 1] ?? 1_000) + (pos[mid] ?? 1_000)) / 2;
  const fallback = Math.max(500, Math.round(median));
  const weight = (f: string) =>
    Object.hasOwn(timings, f) && (timings[f] ?? 0) > 0 ? (timings[f] ?? fallback) : fallback;
  for (const file of [...files].sort((a, b) => weight(b) - weight(a) || a.localeCompare(b))) {
    const shard = shards.reduce((min, cur) =>
      cur.load < min.load || (cur.load === min.load && cur.files.length < min.files.length)
        ? cur
        : min,
    );
    shard.files.push(file);
    shard.load += weight(file);
  }
  return shards;
}

const readSuites = (outfile: string) =>
  !existsSync(outfile)
    ? []
    : [...readFileSync(outfile, 'utf8').matchAll(/<testsuite\b([^>]*)>/g)].flatMap((m) => {
        const a = Object.fromEntries(
          [...(m[1] ?? '').matchAll(/(\w+)="([^"]*)"/g)].map((x) => [x[1], x[2]]),
        );
        const file = (a.file ?? a.name ?? '').replace(/^\.\//, '');
        return !file || a.line
          ? []
          : [
              {
                file,
                tests: Number(a.tests ?? 0),
                failures: Number(a.failures ?? 0),
                skipped: Number(a.skipped ?? 0),
                ms: Math.round(Number(a.time ?? 0) * 1000),
              },
            ];
      });

const reportList = (header: string, list: readonly string[]) => {
  if (!list.length) return;
  console.error(header);
  for (const f of list.slice(0, 20)) console.error(`  ${f}`);
};

async function runShardProc(
  root: string,
  tmpDir: string,
  testBackend: string,
  index: number,
  shardFiles: string[],
  children: Set<ReturnType<typeof Bun.spawn>>,
) {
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
      ...shardFiles,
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
  return { index, files: shardFiles, code, seconds: (performance.now() - started) / 1000, outfile };
}

async function main(): Promise<void> {
  const root = Bun.fileURLToPath(new URL('..', import.meta.url));
  let opts: ReturnType<typeof parseShardedArgs>;
  try {
    opts = parseShardedArgs(process.argv.slice(2));
  } catch (error) {
    return failExit(error instanceof Error ? error.message : String(error));
  }
  for (const pkg of opts.packages) {
    if (pkg !== 'tests' && !existsSync(join(root, 'packages', pkg))) {
      failExit(
        `test shards: unknown package "${pkg}" (expected workspace package under packages/ or "tests")`,
      );
    }
  }
  try {
    ensureDistFresh({ root, packages: BACKEND_DIST_PACKAGES, autoBuild: opts.autoBuild });
  } catch (error) {
    failExit(error instanceof Error ? error.message : String(error));
  }

  const hasFilter =
    opts.packages.length > 0 ||
    opts.excludeDocker ||
    opts.excludeBackup ||
    opts.onlyDocker ||
    opts.onlyBackup;
  const files = walk(root, root)
    .sort()
    .filter((f) => {
      const p = norm(f);
      const inPkg =
        !opts.packages.length ||
        opts.packages.some((pkg) =>
          pkg === 'tests' ? p.startsWith('tests/') : p.startsWith(`packages/${pkg}/`),
        );
      const excl =
        (opts.excludeDocker && isDockerTestFile(p)) || (opts.excludeBackup && isBackupTestFile(p));
      const only =
        (opts.onlyDocker && isDockerTestFile(p)) || (opts.onlyBackup && isBackupTestFile(p));
      return (
        ((opts.packages.length > 0 ? inPkg : !(opts.onlyDocker || opts.onlyBackup)) && !excl) ||
        only
      );
    });
  if (!files.length) {
    if (hasFilter) {
      console.log('test shards: 0 matching backend test files; skipping');
      return;
    }
    failExit('test shards: no backend test files found');
  }

  const envReq = Number(process.env.CI_TEST_SHARDS ?? 6);
  const effectiveShards = Math.min(
    opts.shards ?? (Number.isInteger(envReq) && envReq > 0 ? envReq : 6),
    files.length,
  );
  const { timings, source: timingsSource } = loadTimings(root);
  const shards = partitionShards(files, timings, effectiveShards);
  const assigned = shards.flatMap((s) => s.files);
  if (new Set(assigned).size !== files.length || assigned.length !== files.length) {
    failExit(
      `test shards: partition mismatch (${assigned.length} assigned for ${files.length} files)`,
    );
  }

  const tmpDir = join(root, 'tmp');
  const testBackend = Bun.fileURLToPath(new URL('./test-backend.ts', import.meta.url));
  mkdirSync(tmpDir, { recursive: true });
  const children = new Set<ReturnType<typeof Bun.spawn>>();
  let interrupted: 'SIGINT' | 'SIGTERM' | undefined;
  const stop = (sig: 'SIGINT' | 'SIGTERM') => () => {
    interrupted ??= sig;
    for (const c of children) c.kill(sig);
  };
  const handlers = [
    ['SIGINT', stop('SIGINT')],
    ['SIGTERM', stop('SIGTERM')],
  ] as const;
  for (const [sig, fn] of handlers) process.on(sig, fn);
  let results: Awaited<ReturnType<typeof runShardProc>>[] = [];
  let wall = 0;
  try {
    const started = performance.now();
    results = await Promise.all(
      shards.flatMap((s, i) =>
        s.files.length ? [runShardProc(root, tmpDir, testBackend, i, s.files, children)] : [],
      ),
    );
    wall = (performance.now() - started) / 1000;
  } finally {
    for (const [sig, fn] of handlers) process.off(sig, fn);
  }

  let failed = false;
  let totalTests = 0;
  let totalFailures = 0;
  let totalSkipped = 0;
  const measured: Record<string, number> = {};
  const covered = new Set<string>();
  console.log(
    `\nbackend test shards (K=${effectiveShards}, timings=${timingsSource === 'local' ? 'LPT' : timingsSource === 'main' ? 'LPT(main)' : 'round-robin'})`,
  );

  for (const res of results) {
    const suites = readSuites(res.outfile);
    const st = { tests: 0, failures: 0, skipped: 0 };
    for (const s of suites) {
      st.tests += s.tests;
      st.failures += s.failures;
      st.skipped += s.skipped;
      covered.add(s.file);
      measured[s.file] = s.ms;
    }
    const assignedSet = new Set(res.files);
    const reported = new Set(suites.map((s) => s.file));
    const missing = res.files.filter((f) => !reported.has(f));
    const foreign = [...reported].filter((f) => !assignedSet.has(f));
    const duplicated = suites.length !== reported.size;
    totalTests += st.tests;
    totalFailures += st.failures;
    totalSkipped += st.skipped;
    const passed = st.tests - st.failures - st.skipped;
    const ok = res.code === 0 && !missing.length && !foreign.length && !duplicated;
    if (!ok) failed = true;
    console.log(
      `shard ${res.index}  files=${String(res.files.length).padStart(3)}  ${ok ? 'PASS' : 'FAIL'}  ${res.seconds.toFixed(1).padStart(6)}s  ${passed} pass / ${st.skipped} skip / ${st.failures} fail`,
    );
    reportList(`shard ${res.index}: ${missing.length} files produced no junit suite:`, missing);
    reportList(`shard ${res.index}: ${foreign.length} junit suites not assigned here:`, foreign);
    if (duplicated)
      console.error(
        `shard ${res.index}: ${suites.length} junit suites for ${reported.size} distinct files`,
      );
  }

  const uncovered = files.filter((f) => !covered.has(f));
  const extra = [...covered].filter((f) => !files.includes(f));
  if (uncovered.length || extra.length) failed = true;
  reportList(
    `coverage: ${uncovered.length}/${files.length} files reported no junit suite`,
    uncovered,
  );
  reportList(`coverage: ${extra.length} junit suites outside the enumerated set`, extra);

  const passed = totalTests - totalFailures - totalSkipped;
  const expected = process.env.CI_TEST_EXPECTED?.match(/^(\d+)\/(\d+)\/(\d+)$/);
  if (expected) {
    const [p, sk, fl] = expected.slice(1).map(Number);
    if (p !== passed || sk !== totalSkipped || fl !== totalFailures) {
      failed = true;
      console.error(
        `totals: expected ${p} pass / ${sk} skip / ${fl} fail, got ${passed} pass / ${totalSkipped} skip / ${totalFailures} fail`,
      );
    }
  }
  console.log(
    `coverage  ${covered.size}/${files.length} files ran, no duplicates  (partition ${new Set(assigned).size}=${files.length})`,
  );
  console.log(`totals    ${passed} pass / ${totalSkipped} skip / ${totalFailures} fail`);
  console.log(`wall      ${wall.toFixed(1)}s`);

  if (interrupted) process.exitCode = interrupted === 'SIGINT' ? 130 : 143;
  else {
    writeFileSync(
      join(tmpDir, 'ci-test-timings.json'),
      JSON.stringify({ ...timings, ...measured }, null, 2),
    );
    if (!failed) for (const res of results) rmSync(res.outfile, { force: true });
    process.exitCode = failed ? 1 : 0;
  }
}

if (import.meta.main) await main();
