import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

export const BACKEND_DIST_PACKAGES = ['shared', 'contract', 'core', 'db', 'sandbox'] as const;
const SRC_INPUT_RE = /\.(?:[cm]?[jt]sx?|json)$/;

const collectDistTargets = (v: unknown): string[] =>
  typeof v === 'string'
    ? (v.startsWith('./dist/') || v.startsWith('dist/')) && !v.includes('*')
      ? [v]
      : []
    : Array.isArray(v)
      ? v.flatMap(collectDistTargets)
      : v && typeof v === 'object'
        ? Object.values(v).flatMap(collectDistTargets)
        : [];

function walkLatestMtime(dir: string, baseDir: string, pattern?: RegExp) {
  let count = 0;
  let maxMtimeMs = 0;
  let newestPath = '';
  for (const stack = [dir]; stack.length > 0; ) {
    const cur = stack.pop();
    if (!cur) continue;
    for (const e of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile() && (!pattern || pattern.test(e.name))) {
        count += 1;
        const m = statSync(full).mtimeMs;
        if (m > maxMtimeMs) {
          maxMtimeMs = m;
          newestPath = relative(baseDir, full).replace(/\\/g, '/');
        }
      }
    }
  }
  return { count, maxMtimeMs, newestPath };
}

export function findStaleDistPackages(root: string, packages: readonly string[]) {
  const stale: { pkg: string; reason: 'missing' | 'stale'; detail: string }[] = [];
  for (const pkg of packages) {
    const pkgDir = join(root, 'packages', pkg);
    const distDir = join(pkgDir, 'dist');
    const dist = existsSync(distDir) ? walkLatestMtime(distDir, pkgDir) : null;
    if (!dist || dist.count === 0) {
      stale.push({ pkg, reason: 'missing', detail: 'dist' });
      continue;
    }
    const pkgJson = join(pkgDir, 'package.json');
    const exports = existsSync(pkgJson)
      ? (JSON.parse(readFileSync(pkgJson, 'utf8')) as { exports?: unknown }).exports
      : undefined;
    const missing = collectDistTargets(exports).find((t) => !existsSync(join(pkgDir, t)));
    if (missing) {
      stale.push({ pkg, reason: 'missing', detail: missing });
      continue;
    }
    const srcDir = join(pkgDir, 'src');
    let latestSrc = existsSync(srcDir)
      ? walkLatestMtime(srcDir, pkgDir, SRC_INPUT_RE)
      : { maxMtimeMs: 0, newestPath: '' };
    for (const meta of ['package.json', 'tsconfig.json']) {
      const p = join(pkgDir, meta);
      if (existsSync(p)) {
        const m = statSync(p).mtimeMs;
        if (m > latestSrc.maxMtimeMs) latestSrc = { maxMtimeMs: m, newestPath: meta };
      }
    }
    const tsbi = join(pkgDir, 'tsconfig.tsbuildinfo');
    const latestBuild = Math.max(dist.maxMtimeMs, existsSync(tsbi) ? statSync(tsbi).mtimeMs : 0);
    if (latestSrc.maxMtimeMs > latestBuild + 50)
      stale.push({ pkg, reason: 'stale', detail: latestSrc.newestPath });
  }
  return stale;
}

const formatStaleError = (stale: readonly { pkg: string; reason: string; detail: string }[]) =>
  `[dist-fresh] workspace 构建产物缺失或早于源码: ${stale.map((i) => `${i.pkg} (${i.reason}: ${i.detail})`).join(', ')}. 请先运行 bun run typecheck:backend（或加 --auto-build / AGENTPORT_AUTO_BUILD=1）后再跑测试。`;

export function ensureDistFresh(opts: {
  root: string;
  packages: readonly string[];
  autoBuild?: boolean | undefined;
  env?: NodeJS.ProcessEnv | undefined;
}): void {
  const env = opts.env ?? process.env;
  if (env.AGENTPORT_DIST_FRESH_CHECKED === '1' || env.AGENTPORT_SKIP_DIST_CHECK === '1') return;
  const stale = findStaleDistPackages(opts.root, opts.packages);
  if (!stale.length) return;
  if (opts.autoBuild || env.AGENTPORT_AUTO_BUILD === '1') {
    const res = Bun.spawnSync([process.execPath, 'run', 'typecheck:backend'], {
      cwd: opts.root,
      stdin: 'inherit',
      stdout: 'inherit',
      stderr: 'inherit',
    });
    if (!res.success)
      throw new Error(
        `[dist-fresh] 自动构建失败 (exit ${res.exitCode ?? 1})，请先手动执行 bun run typecheck:backend。`,
      );
    const rem = findStaleDistPackages(opts.root, opts.packages);
    if (!rem.length) return;
    throw new Error(formatStaleError(rem));
  }
  throw new Error(formatStaleError(stale));
}
