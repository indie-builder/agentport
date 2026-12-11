import {
  chmodSync,
  existsSync,
  type FSWatcher,
  mkdirSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  watch,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

import {
  BACKEND_DIST_PACKAGES,
  collectPackageInputs,
  type PackageDistInput,
  walkDistFiles,
} from './check-dist-fresh.js';

const ALL_BACKEND_PACKAGES = [...BACKEND_DIST_PACKAGES, 'worker', 'api'] as const;
const VALID_BACKEND_SET = new Set<string>(ALL_BACKEND_PACKAGES);

interface EmitBackendDistOptions {
  root?: string | undefined;
  packages?: readonly string[] | undefined;
  all?: boolean | undefined;
  force?: boolean | undefined;
}

interface EmitBackendDistResult {
  packages: string[];
  emitted: number;
  copied: number;
  skipped: number;
  removed: number;
  durationMs: number;
}

function cleanStaleDist(distDir: string, expectedOutRels: ReadonlySet<string>): number {
  if (!existsSync(distDir)) return 0;
  const rootStat = statSync(distDir, { throwIfNoEntry: false });
  if (!rootStat?.isDirectory()) {
    rmSync(distDir, { recursive: true, force: true });
    return 1;
  }

  let removed = 0;
  for (const file of walkDistFiles(distDir)) {
    if (expectedOutRels.has(file.rel)) continue;
    rmSync(file.abs, { force: true });
    removed += 1;
    for (let dir = dirname(file.abs); dir !== distDir; dir = dirname(dir)) {
      const rel = relative(distDir, dir);
      if (!rel || rel.startsWith('..')) break;
      if (readdirSync(dir).length > 0) break;
      rmdirSync(dir);
    }
  }
  return removed;
}

function resolveTargetPackages(opts: EmitBackendDistOptions): string[] {
  if (opts.all && opts.packages) {
    throw new Error('[emit-backend-dist] Cannot combine --all and --packages');
  }
  const raw = opts.all ? [...ALL_BACKEND_PACKAGES] : opts.packages ? [...opts.packages] : [...BACKEND_DIST_PACKAGES];
  if (raw.length === 0) {
    throw new Error('[emit-backend-dist] Package list cannot be empty');
  }
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const pkg of raw) {
    if (!VALID_BACKEND_SET.has(pkg)) {
      throw new Error(
        `[emit-backend-dist] Unknown backend package "${pkg}". Expected one of: ${ALL_BACKEND_PACKAGES.join(', ')}`,
      );
    }
    if (!seen.has(pkg)) {
      seen.add(pkg);
      unique.push(pkg);
    }
  }
  return unique;
}

/**
 * Transpiles backend TypeScript sources 1-to-1 to dist/*.js using Bun.Transpiler
 * and mirrors src JSON assets while pruning stale dist outputs.
 */
export async function emitBackendDist(opts: EmitBackendDistOptions = {}): Promise<EmitBackendDistResult> {
  const t0 = performance.now();
  const root = resolve(opts.root ?? join(dirname(Bun.fileURLToPath(import.meta.url)), '..'));
  const packages = resolveTargetPackages(opts);
  const force = opts.force ?? false;
  const transpiler = new Bun.Transpiler({
    loader: 'ts',
    target: 'bun',
    define: { 'process.env.NODE_ENV': 'process.env.NODE_ENV' },
  });

  let emitted = 0;
  let copied = 0;
  let skipped = 0;
  let removed = 0;

  const createdDirs = new Set<string>();
  const ensureDir = (dir: string) => {
    if (createdDirs.has(dir)) return;
    mkdirSync(dir, { recursive: true });
    createdDirs.add(dir);
  };

  const pendingWrites: Promise<void>[] = [];

  for (const pkg of packages) {
    const pkgDir = join(root, 'packages', pkg);
    const distDir = join(pkgDir, 'dist');
    const inputs = collectPackageInputs(pkgDir);
    const expectedOutRels = new Set(inputs.map((i) => i.outRel));

    removed += cleanStaleDist(distDir, expectedOutRels);
    ensureDir(distDir);

    const writeInput = async (input: PackageDistInput, index: number) => {
      if (!force) {
        const outStat = statSync(input.outPath, { throwIfNoEntry: false });
        if (outStat?.isFile() && outStat.mtimeMs > input.srcMtimeMs) {
          skipped += 1;
          return;
        }
      }
      ensureDir(dirname(input.outPath));
      const tmpPath = `${input.outPath}.tmp-${process.pid}-${index}`;
      try {
        if (input.kind === 'ts') {
          const srcText = await Bun.file(input.srcPath).text();
          const shebangEnd = srcText.startsWith('#!') ? srcText.indexOf('\n') : -1;
          const shebang = srcText.startsWith('#!')
            ? shebangEnd === -1
              ? `${srcText}\n`
              : srcText.slice(0, shebangEnd + 1)
            : '';
          const js = transpiler.transformSync(srcText);
          const body = js.length > 0 ? js : 'export {};\n';
          await Bun.write(tmpPath, shebang && !body.startsWith('#!') ? `${shebang}${body}` : body);
          if (shebang) chmodSync(tmpPath, 0o755);
          renameSync(tmpPath, input.outPath);
          emitted += 1;
        } else {
          await Bun.write(tmpPath, await Bun.file(input.srcPath).bytes());
          renameSync(tmpPath, input.outPath);
          copied += 1;
        }
      } catch (err) {
        rmSync(tmpPath, { force: true });
        throw err;
      }
    };

    for (const [idx, input] of inputs.entries()) {
      pendingWrites.push(writeInput(input, idx));
    }
  }

  await Promise.all(pendingWrites);
  return {
    packages,
    emitted,
    copied,
    skipped,
    removed,
    durationMs: Math.round((performance.now() - t0) * 100) / 100,
  };
}

