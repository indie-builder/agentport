import { existsSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, resolve } from 'node:path';

import { createCiCache } from './ci-cache.js';
import { parseCiArgs, parseGitChanges, planCi, type PlannedStage } from './ci-planner.js';

const ROOT = dirname(import.meta.dir);
const USAGE = `Usage: bun scripts/ci.ts [options]\n\nOptions:\n  --fast             Skip build:web, openui:check, formal, e2e\n  --changed [base]   Run only stages affected by git diff against base (default: origin/main -> HEAD)\n  --json             Print a single JSON report to stdout\n  --verbose          Stream stage output live instead of buffering\n  --e2e              Include e2e:suite stage\n  --security         Include audit:high dependency security audit stage\n  --no-cache         Bypass stage cache reads and run all enabled stages live\n  -h, --help         Show this help message`;
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

function git(args: string[], err?: string) {
  const r = Bun.spawnSync(['git', ...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const stderr = r.stderr.toString('utf8').trim();
  if (!r.success && err) throw new Error(stderr ? `${err}: ${stderr}` : err);
  return { ok: r.success, stdout: r.stdout.toString('utf8') };
}

function detectChangedFiles(explicitBase: string | undefined) {
  const base = explicitBase
    ? (git(['rev-parse', '--verify', `${explicitBase}^{commit}`], `Invalid --changed base ref "${explicitBase}"`),
      explicitBase)
    : git(['rev-parse', '--verify', '--quiet', 'origin/main']).ok
      ? 'origin/main'
      : 'HEAD';
  const [changed, deleted] = [new Set<string>(), new Set<string>()];
  const merge = (raw: string, porcelain: boolean) => {
    const p = parseGitChanges(raw, porcelain);
    p.changedFiles.forEach((f) => changed.add(f));
    p.deletedOrRenamedFiles.forEach((f) => deleted.add(f));
  };
  if (base !== 'HEAD' || explicitBase === 'HEAD') {
    const d = base !== 'HEAD' ? git(['diff', '--name-status', '-z', `${base}...HEAD`]) : { ok: false, stdout: '' };
    merge((d.ok ? d : git(['diff', '--name-status', '-z', base], `Failed to diff against "${base}"`)).stdout, false);
  }
  merge(git(['status', '--porcelain=v1', '-z', '-uall'], 'Failed to read git status').stdout, true);
  return { changedFiles: [...changed], deletedOrRenamedFiles: [...deleted] };
}

type Status = 'PASS' | 'FAIL' | 'SKIP';
type StageResult = { stage: string; status: Status; seconds: number; command: string; cached?: true } & Partial<
  Record<'reason' | 'fixHint' | 'output', string>
>;
const mkRes = (p: PlannedStage, status: Status, seconds: number, extra?: Partial<StageResult>): StageResult => {
  const hint = p.fixHint && !extra?.cached ? { fixHint: p.fixHint } : undefined;
  return { stage: p.stage, status, seconds, command: `bun ${p.args.join(' ')}`, ...hint, ...extra };
};

async function main() {
  process.chdir(ROOT);
  let options: ReturnType<typeof parseCiArgs>;
  try {
    options = parseCiArgs(Bun.argv.slice(2));
  } catch (err) {
    console.error(`${errMsg(err)}\n${USAGE}`);
    process.exit(1);
  }
  if (options.help) return console.log(USAGE);

  const started = performance.now();
  let gitChanges = { changedFiles: [] as string[], deletedOrRenamedFiles: [] as string[] };
  if (options.changed) {
    try {
      gitChanges = detectChangedFiles(options.base);
    } catch (err) {
      const msg = errMsg(err);
      console[options.json ? 'log' : 'error'](options.json ? JSON.stringify({ ok: false, error: msg }) : msg);
      process.exit(1);
    }
  }

  const plan = planCi({ options, ...gitChanges });
  const [verbose, cacheRead] = [options.verbose && !options.json, !options.noCache && process.env.CI_NO_CACHE !== '1'];
  const cache = plan.stages.some((s) => s.enabled && s.cacheMatch) ? await createCiCache(ROOT) : null;
  const byName = new Map(plan.stages.map((s) => [s.stage, s]));
  const distChecked = Boolean(byName.get('emit:dist')?.enabled);
  const envC = Number(process.env.CI_SIDECAR_CONCURRENCY?.trim() || Number.NaN);
  const limit = Number.isSafeInteger(envC) && envC > 0 ? envC : Math.max(4, Math.min(6, availableParallelism() >> 1));
  let active = 0;
  const q: { p: number; r: () => void }[] = [];
  const acquire = async <T>(p: number, fn: () => Promise<T>): Promise<T> => {
    if (active < limit) active += 1;
    else
      await new Promise<void>((r) => {
        const i = q.findIndex((x) => x.p < p);
        q.splice(i < 0 ? q.length : i, 0, { p, r });
      });
    try {
      return await fn();
    } finally {
      const next = q.shift();
      if (next) next.r();
      else active -= 1;
    }
  };
  const promises = new Map<string, Promise<StageResult>>();

  const runSpawn = async (p: PlannedStage): Promise<StageResult> => {
    const t0 = performance.now();
    const fresh = distChecked && p.stage === 'openui:check' ? { AGENTPORT_DIST_FRESH_CHECKED: '1' } : undefined;
    const env = p.exec?.env || fresh ? { ...process.env, ...p.exec?.env, ...fresh } : process.env;
    const bin = p.exec?.bin ? resolve(ROOT, p.exec.bin) : null;
    const useBin = Boolean(bin && existsSync(bin));
    const ex = p.exec && (!bin || useBin) ? p.exec : null;
    const cmd = ex ? [useBin && bin ? bin : process.execPath, ...ex.args] : [process.execPath, ...p.args];
    const cwd = ex?.cwd ? resolve(ROOT, ex.cwd) : ROOT;
    let [status, output]: ['PASS' | 'FAIL', string] = ['FAIL', ''];
    try {
      const io = verbose ? 'inherit' : 'pipe';
      const proc = Bun.spawn(cmd, { cwd, env, stdin: verbose ? 'inherit' : 'ignore', stdout: io, stderr: io });
      const [code, out, err] = verbose
        ? [await proc.exited, '', '']
        : await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      status = code === 0 ? 'PASS' : 'FAIL';
      if (code !== 0) output = [out.trim(), err.trim()].filter(Boolean).join('\n');
    } catch (err) {
      output = errMsg(err);
    }
    return mkRes(p, status, (performance.now() - t0) / 1000, output ? { output } : undefined);
  };

  const schedule = (name: string): Promise<StageResult> => {
    const existing = promises.get(name);
    if (existing) return existing;
    const p = byName.get(name);
    if (!p) throw new Error(`Missing planned stage: ${name}`);
    const task = (async (): Promise<StageResult> => {
      if (!p.enabled) return mkRes(p, 'SKIP', 0, p.skipReason ? { reason: p.skipReason } : undefined);
      const deps = await Promise.all(p.dependsOn.filter((d) => byName.get(d)?.enabled).map(schedule));
      const bad = deps.find((d) => d.status !== 'PASS');
      if (bad) {
        const reason = bad.status === 'SKIP' && bad.reason ? bad.reason : `upstream ${bad.stage} failed`;
        return mkRes(p, 'SKIP', 0, { reason });
      }
      const probe = cache ? await cache.checkStage(p, cacheRead) : null;
      if (probe?.hit) return mkRes(p, 'PASS', probe.seconds, { cached: true });
      const res = p.priority === Infinity ? await runSpawn(p) : await acquire(p.priority, () => runSpawn(p));
      if (res.status === 'PASS' && cache && probe && !probe.hit && probe.prepared)
        await cache.recordPass(probe.prepared);
      return res;
    })();
    promises.set(name, task);
    return task;
  };

  for (const s of [...plan.stages].sort((a, b) => a.dependsOn.length - b.dependsOn.length || b.priority - a.priority))
    void schedule(s.stage);
  const stages = await Promise.all(plan.stages.map((s) => schedule(s.stage)));
  if (cache) await cache.flush();
  const totalSeconds = Number(((performance.now() - started) / 1000).toFixed(3));
  const ok = stages.every((r) => r.status !== 'FAIL');
  if (options.json) {
    const { mode, changedFiles, affectedPackages } = plan;
    const cacheHits = stages.filter((r) => r.cached).length;
    console.log(JSON.stringify({ ok, mode, changedFiles, affectedPackages, cacheHits, totalSeconds, stages }));
    process.exit(ok ? 0 : 1);
  }
  const failed = stages.filter((r) => r.status === 'FAIL');
  for (const i of failed)
    console.error(
      `\n=== FAIL: ${i.stage} (${i.seconds.toFixed(1)}s) ===\ncmd: ${i.command}${i.fixHint ? `\nfix: ${i.fixHint}` : ''}${i.output ? `\n${i.output}` : ''}`,
    );
  if (options.changed && !plan.changedFiles.length) console.log('No changed files detected; skipping all CI stages.');
  const w = Math.max(14, ...stages.map((r) => r.stage.length)) + 2;
  const rows = stages.map(
    (r) =>
      `${r.stage.padEnd(w)} ${r.status.padEnd(5)} ${r.seconds.toFixed(1)}s${r.status === 'SKIP' && r.reason ? ` (${r.reason})` : r.cached ? ' (cached)' : ''}`,
  );
  console.log(`\nCI summary\n${rows.join('\n')}\n${'total'.padEnd(w)} ${''.padEnd(5)} ${totalSeconds.toFixed(1)}s`);
  if (failed.length) {
    const list = failed.map((i) => `  - ${i.stage}: ${i.command}${i.fixHint ? ` (fix: ${i.fixHint})` : ''}`).join('\n');
    console.error(`\nFailed stages:\n${list}`);
  }
  process.exit(ok ? 0 : 1);
}

if (import.meta.main) await main();
