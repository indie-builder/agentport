import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const BACKEND_DIST_PACKAGES = [
  'shared',
  'contract',
  'core',
  'db',
  'sandbox',
  'sdk',
  'cli',
  'worker',
  'api',
] as const;
export const EMIT_MANIFEST_REL = '.emit-manifest.json';

export type EmitManifestEntry = { srcHash: string; outHash: string };
export type EmitManifest = Record<string, EmitManifestEntry>;
export type PackageDistInput = { kind: 'ts' | 'json' } & Record<'srcRel' | 'outRel' | 'srcPath' | 'outPath', string>;

export const hashBytes = (bytes: Uint8Array | ArrayBuffer | string) => Bun.hash(bytes).toString(16);

export function readEmitManifest(distDir: string): EmitManifest | null {
  const manifestPath = join(distDir, EMIT_MANIFEST_REL);
  if (!existsSync(manifestPath)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const out: EmitManifest = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (
        v &&
        typeof v === 'object' &&
        !Array.isArray(v) &&
        'srcHash' in v &&
        'outHash' in v &&
        typeof v.srcHash === 'string' &&
        typeof v.outHash === 'string'
      ) {
        out[k] = { srcHash: v.srcHash, outHash: v.outHash };
      } else return null;
    }
    return out;
  } catch {
    return null;
  }
}

function distTargets(v: unknown): string[] {
  if (typeof v === 'string') return /^(?:\.\/)?dist\//.test(v) && !v.includes('*') ? [v] : [];
  if (Array.isArray(v)) return v.flatMap(distTargets);
  return v && typeof v === 'object' ? Object.values(v).flatMap(distTargets) : [];
}

export function walkDistFiles(dir: string) {
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return [];
  return [...new Bun.Glob('**/*').scanSync({ cwd: dir, onlyFiles: true, dot: true })].map((p) => {
    const [rel, abs] = [p.replaceAll('\\', '/'), join(dir, p)];
    const { size } = statSync(abs);
    return { abs, rel, size };
  });
}

export function collectPackageInputs(pkgDir: string): PackageDistInput[] {
  const distDir = join(pkgDir, 'dist');
  return walkDistFiles(join(pkgDir, 'src')).flatMap(({ abs, rel }) => {
    const isTs = rel.endsWith('.ts') && !rel.endsWith('.d.ts');
    if (!isTs && !rel.endsWith('.json')) return [];
    const outRel = isTs ? `${rel.slice(0, -3)}.js` : rel;
    const [kind, outPath] = [isTs ? ('ts' as const) : ('json' as const), join(distDir, outRel)];
    return [{ kind, srcRel: rel, outRel, srcPath: abs, outPath }];
  });
}

function checkPkg(root: string, pkg: string): { pkg: string; reason: 'missing' | 'stale'; detail: string } | null {
  const pkgDir = join(root, 'packages', pkg);
  const distDir = join(pkgDir, 'dist');
  const distFiles = walkDistFiles(distDir);
  if (!distFiles.length) return { pkg, reason: 'missing', detail: 'dist' };
  const pj = join(pkgDir, 'package.json');
  const exp = existsSync(pj) ? (JSON.parse(readFileSync(pj, 'utf8')) as { exports?: unknown }).exports : undefined;
  const miss = distTargets(exp).find((t) => !existsSync(join(pkgDir, t)));
  if (miss) return { pkg, reason: 'missing', detail: miss };
  const inputs = collectPackageInputs(pkgDir);
  const map = new Map(distFiles.map((f) => [f.rel, f]));
  const manifest = inputs.some((i) => i.kind === 'ts') ? readEmitManifest(distDir) : null;
  for (const i of inputs) {
    if (!map.has(i.outRel)) return { pkg, reason: 'missing', detail: `dist/${i.outRel}` };
    const [curSrcHash, curOutHash] = [hashBytes(readFileSync(i.srcPath)), hashBytes(readFileSync(i.outPath))];
    if (i.kind === 'json') {
      if (curSrcHash !== curOutHash) return { pkg, reason: 'stale', detail: `src/${i.srcRel}` };
      continue;
    }
    if (!manifest) return { pkg, reason: 'stale', detail: `dist/${EMIT_MANIFEST_REL}` };
    const entry = manifest[i.outRel];
    if (!entry || entry.srcHash !== curSrcHash || entry.outHash !== curOutHash) {
      return { pkg, reason: 'stale', detail: `src/${i.srcRel}` };
    }
  }
  const expected = new Set(inputs.map((i) => i.outRel));
  const orphan = distFiles.find(
    (f) => f.rel !== EMIT_MANIFEST_REL && /\.(?:js|json)$/.test(f.rel) && !expected.has(f.rel),
  );
  return orphan ? { pkg, reason: 'stale', detail: `dist/${orphan.rel}` } : null;
}

export const findStaleDistPackages = (root: string, packages: readonly string[]) =>
  packages.map((p) => checkPkg(root, p)).filter((x): x is NonNullable<typeof x> => x !== null);
