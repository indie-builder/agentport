import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const BACKEND_DIST_PACKAGES = ['shared', 'contract', 'core', 'db', 'sandbox', 'sdk', 'cli'] as const;
export type PackageDistInput = { kind: 'ts' | 'json'; srcMtimeMs: number } & Record<
  'srcRel' | 'outRel' | 'srcPath' | 'outPath',
  string
>;

function distTargets(v: unknown): string[] {
  if (typeof v === 'string') return /^(?:\.\/)?dist\//.test(v) && !v.includes('*') ? [v] : [];
  if (Array.isArray(v)) return v.flatMap(distTargets);
  return v && typeof v === 'object' ? Object.values(v).flatMap(distTargets) : [];
}

export function walkDistFiles(dir: string) {
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return [];
  return [...new Bun.Glob('**/*').scanSync({ cwd: dir, onlyFiles: true, dot: true })].map((p) => {
    const [rel, abs] = [p.replaceAll('\\', '/'), join(dir, p)];
    const { size, mtimeMs } = statSync(abs);
    return { abs, rel, size, mtimeMs };
  });
}

export function collectPackageInputs(pkgDir: string): PackageDistInput[] {
  const distDir = join(pkgDir, 'dist');
  return walkDistFiles(join(pkgDir, 'src')).flatMap(({ abs, rel, mtimeMs }) => {
    const isTs = rel.endsWith('.ts') && !rel.endsWith('.d.ts');
    if (!isTs && !rel.endsWith('.json')) return [];
    const outRel = isTs ? `${rel.slice(0, -3)}.js` : rel;
    const [kind, outPath] = [isTs ? ('ts' as const) : ('json' as const), join(distDir, outRel)];
    return [{ kind, srcRel: rel, outRel, srcPath: abs, outPath, srcMtimeMs: mtimeMs }];
  });
}

function checkPkg(root: string, pkg: string): { pkg: string; reason: 'missing' | 'stale'; detail: string } | null {
  const pkgDir = join(root, 'packages', pkg);
  const distFiles = walkDistFiles(join(pkgDir, 'dist'));
  if (!distFiles.length) return { pkg, reason: 'missing', detail: 'dist' };
  const pj = join(pkgDir, 'package.json');
  const exp = existsSync(pj) ? (JSON.parse(readFileSync(pj, 'utf8')) as { exports?: unknown }).exports : undefined;
  const miss = distTargets(exp).find((t) => !existsSync(join(pkgDir, t)));
  if (miss) return { pkg, reason: 'missing', detail: miss };
  const inputs = collectPackageInputs(pkgDir);
  const map = new Map(distFiles.map((f) => [f.rel, f]));
  for (const i of inputs) {
    const out = map.get(i.outRel);
    if (!out) return { pkg, reason: 'missing', detail: `dist/${i.outRel}` };
    if (i.srcMtimeMs > out.mtimeMs + 50) return { pkg, reason: 'stale', detail: `src/${i.srcRel}` };
  }
  const expected = new Set(inputs.map((i) => i.outRel));
  const orphan = distFiles.find((f) => /\.(?:js|json)$/.test(f.rel) && !expected.has(f.rel));
  return orphan ? { pkg, reason: 'stale', detail: `dist/${orphan.rel}` } : null;
}

export const findStaleDistPackages = (root: string, packages: readonly string[]) =>
  packages.map((p) => checkPkg(root, p)).filter((x): x is NonNullable<typeof x> => x !== null);