interface CliOptions extends EmitBackendDistOptions {
  watch?: boolean | undefined;
}

const WATCH_DEBOUNCE_MS = 60;

const formatSummary = (res: EmitBackendDistResult) =>
  `emit-backend-dist: ${res.packages.length} packages (${res.emitted} emitted, ${res.copied} copied, ${res.skipped} skipped, ${res.removed} removed) in ${res.durationMs}ms`;

function parseCliArgs(argv: readonly string[]): CliOptions {
  let all = false;
  let force = false;
  let watchMode = false;
  let packages: string[] | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg) continue;
    if (arg === '--all') {
      all = true;
    } else if (arg === '--force') {
      force = true;
    } else if (arg === '--watch') {
      watchMode = true;
    } else if (arg === '--packages' || arg.startsWith('--packages=')) {
      const val = arg === '--packages' ? argv[++i] : arg.slice('--packages='.length);
      if (!val) throw new Error('[emit-backend-dist] --packages requires a comma-separated package list');
      packages = val
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else {
      throw new Error(`[emit-backend-dist] Unknown argument: ${arg}`);
    }
  }
  return { all, force, watch: watchMode, packages };
}

async function watchBackendDist(opts: EmitBackendDistOptions): Promise<void> {
  const root = resolve(opts.root ?? join(dirname(Bun.fileURLToPath(import.meta.url)), '..'));
  const targetPackages = resolveTargetPackages(opts);
  const dirtyPackages = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<void> | undefined;
  let pending = false;
  let closed = false;
  const watchers: FSWatcher[] = [];

  const runOnce = async (initial: boolean) => {
    if (closed) return;
    if (inFlight) {
      pending = true;
      return;
    }
    const execute = async () => {
      let logNext = initial;
      try {
        do {
          pending = false;
          let stepOpts: EmitBackendDistOptions;
          if (logNext) {
            stepOpts = { root, packages: targetPackages, force: opts.force };
          } else {
            const batch = [...dirtyPackages];
            dirtyPackages.clear();
            if (batch.length === 0) break;
            stepOpts = { root, packages: batch, force: true };
          }
          try {
            const res = await emitBackendDist(stepOpts);
            if (logNext || res.emitted > 0 || res.copied > 0 || res.removed > 0) {
              console.log(formatSummary(res));
            }
          } catch (err) {
            console.error('[emit-backend-dist] watch emit failed:', err);
          }
          logNext = false;
        } while ((pending || dirtyPackages.size > 0) && !closed);
      } finally {
        inFlight = undefined;
      }
    };
    inFlight = execute();
    await inFlight;
  };

  const scheduleEmit = (pkg: string) => {
    if (closed) return;
    dirtyPackages.add(pkg);
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      void runOnce(false);
    }, WATCH_DEBOUNCE_MS);
  };

  const shutdown = async () => {
    if (closed) return;
    closed = true;
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    for (const w of watchers) w.close();
    if (inFlight) {
      await Promise.race([inFlight, Bun.sleep(2000)]);
    }
    process.exit(0);
  };

  process.on('SIGINT', () => {
    void shutdown();
  });
  process.on('SIGTERM', () => {
    void shutdown();
  });

  for (const pkg of targetPackages) {
    const srcDir = join(root, 'packages', pkg, 'src');
    if (!existsSync(srcDir)) continue;
    const watcher = watch(srcDir, { recursive: true }, () => scheduleEmit(pkg)).on('error', (err) =>
      console.error(`[emit-backend-dist] watch error (${pkg}):`, err),
    );
    watchers.push(watcher);
  }

  await runOnce(true);
  console.log(`[emit-backend-dist] watching ${targetPackages.join(', ')}`);
}

if (import.meta.main) {
  const { watch: watchMode, ...emitOpts } = parseCliArgs(process.argv.slice(2));
  if (watchMode) {
    await watchBackendDist(emitOpts);
  } else {
    const res = await emitBackendDist(emitOpts);
    console.log(formatSummary(res));
  }
}
