import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

export const BACKEND_DIST_PACKAGES = ['shared', 'contract', 'core', 'db', 'sandbox', 'sdk', 'cli'] as const;

export interface PackageDistInput {
  kind: 'ts' | 'json';
  srcRel: string;
  outRel: string;
  srcPath: string;
  outPath: string;
  srcMtimeMs: number;
}

const normRel = (baseDir: string, fullPath: string) => relative(baseDir, fullPath).replace(/\\/g, '/');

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

export function collectPackageInputs(pkgDir: string): PackageDistInput[] {
  const srcDir = join(pkgDir, 'src');
  if (!existsSync(srcDir)) return [];
  const distDir = join(pkgDir, 'dist');
  const inputs: PackageDistInput[] = [];
  for (const stack = [srcDir]; stack.length > 0;) {
    const cur = stack.pop();
    if (!cur) continue;
    for (const e of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, e.name);
      if (e.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!e.isFile()) continue;
      const isTs = e.name.endsWith('.ts') && !e.name.endsWith('.d.ts');
      const isJson = e.name.endsWith('.json');
      if (!isTs && !isJson) continue;
      const srcRel = normRel(srcDir, full);
      const outRel = isTs ? `${srcRel.slice(0, -3)}.js` : srcRel;
      inputs.push({
        kind: isTs ? 'ts' : 'json',
        srcRel,
        outRel,
        srcPath: full,
        outPath: join(distDir, outRel),
        srcMtimeMs: statSync(full).mtimeMs,
      });
    }
  }
  return inputs;
}

export function walkDistFiles(distDir: string): { abs: string; rel: string; size: number; mtimeMs: number }[] {
  const rootStat = statSync(distDir, { throwIfNoEntry: false });
  if (!rootStat?.isDirectory()) return [];
  const files: { abs: string; rel: string; size: number; mtimeMs: number }[] = [];
  for (const stack = [distDir]; stack.length > 0;) {
    const cur = stack.pop();
    if (!cur) continue;
    for (const e of readdirSync(cur, { withFileTypes: true })) {
      const abs = join(cur, e.name);
      if (e.isDirectory()) {
        stack.push(abs);
      } else if (e.isFile()) {
        const s = statSync(abs);
        files.push({ abs, rel: normRel(distDir, abs), size: s.size, mtimeMs: s.mtimeMs });
      }
    }
  }
  return files;
}

export function findStaleDistPackages(root: string, packages: readonly string[]) {
  const stale: { pkg: string; reason: 'missing' | 'stale'; detail: string }[] = [];
  for (const pkg of packages) {
    const pkgDir = join(root, 'packages', pkg);
    const distDir = join(pkgDir, 'dist');
    const distFiles = walkDistFiles(distDir);
    if (distFiles.length === 0) {
      stale.push({ pkg, reason: 'missing', detail: 'dist' });
      continue;
    }
    const pkgJson = join(pkgDir, 'package.json');
    const exports = existsSync(pkgJson)
      ? (JSON.parse(readFileSync(pkgJson, 'utf8')) as { exports?: unknown }).exports
      : undefined;
    const missingExport = collectDistTargets(exports).find((t) => !existsSync(join(pkgDir, t)));
    if (missingExport) {
      stale.push({ pkg, reason: 'missing', detail: missingExport });
      continue;
    }
    const inputs = collectPackageInputs(pkgDir);
    const expectedOutRels = new Set(inputs.map((i) => i.outRel));
    const distMap = new Map(distFiles.map((f) => [f.rel, f]));
    let issue: { reason: 'missing' | 'stale'; detail: string } | undefined;
    for (const input of inputs) {
      const outFile = distMap.get(input.outRel);
      if (!outFile) {
        issue = { reason: 'missing', detail: `dist/${input.outRel}` };
        break;
      }
      if (input.srcMtimeMs > outFile.mtimeMs + 50) {
        issue = { reason: 'stale', detail: `src/${input.srcRel}` };
        break;
      }
    }
    if (!issue) {
      const orphan = distFiles.find(
        (f) => (f.rel.endsWith('.js') || f.rel.endsWith('.json')) && !expectedOutRels.has(f.rel),
      );
      if (orphan) issue = { reason: 'stale', detail: `dist/${orphan.rel}` };
    }
    if (issue) stale.push({ pkg, ...issue });
  }
  return stale;
}

const formatStaleError = (stale: readonly { pkg: string; reason: string; detail: string }[]) =>
  `[dist-fresh] workspace 构建产物缺失或早于源码: ${stale.map((i) => `${i.pkg} (${i.reason}: ${i.detail})`).join(', ')}. 请先运行 bun run emit:dist（或 bun run typecheck:backend，或加 --auto-build / AGENTPORT_AUTO_BUILD=1）后再跑测试。`;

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
    const res = Bun.spawnSync([process.execPath, join(opts.root, 'scripts', 'emit-backend-dist.ts')], {
      cwd: opts.root,
      stdin: 'inherit',
      stdout: 'inherit',
      stderr: 'inherit',
    });
    if (!res.success)
      throw new Error(
        `[dist-fresh] 自动构建失败 (exit ${res.exitCode ?? 1})，请先手动执行 bun run emit:dist（或 bun run typecheck:backend）。`,
      );
    const rem = findStaleDistPackages(opts.root, opts.packages);
    if (!rem.length) return;
    throw new Error(formatStaleError(rem));
  }
  throw new Error(formatStaleError(stale));
}
