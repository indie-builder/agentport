import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmdirSync, rmSync, statSync, watch } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

import { BACKEND_DIST_PACKAGES, collectPackageInputs, walkDistFiles } from './check-dist-fresh.js';

const ALL = [...BACKEND_DIST_PACKAGES, 'worker', 'api'] as const;
const VALID = new Set<string>(ALL);
const DEFAULT_ROOT = resolve(import.meta.dir, '..');
const define = { 'process.env.NODE_ENV': 'process.env.NODE_ENV' };
const TRANSPILER = new Bun.Transpiler({ loader: 'ts', target: 'bun', define });
const err = (msg: string) => new Error(`[emit-backend-dist] ${msg}`);
type EmitOptions = {
  root?: string;
  packages?: readonly string[];
  all?: boolean;
  force?: boolean;
  skipUnchanged?: boolean;
};

function cleanStaleDist(distDir: string, expected: ReadonlySet<string>): number {
  const st = statSync(distDir, { throwIfNoEntry: false });
  if (!st?.isDirectory()) return st ? (rmSync(distDir, { recursive: true, force: true }), 1) : 0;
  let removed = 0;
  for (const { rel, abs } of walkDistFiles(distDir)) {
    if (expected.has(rel)) continue;
    rmSync(abs, { force: true });
    removed += 1;
    for (let d = dirname(abs); d !== distDir && !relative(distDir, d).startsWith('..') && !readdirSync(d).length;) {
      rmdirSync(d);
      d = dirname(d);
    }
  }
  return removed;
}

function resolvePackages(opts: EmitOptions): string[] {
  if (opts.all && opts.packages) throw err('Cannot combine --all and --packages');
  const raw = opts.all ? ALL : (opts.packages ?? BACKEND_DIST_PACKAGES);
  if (!raw.length) throw err('Package list cannot be empty');
  const bad = raw.find((p) => !VALID.has(p));
  if (bad) throw err(`Unknown backend package "${bad}". Expected one of: ${ALL.join(', ')}`);
  return [...new Set(raw)];
}

export async function emitBackendDist(opts: EmitOptions = {}) {
  const t0 = performance.now();
  const root = resolve(opts.root ?? DEFAULT_ROOT);
  const packages = resolvePackages(opts);
  const dirs = new Set<string>();
  const mk = (d: string) => (!dirs.has(d) && mkdirSync(d, { recursive: true }), dirs.add(d));
  const stats = { emitted: 0, copied: 0, skipped: 0, removed: 0 };

  await Promise.all(
    packages.flatMap((pkg) => {
      const distDir = join(root, 'packages', pkg, 'dist');
      const inputs = collectPackageInputs(join(root, 'packages', pkg));
      stats.removed += cleanStaleDist(distDir, new Set(inputs.map((i) => i.outRel)));
      mk(distDir);
      return inputs.map(async (input, idx) => {
        const outStat = opts.force ? undefined : statSync(input.outPath, { throwIfNoEntry: false });
        if (outStat?.isFile() && outStat.mtimeMs > input.srcMtimeMs) return void (stats.skipped += 1);
        mk(dirname(input.outPath));
        const tmp = `${input.outPath}.tmp-${process.pid}-${idx}`;
        try {
          const isTs = input.kind === 'ts';
          const file = Bun.file(input.srcPath);
          const src = isTs ? await file.text() : undefined;
          const shebang = src?.startsWith('#!') ? `${src.match(/^#![^\n]*/)?.[0] ?? ''}\n` : '';
          const body = src !== undefined ? TRANSPILER.transformSync(src) || 'export {};\n' : await file.bytes();
          const out = typeof body === 'string' && shebang && !body.startsWith('#!') ? `${shebang}${body}` : body;
          if (opts.skipUnchanged && outStat?.isFile() && (!shebang || Boolean(outStat.mode & 0o111))) {
            const cur = Bun.file(input.outPath);
            const same =
              typeof out === 'string' ? (await cur.text()) === out : Buffer.from(await cur.bytes()).equals(out);
            if (same) return void (stats.skipped += 1);
          }
          await Bun.write(tmp, out);
          if (shebang) chmodSync(tmp, 0o755);
          renameSync(tmp, input.outPath);
          stats[isTs ? 'emitted' : 'copied'] += 1;
        } catch (e) {
          rmSync(tmp, { force: true });
          throw e;
        }
      });
    }),
  );
  return { packages, ...stats, durationMs: Math.round((performance.now() - t0) * 100) / 100 };
}

const fmt = (r: Awaited<ReturnType<typeof emitBackendDist>>) =>
  `emit-backend-dist: ${r.packages.length} packages (${r.emitted} emitted, ${r.copied} copied, ${r.skipped} skipped, ${r.removed} removed) in ${r.durationMs}ms`;

async function watchBackendDist(opts: EmitOptions) {
  const root = resolve(opts.root ?? DEFAULT_ROOT);
  const targets = resolvePackages(opts);
  console.log(fmt(await emitBackendDist({ root, packages: targets, force: Boolean(opts.force) })));
  const dirty = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<void> | undefined;
  let closed = false;
  const flush = () => {
    if (closed || inFlight) return;
    inFlight = (async () => {
      while (!closed && dirty.size > 0) {
        const batch = [...dirty];
        dirty.clear();
        try {
          const res = await emitBackendDist({ root, packages: batch, skipUnchanged: true });
          if (res.emitted || res.copied || res.removed) console.log(fmt(res));
        } catch (e) {
          console.error('[emit-backend-dist] watch emit failed:', e);
        }
      }
      inFlight = undefined;
    })();
  };
  const onEvt = (p: string) => {
    if (closed) return;
    dirty.add(p);
    clearTimeout(timer);
    timer = setTimeout(flush, 60);
  };
  const watchers = targets.flatMap((p) => {
    const d = join(root, 'packages', p, 'src');
    const onErr = (e: Error) => console.error(`[emit-backend-dist] watch error (${p}):`, e);
    return existsSync(d) ? [watch(d, { recursive: true }, () => onEvt(p)).on('error', onErr)] : [];
  });
  const stop = async () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    for (const w of watchers) w.close();
    if (inFlight) await Promise.race([inFlight, Bun.sleep(2000)]);
    process.exit(0);
  };
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => void stop());
  console.log(`[emit-backend-dist] watching ${targets.join(', ')}`);
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const opts: EmitOptions & { watch?: boolean } = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--all') opts.all = true;
    else if (a === '--force') opts.force = true;
    else if (a === '--watch') opts.watch = true;
    else if (a === '--packages' || a?.startsWith('--packages=')) {
      const v = a === '--packages' ? argv[++i] : a.slice(11);
      if (!v) throw err('--packages requires a comma-separated package list');
      opts.packages = v.split(',').flatMap((s) => (s.trim() ? [s.trim()] : []));
    } else if (a) throw err(`Unknown argument: ${a}`);
  }
  const { watch: watchMode, ...emitOpts } = opts;
  if (watchMode) await watchBackendDist(emitOpts);
  else console.log(fmt(await emitBackendDist(emitOpts)));
}
