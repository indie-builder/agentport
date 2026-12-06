import { existsSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, resolve } from 'node:path';

import { type CiCache, createCiCache, isCacheableStage } from './ci-cache.js';
import {
  parseCiArgs,
  parseGitDiffNameStatus,
  parseGitStatusPorcelain,
  planCi,
  type PlannedStage,
  type StageName,
} from './ci-planner.js';

const ROOT = dirname(import.meta.dir);

export function resolveStageEnv(
  planned: PlannedStage,
  distFreshChecked: boolean,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const specEnv = planned.exec?.env;
  const freshEnv =
    distFreshChecked && (planned.stage === 'test' || planned.stage === 'openui:check')
      ? { AGENTPORT_DIST_FRESH_CHECKED: '1' }
      : undefined;
  return specEnv || freshEnv ? { ...baseEnv, ...specEnv, ...freshEnv } : baseEnv;
}

type StageResult = {
  stage: StageName;
  status: 'PASS' | 'FAIL' | 'SKIP';
  seconds: number;
  command: string;
  cached?: true;
  reason?: string;
  fixHint?: string;
  output?: string;
};

const USAGE = `Usage: bun scripts/ci.ts [options]

Options:
  --fast             Skip build:web, openui:check, formal, test, e2e
  --changed [base]   Run only stages affected by git diff against base (default: origin/main -> HEAD)
  --json             Print a single JSON report to stdout
  --verbose          Stream stage output live instead of buffering
  --e2e              Include e2e:suite stage
  --security         Include audit:high dependency security audit stage
  --no-cache         Bypass stage cache reads and run all enabled stages live
  -h, --help         Show this help message`;

const UNTHROTTLED = new Set<StageName>(['emit:dist', 'typecheck:backend', 'formal', 'test', 'e2e']);
const PRIORITY: Partial<Record<StageName, number>> = {
  'build:web': 90,
  'typecheck:tests': 85,
  'lint:design': 80,
  'openui:check': 75,
  'lint:contract': 70,
  'lint:deadcode': 65,
  'typecheck:e2e': 63,
  'typecheck:scripts': 62,
  'typecheck:web': 61,
  'lint:db': 60,
  'lint:ratchet': 40,
  'lint:oxlint': 32,
  'lint:fmt': 30,
  'lint:lines': 20,
  'audit:high': 10,
  'lint:docs': 5,
  'lint:focus': 2,
};
const stagePriority = (s: StageName) => (UNTHROTTLED.has(s) ? Number.MAX_SAFE_INTEGER : (PRIORITY[s] ?? 0));

