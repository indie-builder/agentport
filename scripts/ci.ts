import { dirname } from 'node:path';
import {
  type PlannedStage,
  parseCiArgs,
  parseGitDiffNameStatus,
  parseGitStatusPorcelain,
  planCi,
  type StageName,
} from './ci-planner.js';

process.chdir(dirname(import.meta.dir));

type StageResult = {
  stage: StageName;
  status: 'PASS' | 'FAIL' | 'SKIP';
  seconds: number;
  command: string;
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
  -h, --help         Show this help message`;

const runGit = async (args: string[]) => {
  const proc = Bun.spawn(['git', ...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { ok: code === 0, stdout, stderr };
};

const gitErr = (prefix: string, res: { stderr: string }) =>
  res.stderr.trim() ? `${prefix}: ${res.stderr.trim()}` : prefix;

async function detectChangedFiles(explicitBase: string | undefined) {
  let base = explicitBase;
  if (base) {
    const v = await runGit(['rev-parse', '--verify', `${base}^{commit}`]);
    if (!v.ok) throw new Error(gitErr(`Invalid --changed base ref "${base}"`, v));
  } else {
    base = (await runGit(['rev-parse', '--verify', '--quiet', 'origin/main'])).ok
      ? 'origin/main'
      : 'HEAD';
  }
  const changed = new Set<string>();
  const deleted = new Set<string>();
  const add = (p: { changedFiles: string[]; deletedOrRenamedFiles: string[] }) => {
    for (const f of p.changedFiles) changed.add(f);
    for (const f of p.deletedOrRenamedFiles) deleted.add(f);
  };
  if (base !== 'HEAD' || explicitBase === 'HEAD') {
    let diff = await runGit([
      'diff',
      '--name-status',
      '-z',
      base === 'HEAD' ? 'HEAD' : `${base}...HEAD`,
    ]);
    if (!diff.ok && base !== 'HEAD') diff = await runGit(['diff', '--name-status', '-z', base]);
    if (!diff.ok) throw new Error(gitErr(`Failed to diff against "${base}"`, diff));
    add(parseGitDiffNameStatus(diff.stdout));
  }
  const status = await runGit(['status', '--porcelain=v1', '-z', '-uall']);
  if (!status.ok) throw new Error(gitErr('Failed to read git status', status));
  add(parseGitStatusPorcelain(status.stdout));
  return { changedFiles: [...changed], deletedOrRenamedFiles: [...deleted] };
}

const UNTHROTTLED = new Set<StageName>(['typecheck:backend', 'test', 'e2e']);
const SIDECAR_PRIORITY: Partial<Record<StageName, number>> = {
  formal: 100,
  'build:web': 90,
  'typecheck:tests': 85,
  'lint:contract': 70,
  'lint:deadcode': 65,
  'lint:db': 60,
  'lint:design': 55,
  'openui:check': 50,
  'typecheck:e2e': 45,
  'lint:ratchet': 40,
  'typecheck:scripts': 35,
  'lint:biome': 30,
  'lint:lines': 20,
  'typecheck:web': 15,
  'audit:high': 10,
  'lint:docs': 5,
  'lint:focus': 2,
};
const priorityOf = (s: StageName) =>
  UNTHROTTLED.has(s) ? Number.MAX_SAFE_INTEGER : (SIDECAR_PRIORITY[s] ?? 0);

const createSemaphore = (limit: number) => {
  let active = 0;
  const queue: { priority: number; resolve: () => void }[] = [];
  return async <T>(priority: number, fn: () => Promise<T>): Promise<T> => {
    if (active < limit) active += 1;
    else {
      await new Promise<void>((resolve) => {
        const idx = queue.findIndex((item) => item.priority < priority);
        if (idx === -1) queue.push({ priority, resolve });
        else queue.splice(idx, 0, { priority, resolve });
      });
    }
    try {
      return await fn();
    } finally {
      const next = queue.shift();
      if (next) next.resolve();
      else active -= 1;
    }
  };
};

async function executeStage(
  planned: PlannedStage,
  verbose: boolean,
  typecheckRan: boolean,
  acquireSidecar: <T>(priority: number, fn: () => Promise<T>) => Promise<T>,
): Promise<StageResult> {
  const command = `bun ${planned.args.join(' ')}`;
  const hint = planned.fixHint ? { fixHint: planned.fixHint } : {};
  if (!planned.enabled) {
    return {
      stage: planned.stage,
      status: 'SKIP',
      seconds: 0,
      command,
      ...(planned.skipReason ? { reason: planned.skipReason } : {}),
      ...hint,
    };
  }
  const runSpawn = async (): Promise<StageResult> => {
    const started = performance.now();
    const env =
      typecheckRan && planned.stage === 'test'
        ? { ...process.env, AGENTPORT_DIST_FRESH_CHECKED: '1' }
        : process.env;
    try {
      const proc = Bun.spawn([process.execPath, ...planned.args], {
        env,
        stdin: verbose ? 'inherit' : 'ignore',
        stdout: verbose ? 'inherit' : 'pipe',
        stderr: verbose ? 'inherit' : 'pipe',
      });
      const [code, stdout, stderr] = verbose
        ? [await proc.exited, '', '']
        : await Promise.all([
            proc.exited,
            new Response(proc.stdout).text(),
            new Response(proc.stderr).text(),
          ]);
      const output = [stdout.trim(), stderr.trim()].filter(Boolean).join('\n');
      return {
        stage: planned.stage,
        status: code === 0 ? 'PASS' : 'FAIL',
        seconds: (performance.now() - started) / 1000,
        command,
        ...hint,
        ...(code !== 0 && output ? { output } : {}),
      };
    } catch (error) {
      return {
        stage: planned.stage,
        status: 'FAIL',
        seconds: (performance.now() - started) / 1000,
        command,
        ...hint,
        output: error instanceof Error ? error.message : String(error),
      };
    }
  };
  return UNTHROTTLED.has(planned.stage)
    ? runSpawn()
    : acquireSidecar(priorityOf(planned.stage), runSpawn);
}

let options: ReturnType<typeof parseCiArgs>;
try {
  options = parseCiArgs(Bun.argv.slice(2));
} catch (error) {
  console.error(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
  process.exit(1);
}
if (options.help) {
  console.log(USAGE);
  process.exit(0);
}

const started = performance.now();
let gitChanges = { changedFiles: [] as string[], deletedOrRenamedFiles: [] as string[] };
if (options.changed) {
  try {
    gitChanges = await detectChangedFiles(options.base);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (options.json) console.log(JSON.stringify({ ok: false, error: message }));
    else console.error(message);
    process.exit(1);
  }
}

const plan = planCi({ options, ...gitChanges });
const verbose = options.verbose && !options.json;
const stagePromises = new Map<StageName, Promise<StageResult>>();
const plannedByName = new Map(plan.stages.map((s) => [s.stage, s]));
const typecheckRan = Boolean(plannedByName.get('typecheck:backend')?.enabled);
const rawConc = Number(process.env.CI_SIDECAR_CONCURRENCY?.trim());
const acquireSidecar = createSemaphore(Number.isSafeInteger(rawConc) && rawConc > 0 ? rawConc : 3);

const schedule = (stageName: StageName): Promise<StageResult> => {
  const existing = stagePromises.get(stageName);
  if (existing) return existing;
  const planned = plannedByName.get(stageName);
  if (!planned) throw new Error(`Missing planned stage: ${stageName}`);
  const promise = (async () => {
    if (!planned.enabled) return executeStage(planned, verbose, typecheckRan, acquireSidecar);
    const deps = await Promise.all(
      planned.dependsOn.filter((d) => plannedByName.get(d)?.enabled).map(schedule),
    );
    const gate = deps.find((d) => d.status !== 'PASS');
    if (gate) {
      return {
        stage: planned.stage,
        status: 'SKIP' as const,
        seconds: 0,
        command: `bun ${planned.args.join(' ')}`,
        reason:
          gate.status === 'SKIP' && gate.reason ? gate.reason : `upstream ${gate.stage} failed`,
        ...(planned.fixHint ? { fixHint: planned.fixHint } : {}),
      };
    }
    return executeStage(planned, verbose, typecheckRan, acquireSidecar);
  })();
  stagePromises.set(stageName, promise);
  return promise;
};

for (const s of [...plan.stages].sort(
  (a, b) => a.dependsOn.length - b.dependsOn.length || priorityOf(b.stage) - priorityOf(a.stage),
)) {
  schedule(s.stage);
}
const results = await Promise.all(plan.stages.map((s) => schedule(s.stage)));
const totalSeconds = (performance.now() - started) / 1000;
const ok = results.every((r) => r.status !== 'FAIL');

if (options.json) {
  console.log(
    JSON.stringify({
      ok,
      mode: plan.mode,
      changedFiles: plan.changedFiles,
      affectedPackages: plan.affectedPackages,
      totalSeconds: Number(totalSeconds.toFixed(3)),
      stages: results,
    }),
  );
  process.exit(ok ? 0 : 1);
}

const failed = results.filter((r) => r.status === 'FAIL');
for (const item of failed) {
  console.error(
    `\n=== FAIL: ${item.stage} (${item.seconds.toFixed(1)}s) ===\ncmd: ${item.command}`,
  );
  if (item.fixHint) console.error(`fix: ${item.fixHint}`);
  if (item.output) console.error(item.output);
}
if (options.changed && !plan.changedFiles.length)
  console.log('No changed files detected; skipping all CI stages.');
const width = Math.max(14, ...results.map((r) => r.stage.length)) + 2;
console.log('\nCI summary');
for (const r of results) {
  console.log(
    `${r.stage.padEnd(width)} ${r.status.padEnd(5)} ${r.seconds.toFixed(1)}s${r.status === 'SKIP' && r.reason ? ` (${r.reason})` : ''}`,
  );
}
console.log(`${'total'.padEnd(width)} ${''.padEnd(5)} ${totalSeconds.toFixed(1)}s`);
if (failed.length) {
  console.error('\nFailed stages:');
  for (const item of failed)
    console.error(
      `  - ${item.stage}: ${item.command}${item.fixHint ? ` (fix: ${item.fixHint})` : ''}`,
    );
}
process.exitCode = ok ? 0 : 1;
