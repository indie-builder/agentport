import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

export const BACKEND_DIST_PACKAGES = ['shared', 'contract', 'core', 'db', 'sandbox'] as const;

type StalePackage = { pkg: string; reason: 'missing' | 'stale'; detail: string };

const collectDistExportTargets = (value: unknown): string[] => {
  if (typeof value === 'string')
    return (value.startsWith('./dist/') || value.startsWith('dist/')) && !value.includes('*')
      ? [value]
      : [];
  if (Array.isArray(value)) return value.flatMap(collectDistExportTargets);
  return value !== null && typeof value === 'object'
    ? Object.values(value).flatMap(collectDistExportTargets)
    : [];
};

const SRC_INPUT_PATTERN = /\.(?:[cm]?[jt]sx?|json)$/;

function walkLatestMtime(dir: string, baseDir: string, filePattern?: RegExp) {
  let count = 0;
  let maxMtimeMs = 0;
  let newestPath = '';
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && (!filePattern || filePattern.test(entry.name))) {
        count += 1;
        const mtimeMs = statSync(full).mtimeMs;
        if (mtimeMs > maxMtimeMs) {
          maxMtimeMs = mtimeMs;
          newestPath = relative(baseDir, full).replace(/\\/g, '/');
        }
      }
    }
  }
  return { count, maxMtimeMs, newestPath };
}

function findStaleDistPackages(root: string, packages: readonly string[]): StalePackage[] {
  const stale: StalePackage[] = [];
  for (const pkg of packages) {
    const pkgDir = join(root, 'packages', pkg);
    const distDir = join(pkgDir, 'dist');
    const distStats = existsSync(distDir)
      ? walkLatestMtime(distDir, pkgDir)
      : { count: 0, maxMtimeMs: 0, newestPath: '' };
    if (distStats.count === 0) {
      stale.push({ pkg, reason: 'missing', detail: 'dist' });
      continue;
    }
    const pkgJsonPath = join(pkgDir, 'package.json');
    const targets = existsSync(pkgJsonPath)
      ? collectDistExportTargets(
          (JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as { exports?: unknown }).exports,
        )
      : [];
    const missingTarget = targets.find((t) => !existsSync(join(pkgDir, t)));
    if (missingTarget) {
      stale.push({ pkg, reason: 'missing', detail: missingTarget });
      continue;
    }

    const srcDir = join(pkgDir, 'src');
    let latestSrc = existsSync(srcDir)
      ? walkLatestMtime(srcDir, pkgDir, SRC_INPUT_PATTERN)
      : { maxMtimeMs: 0, newestPath: '' };
    for (const meta of ['package.json', 'tsconfig.json']) {
      const metaPath = join(pkgDir, meta);
      if (existsSync(metaPath)) {
        const mtimeMs = statSync(metaPath).mtimeMs;
        if (mtimeMs > latestSrc.maxMtimeMs) latestSrc = { maxMtimeMs: mtimeMs, newestPath: meta };
      }
    }
    const tsbuildinfo = join(pkgDir, 'tsconfig.tsbuildinfo');
    const latestBuild = Math.max(
      distStats.maxMtimeMs,
      existsSync(tsbuildinfo) ? statSync(tsbuildinfo).mtimeMs : 0,
    );
    if (latestSrc.maxMtimeMs > latestBuild + 50)
      stale.push({ pkg, reason: 'stale', detail: latestSrc.newestPath });
  }
  return stale;
}

const formatStaleError = (stale: readonly StalePackage[]) =>
  `[dist-fresh] workspace 构建产物缺失或早于源码: ${stale.map((s) => `${s.pkg} (${s.reason}: ${s.detail})`).join(', ')}. 请先运行 bun run typecheck:backend（或加 --auto-build / AGENTPORT_AUTO_BUILD=1）后再跑测试。`;

export function ensureDistFresh(options: {
  root: string;
  packages: readonly string[];
  autoBuild?: boolean | undefined;
  env?: NodeJS.ProcessEnv | undefined;
}): void {
  const env = options.env ?? process.env;
  if (env.AGENTPORT_DIST_FRESH_CHECKED === '1' || env.AGENTPORT_SKIP_DIST_CHECK === '1') return;
  const initialStale = findStaleDistPackages(options.root, options.packages);
  if (initialStale.length === 0) return;
  if (options.autoBuild || env.AGENTPORT_AUTO_BUILD === '1') {
    const build = Bun.spawnSync([process.execPath, 'run', 'typecheck:backend'], {
      cwd: options.root,
      stdin: 'inherit',
      stdout: 'inherit',
      stderr: 'inherit',
    });
    if (!build.success) {
      throw new Error(
        `[dist-fresh] 自动构建失败 (exit ${build.exitCode ?? 1})，请先手动执行 bun run typecheck:backend。`,
      );
    }
    const remaining = findStaleDistPackages(options.root, options.packages);
    if (remaining.length === 0) return;
    throw new Error(formatStaleError(remaining));
  }
  throw new Error(formatStaleError(initialStale));
}