async function runGit(args: string[]) {
  const proc = Bun.spawn(['git', ...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { ok: code === 0, stdout, stderr };
}

const gitErr = (msg: string, r: { stderr: string }) => (r.stderr.trim() ? `${msg}: ${r.stderr.trim()}` : msg);

async function detectChangedFiles(explicitBase: string | undefined) {
  let base = explicitBase;
  if (base) {
    const ok = await runGit(['rev-parse', '--verify', `${base}^{commit}`]);
    if (!ok.ok) throw new Error(gitErr(`Invalid --changed base ref "${base}"`, ok));
  } else {
    base = (await runGit(['rev-parse', '--verify', '--quiet', 'origin/main'])).ok ? 'origin/main' : 'HEAD';
  }
  const changed = new Set<string>();
  const deleted = new Set<string>();
  const add = (p: { changedFiles: string[]; deletedOrRenamedFiles: string[] }) => {
    for (const f of p.changedFiles) changed.add(f);
    for (const f of p.deletedOrRenamedFiles) deleted.add(f);
  };
  if (base !== 'HEAD' || explicitBase === 'HEAD') {
    let diff =
      base !== 'HEAD'
        ? await runGit(['diff', '--name-status', '-z', `${base}...HEAD`])
        : { ok: false, stdout: '', stderr: '' };
    if (!diff.ok) diff = await runGit(['diff', '--name-status', '-z', base]);
    if (!diff.ok) throw new Error(gitErr(`Failed to diff against "${base}"`, diff));
    add(parseGitDiffNameStatus(diff.stdout));
  }
  const status = await runGit(['status', '--porcelain=v1', '-z', '-uall']);
  if (!status.ok) throw new Error(gitErr('Failed to read git status', status));
  add(parseGitStatusPorcelain(status.stdout));
  return { changedFiles: [...changed], deletedOrRenamedFiles: [...deleted] };
}

function createSemaphore(limit: number) {
  let active = 0;
  const q: { priority: number; resolve: () => void }[] = [];
  return async <T>(priority: number, fn: () => Promise<T>): Promise<T> => {
    if (active < limit) active += 1;
    else {
      await new Promise<void>((res) => {
        const idx = q.findIndex((x) => x.priority < priority);
        if (idx === -1) q.push({ priority, resolve: res });
        else q.splice(idx, 0, { priority, resolve: res });
      });
    }
    try {
      return await fn();
    } finally {
      const next = q.shift();
      if (next) next.resolve();
      else active -= 1;
    }
  };
}

function resolveSpawnTarget(planned: PlannedStage) {
  const exec = planned.exec;
  if (!exec) return { cmd: [process.execPath, ...planned.args], cwd: ROOT };
  const cwd = exec.cwd ? resolve(ROOT, exec.cwd) : ROOT;
  if (exec.kind === 'bun') return { cmd: [process.execPath, ...exec.args], cwd };
  const bin = resolve(ROOT, exec.bin);
  return existsSync(bin) ? { cmd: [bin, ...exec.args], cwd } : { cmd: [process.execPath, ...planned.args], cwd: ROOT };
}

async function executeStage(
  planned: PlannedStage,
  verbose: boolean,
  distFreshChecked: boolean,
  acquire: <T>(p: number, fn: () => Promise<T>) => Promise<T>,
  cache: CiCache | null,
  cacheRead: boolean,
): Promise<StageResult> {
  const command = `bun ${planned.args.join(' ')}`;
  if (!planned.enabled) {
    return {
      stage: planned.stage,
      status: 'SKIP',
      seconds: 0,
      command,
      ...(planned.skipReason ? { reason: planned.skipReason } : {}),
      ...(planned.fixHint ? { fixHint: planned.fixHint } : {}),
    };
  }
  const probe = cache ? await cache.checkStage(planned, cacheRead) : null;
  if (probe?.hit) return { stage: planned.stage, status: 'PASS', seconds: probe.seconds, command, cached: true };

  const runSpawn = async (): Promise<StageResult> => {
    const t0 = performance.now();
    const env = resolveStageEnv(planned, distFreshChecked);
    const { cmd, cwd } = resolveSpawnTarget(planned);
    try {
      const proc = Bun.spawn(cmd, {
        cwd,
        env,
        stdin: verbose ? 'inherit' : 'ignore',
        stdout: verbose ? 'inherit' : 'pipe',
        stderr: verbose ? 'inherit' : 'pipe',
      });
      const [code, stdout, stderr] = verbose
        ? [await proc.exited, '', '']
        : await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      const output = [stdout.trim(), stderr.trim()].filter(Boolean).join('\n');
      return {
        stage: planned.stage,
        status: code === 0 ? 'PASS' : 'FAIL',
        seconds: (performance.now() - t0) / 1000,
        command,
        ...(planned.fixHint ? { fixHint: planned.fixHint } : {}),
        ...(code !== 0 && output ? { output } : {}),
      };
    } catch (err) {
      return {
        stage: planned.stage,
        status: 'FAIL',
        seconds: (performance.now() - t0) / 1000,
        command,
        ...(planned.fixHint ? { fixHint: planned.fixHint } : {}),
        output: err instanceof Error ? err.message : String(err),
      };
    }
  };

  const result = UNTHROTTLED.has(planned.stage)
    ? await runSpawn()
    : await acquire(stagePriority(planned.stage), runSpawn);
  if (result.status === 'PASS' && cache && probe && !probe.hit && probe.prepared)
    await cache.recordPass(probe.prepared);
  return result;
}

async function main() {
  process.chdir(ROOT);
  let options: ReturnType<typeof parseCiArgs>;
  try {
    options = parseCiArgs(Bun.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    console.error(USAGE);
    process.exit(1);
  }
  if (options.help) {
    console.log(USAGE);
    process.exit(0);
  }

  const started = performance.now();
  let gitChanges: { changedFiles: string[]; deletedOrRenamedFiles: string[] };
  try {
    gitChanges = options.changed
      ? await detectChangedFiles(options.base)
      : { changedFiles: [], deletedOrRenamedFiles: [] };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (options.json) console.log(JSON.stringify({ ok: false, error: msg }));
    else console.error(msg);
    process.exit(1);
  }

  const plan = planCi({ options, ...gitChanges });
  const verbose = options.verbose && !options.json;
  const cacheRead = !options.noCache && process.env.CI_NO_CACHE !== '1';
  const cache = plan.stages.some((s) => s.enabled && isCacheableStage(s.stage)) ? await createCiCache(ROOT) : null;
  const byName = new Map(plan.stages.map((s) => [s.stage, s]));
  const distFreshChecked = Boolean(byName.get('emit:dist')?.enabled);
  const envConc = Number(process.env.CI_SIDECAR_CONCURRENCY?.trim() || Number.NaN);
  const conc =
    Number.isSafeInteger(envConc) && envConc > 0
      ? envConc
      : Math.max(4, Math.min(6, Math.floor(availableParallelism() / 2)));
  const acquire = createSemaphore(conc);
  const promises = new Map<StageName, Promise<StageResult>>();

  const schedule = (name: StageName): Promise<StageResult> => {
    const existing = promises.get(name);
    if (existing) return existing;
    const planned = byName.get(name);
    if (!planned) throw new Error(`Missing planned stage: ${name}`);
    const p = (async (): Promise<StageResult> => {
      if (!planned.enabled) return executeStage(planned, verbose, distFreshChecked, acquire, cache, cacheRead);
      const deps = await Promise.all(planned.dependsOn.filter((d) => byName.get(d)?.enabled).map(schedule));
      const failed = deps.find((d) => d.status !== 'PASS');
      if (failed) {
        return {
          stage: planned.stage,
          status: 'SKIP',
          seconds: 0,
          command: `bun ${planned.args.join(' ')}`,
          reason: failed.status === 'SKIP' && failed.reason ? failed.reason : `upstream ${failed.stage} failed`,
          ...(planned.fixHint ? { fixHint: planned.fixHint } : {}),
        };
      }
      return executeStage(planned, verbose, distFreshChecked, acquire, cache, cacheRead);
    })();
    promises.set(name, p);
    return p;
  };

  for (const s of [...plan.stages].sort(
    (a, b) => a.dependsOn.length - b.dependsOn.length || stagePriority(b.stage) - stagePriority(a.stage),
  )) {
    void schedule(s.stage);
  }
  const results = await Promise.all(plan.stages.map((s) => schedule(s.stage)));
  if (cache) await cache.flush();
  const totalSeconds = (performance.now() - started) / 1000;
  const ok = results.every((r) => r.status !== 'FAIL');

  if (options.json) {
    console.log(
      JSON.stringify({
        ok,
        mode: plan.mode,
        changedFiles: plan.changedFiles,
        affectedPackages: plan.affectedPackages,
        cacheHits: results.filter((r) => r.cached).length,
        totalSeconds: Number(totalSeconds.toFixed(3)),
        stages: results,
      }),
    );
    process.exit(ok ? 0 : 1);
  }

  const failed = results.filter((r) => r.status === 'FAIL');
  for (const item of failed) {
    console.error(`\n=== FAIL: ${item.stage} (${item.seconds.toFixed(1)}s) ===\ncmd: ${item.command}`);
    if (item.fixHint) console.error(`fix: ${item.fixHint}`);
    if (item.output) console.error(item.output);
  }
  if (options.changed && !plan.changedFiles.length) console.log('No changed files detected; skipping all CI stages.');
  const width = Math.max(14, ...results.map((r) => r.stage.length)) + 2;
  console.log('\nCI summary');
  for (const r of results) {
    const sfx = r.status === 'SKIP' && r.reason ? ` (${r.reason})` : r.cached ? ' (cached)' : '';
    console.log(`${r.stage.padEnd(width)} ${r.status.padEnd(5)} ${r.seconds.toFixed(1)}s${sfx}`);
  }
  console.log(`${'total'.padEnd(width)} ${''.padEnd(5)} ${totalSeconds.toFixed(1)}s`);
  if (failed.length) {
    console.error('\nFailed stages:');
    for (const i of failed) console.error(`  - ${i.stage}: ${i.command}${i.fixHint ? ` (fix: ${i.fixHint})` : ''}`);
  }
  process.exit(ok ? 0 : 1);
}

if (import.meta.main) await main();
