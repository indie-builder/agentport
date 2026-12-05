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

const TEST_FILE_RE = /(?:^|\/)(?:[^/]+\.(?:test|spec)\.[cm]?[jt]sx?|[^/]+_test\.[cm]?[jt]sx?)$/;
const PURE_UNIT_RE = /^packages\/(?:core|sandbox|shared)\/test(?:\/|$)/;
const IGNORED_SEGS = new Set([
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
const REDIS_DBS_PER_CONTAINER = 15;
const norm = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '');

export const isPureUnitTestPath = (relPath: string): boolean => PURE_UNIT_RE.test(norm(relPath));

function parseArgs(argv: readonly string[]) {
  let autoBuild = false;
  const pkgs = new Set<string>();
  let shards: number | undefined;
  const addPkgs = (raw: string) => {
    const items = raw.split(',').map((s) => s.trim());
    if (!raw.trim() || items.some((s) => !s)) throw new Error(`Invalid --packages value: "${raw}"`);
    for (const t of items) {
      if (t === '.' || t === '..' || !/^[a-zA-Z0-9._-]+$/.test(t))
        throw new Error(`Invalid package name in --packages: "${t}"`);
      if (t === 'web') throw new Error('Invalid backend package in --packages: "web"');
      pkgs.add(t);
    }
  };
  const posInt = (raw: string) => {
    const n = Number(raw.trim());
    if (!/^\d+$/.test(raw.trim()) || !Number.isSafeInteger(n) || n <= 0)
      throw new Error(`Invalid --shards value: "${raw}"`);
    return n;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a) continue;
    if (a === '--auto-build') autoBuild = true;
    else if (a === '--packages' || a.startsWith('--packages=')) {
      const v = a === '--packages' ? argv[++i] : a.slice('--packages='.length);
      if (!v || (a === '--packages' && v.startsWith('-')))
        throw new Error('Missing value for --packages');
      addPkgs(v);
    } else if (a === '--shards' || a.startsWith('--shards=')) {
      const v = a === '--shards' ? argv[++i] : a.slice('--shards='.length);
      if (!v || (a === '--shards' && v.startsWith('-')))
        throw new Error('Missing value for --shards');
      shards = posInt(v);
    } else throw new Error(`Unknown argument: ${a}`);
  }
  return { autoBuild, packages: [...pkgs], shards };
}

function readTimings(path: string, existing: ReadonlySet<string>): Record<string, number> {
  if (!existsSync(path)) return {};
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    return Object.fromEntries(
      Object.entries(raw).filter(
        ([k, v]) => existing.has(k) && typeof v === 'number' && Number.isFinite(v) && v >= 0,
      ),
    ) as Record<string, number>;
  } catch {
    return {};
  }
}

function loadTimings(root: string, existing: ReadonlySet<string>) {
  const local = readTimings(join(root, 'tmp', 'ci-test-timings.json'), existing);
  if (Object.keys(local).length) return { timings: local, label: 'LPT' };
  const mainRoot = resolveMainCheckoutRoot(root);
  const fromMain = mainRoot
    ? readTimings(join(mainRoot, 'tmp', 'ci-test-timings.json'), existing)
    : {};
  return { timings: fromMain, label: Object.keys(fromMain).length ? 'LPT(main)' : 'round-robin' };
}

function collectTestFiles(root: string): string[] {
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const abs = join(dir, e.name);
      const rel = relative(root, abs).replace(/\\/g, '/');
      if (e.isDirectory()) {
        return rel.split('/').some((s) => IGNORED_SEGS.has(s)) ||
          rel === 'packages/web' ||
          rel.startsWith('packages/web/') ||
          rel === 'tests/fixtures' ||
          rel.startsWith('tests/fixtures/')
          ? []
          : walk(abs);
      }
      return e.isFile() && TEST_FILE_RE.test(rel) ? [rel] : [];
    });
  return walk(root).sort();
}

function partitionShards(files: readonly string[], timings: Record<string, number>, count: number) {
  const shards = Array.from({ length: Math.max(1, Math.trunc(count)) }, () => ({
    files: [] as string[],
    load: 0,
  }));
  const pos = Object.values(timings)
    .filter((v) => v > 0)
    .sort((a, b) => a - b);
  if (!pos.length) {
    files.forEach((f, i) => {
      shards[i % shards.length]?.files.push(f);
    });
    return shards;
  }
  const mid = Math.floor(pos.length / 2);
  const defW = Math.max(
    500,
    Math.round(
      pos.length % 2 ? (pos[mid] ?? 1000) : ((pos[mid - 1] ?? 1000) + (pos[mid] ?? 1000)) / 2,
    ),
  );
  const wOf = (f: string) => (timings[f] && timings[f] > 0 ? timings[f] : defW);
  for (const f of [...files].sort((a, b) => wOf(b) - wOf(a) || a.localeCompare(b))) {
    const s = shards.reduce((min, cur) =>
      cur.load < min.load || (cur.load === min.load && cur.files.length < min.files.length)
        ? cur
        : min,
    );
    s.files.push(f);
    s.load += wOf(f);
  }
  return shards;
}

function readSuites(outfile: string) {
  if (!existsSync(outfile)) return [];
  return [...readFileSync(outfile, 'utf8').matchAll(/<testsuite\b([^>]*)>/g)].flatMap((m) => {
    const attrs = Object.fromEntries(
      [...(m[1] ?? '').matchAll(/(\w+)="([^"]*)"/g)].map((a) => [a[1], a[2]]),
    );
    const file = (attrs.file ?? attrs.name ?? '').replace(/^\.\//, '');
    return !file || attrs.line
      ? []
      : [
          {
            file,
            tests: Number(attrs.tests ?? 0),
            failures: Number(attrs.failures ?? 0),
            skipped: Number(attrs.skipped ?? 0),
            ms: Math.round(Number(attrs.time ?? 0) * 1000),
          },
        ];
  });
}

async function main() {
  const root = Bun.fileURLToPath(new URL('..', import.meta.url));
  let opts: ReturnType<typeof parseArgs>;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
  for (const pkg of opts.packages) {
    if (pkg !== 'tests' && !existsSync(join(root, 'packages', pkg))) {
      console.error(`test shards: unknown package "${pkg}"`);
      process.exit(1);
    }
  }
  try {
    ensureDistFresh({ root, packages: BACKEND_DIST_PACKAGES, autoBuild: opts.autoBuild });
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }

  const tmpDir = join(root, 'tmp');
  const allFiles = collectTestFiles(root);
  const files = opts.packages.length
    ? allFiles.filter((f) =>
        opts.packages.some((p) =>
          p === 'tests' ? f.startsWith('tests/') : f.startsWith(`packages/${p}/`),
        ),
      )
    : allFiles;
  if (!files.length) {
    if (opts.packages.length) {
      console.log('test shards: 0 matching backend test files; skipping');
      return;
    }
    console.error('test shards: no backend test files found');
    process.exit(1);
  }

  const pureFiles = files.filter(isPureUnitTestPath);
  const intFiles = files.filter((f) => !isPureUnitTestPath(f));
  const envReq = Number(process.env.CI_TEST_SHARDS ?? 6);
  const shardCount = opts.shards ?? (Number.isInteger(envReq) && envReq > 0 ? envReq : 6);
  const existingSet = new Set(allFiles);
  const { timings, label: timingsLabel } = loadTimings(root, existingSet);

  const plans: { kind: 'pure-unit' | 'integration'; files: string[] }[] = [];
  if (pureFiles.length) plans.push({ kind: 'pure-unit', files: pureFiles });
  if (intFiles.length) {
    const budget = pureFiles.length ? Math.max(1, shardCount - 1) : shardCount;
    for (const s of partitionShards(intFiles, timings, Math.min(budget, intFiles.length))) {
      if (s.files.length) plans.push({ kind: 'integration', files: s.files });
    }
  }
  const assigned = plans.flatMap((p) => p.files);
  if (new Set(assigned).size !== files.length || assigned.length !== files.length) {
    console.error(
      `test shards: partition mismatch (${assigned.length} assigned for ${files.length} files)`,
    );
    process.exit(1);
  }

  mkdirSync(tmpDir, { recursive: true });
  const children = new Set<ReturnType<typeof Bun.spawn>>();
  let interrupted: 'SIGINT' | 'SIGTERM' | undefined;
  const stop = (sig: 'SIGINT' | 'SIGTERM') => {
    interrupted ??= sig;
    for (const c of children) c.kill(sig);
  };
  const onInt = () => stop('SIGINT');
  const onTerm = () => stop('SIGTERM');
  process.on('SIGINT', onInt);
  process.on('SIGTERM', onTerm);

  const runShard = async (
    index: number,
    shardFiles: string[],
    parallel: number,
    env: Record<string, string | undefined>,
  ) => {
    const outfile = join(tmpDir, `junit-shard-${index}.xml`);
    rmSync(outfile, { force: true });
    const t0 = performance.now();
    const child = Bun.spawn(
      [
        process.execPath,
        'test',
        '--isolate',
        `--parallel=${parallel}`,
        '--timeout=20000',
        '--reporter=junit',
        `--reporter-outfile=${outfile}`,
        ...shardFiles,
      ],
      {
        cwd: root,
        env,
        stdin: 'inherit',
        stdout: 'inherit',
        stderr: 'inherit',
      },
    );
    children.add(child);
    const code = await child.exited;
    children.delete(child);
    return { index, files: shardFiles, code, seconds: (performance.now() - t0) / 1000, outfile };
  };

  const createdDbs: IsolatedDatabase[] = [];
  const createdRedis: IsolatedRedis[] = [];
  const intCount = plans.filter((p) => p.kind === 'integration').length;
  let results: Awaited<ReturnType<typeof runShard>>[] = [];
  let setupError: unknown;
  let teardownError: unknown;
  let purePromise: Promise<Awaited<ReturnType<typeof runShard>>> | undefined;
  const t0 = performance.now();

  try {
    const pureIdx = plans.findIndex((p) => p.kind === 'pure-unit');
    if (pureIdx >= 0 && plans[pureIdx] && !interrupted) {
      purePromise = runShard(pureIdx, plans[pureIdx].files, 2, {
        ...process.env,
        ...UNAVAILABLE,
        AGENTPORT_BACKEND_TEST: '1',
        AGENTPORT_ISOLATED_DB: '0',
      });
    }
    const intPromises: Promise<Awaited<ReturnType<typeof runShard>>>[] = [];
    if (intCount > 0) {
      loadTestEnv(root);
      const { createIsolatedDatabase } = await import('../packages/worker/test/isolated-db.js');
      const [dbRes, rdRes] = await Promise.all([
        Promise.allSettled(
          Array.from({ length: intCount }, () => createIsolatedDatabase('backend_test')),
        ),
        Promise.allSettled(
          Array.from({ length: Math.ceil(intCount / REDIS_DBS_PER_CONTAINER) }, () =>
            startRedisContainer(),
          ),
        ),
      ]);
      const errs: unknown[] = [];
      const collect = <T>(settled: PromiseSettledResult<T | null>[], bag: T[]) =>
        settled.map((r) => {
          if (r.status === 'fulfilled') {
            if (r.value) bag.push(r.value);
            return r.value;
          }
          errs.push(r.reason);
          return null;
        });
      const dbSlots = collect(dbRes, createdDbs);
      const rdSlots = collect(rdRes, createdRedis);
      if (errs.length)
        throw errs.length === 1 ? errs[0] : new AggregateError(errs, 'backend tests: setup failed');
      if (!interrupted) {
        const missing = [
          ...(dbSlots.some((d) => !d) ? ['PostgreSQL'] : []),
          ...(rdSlots.some((r) => !r) ? ['Redis'] : []),
        ];
        if (missing.length)
          throw new Error(`backend tests: missing infrastructure (${missing.join(', ')})`);
        console.info(
          `backend tests: ${createdDbs.length} PostgreSQL database(s), ${createdRedis.length} Redis container(s)`,
        );
        let idx = 0;
        for (const [planIdx, plan] of plans.entries()) {
          if (plan.kind !== 'integration') continue;
          const db = dbSlots[idx];
          const rd = rdSlots[Math.floor(idx / REDIS_DBS_PER_CONTAINER)];
          const dbIndex = (idx % REDIS_DBS_PER_CONTAINER) + 1;
          idx += 1;
          if (!db || !rd) throw new Error('backend tests: missing allocated shard infrastructure');
          const rdUrl = new URL(rd.url);
          rdUrl.pathname = `/${dbIndex}`;
          intPromises.push(
            runShard(planIdx, plan.files, 1, {
              ...process.env,
              AGENTPORT_BACKEND_TEST: '1',
              AGENTPORT_ISOLATED_DB: plan.files.length === 1 ? '1' : '0',
              DATABASE_URL: db.url,
              REDIS_URL: rdUrl.toString(),
              DB_POOL_MAX: process.env.DB_POOL_MAX ?? '4',
            }),
          );
        }
      }
    }
    if (!interrupted) {
      const [pureRes, intRes] = await Promise.all([purePromise, Promise.all(intPromises)]);
      results = [...(pureRes ? [pureRes] : []), ...intRes].sort((a, b) => a.index - b.index);
    }
  } catch (e) {
    setupError = e;
  } finally {
    const td = await Promise.allSettled([
      ...(purePromise ? [purePromise] : []),
      ...createdDbs.map((d) => d.close()),
      ...createdRedis.map((r) => stopRedisContainer(r)),
    ]);
    const tdErrs = td.flatMap((r) => (r.status === 'rejected' ? [r.reason] : []));
    if (tdErrs.length)
      teardownError =
        tdErrs.length === 1
          ? tdErrs[0]
          : new AggregateError(tdErrs, 'backend tests: teardown failed');
    process.off('SIGINT', onInt);
    process.off('SIGTERM', onTerm);
  }

  const wall = (performance.now() - t0) / 1000;
  if (setupError !== undefined || interrupted) {
    if (setupError !== undefined) console.error(setupError);
    if (teardownError !== undefined)
      console.error('backend tests: teardown failed:', teardownError);
    process.exitCode = interrupted === 'SIGINT' ? 130 : interrupted === 'SIGTERM' ? 143 : 1;
    return;
  }

  let failed = teardownError !== undefined;
  if (teardownError !== undefined) console.error('backend tests: teardown failed:', teardownError);
  const totals = { tests: 0, failures: 0, skipped: 0 };
  const measured: Record<string, number> = {};
  const covered = new Set<string>();
  console.log(`\nbackend test shards (K=${plans.length}, timings=${timingsLabel})`);
  for (const res of results) {
    const suites = readSuites(res.outfile);
    const st = suites.reduce(
      (a, s) => ({
        tests: a.tests + s.tests,
        failures: a.failures + s.failures,
        skipped: a.skipped + s.skipped,
      }),
      { tests: 0, failures: 0, skipped: 0 },
    );
    const assignedSet = new Set(res.files);
    const reported = new Set(suites.map((s) => s.file));
    const missing = res.files.filter((f) => !reported.has(f));
    const foreign = [...reported].filter((f) => !assignedSet.has(f));
    const dup = suites.length !== reported.size;
    for (const s of suites) {
      covered.add(s.file);
      measured[s.file] = s.ms;
    }
    totals.tests += st.tests;
    totals.failures += st.failures;
    totals.skipped += st.skipped;
    const status = res.code === 0 && !missing.length && !foreign.length && !dup ? 'PASS' : 'FAIL';
    if (status === 'FAIL') failed = true;
    console.log(
      `shard ${res.index}  files=${String(res.files.length).padStart(3)}  ${status}  ${res.seconds.toFixed(1).padStart(6)}s  ${st.tests - st.failures - st.skipped} pass / ${st.skipped} skip / ${st.failures} fail`,
    );
    if (missing.length)
      console.error(`shard ${res.index}: missing junit: ${missing.slice(0, 20).join(', ')}`);
    if (foreign.length)
      console.error(`shard ${res.index}: foreign junit: ${foreign.slice(0, 20).join(', ')}`);
    if (dup) console.error(`shard ${res.index}: duplicate junit suites`);
  }
  const uncovered = files.filter((f) => !covered.has(f));
  const extra = [...covered].filter((f) => !files.includes(f));
  if (uncovered.length || extra.length) {
    failed = true;
    console.error(`coverage mismatch: uncovered=${uncovered.length} extra=${extra.length}`);
  }
  const passed = totals.tests - totals.failures - totals.skipped;
  const exp = process.env.CI_TEST_EXPECTED?.match(/^(\d+)\/(\d+)\/(\d+)$/);
  if (exp) {
    const [p, sk, fl] = exp.slice(1).map(Number);
    if (p !== passed || sk !== totals.skipped || fl !== totals.failures) {
      failed = true;
      console.error(
        `totals: expected ${p}/${sk}/${fl}, got ${passed}/${totals.skipped}/${totals.failures}`,
      );
    }
  }
  console.log(
    `coverage  ${covered.size}/${files.length} files ran, no duplicates  (partition ${new Set(assigned).size}=${files.length})\ntotals    ${passed} pass / ${totals.skipped} skip / ${totals.failures} fail\nwall      ${wall.toFixed(1)}s`,
  );
  writeFileSync(
    join(tmpDir, 'ci-test-timings.json'),
    JSON.stringify(
      Object.fromEntries(
        Object.entries({ ...timings, ...measured }).filter(([f]) => existingSet.has(f)),
      ),
      null,
      2,
    ),
  );
  if (!failed) for (const r of results) rmSync(r.outfile, { force: true });
  process.exitCode = failed ? 1 : 0;
}

if (import.meta.main) await main();
