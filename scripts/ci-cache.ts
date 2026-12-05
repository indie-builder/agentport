import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

import { findStaleDistPackages } from './check-dist-fresh.js';
import { BACKEND_PACKAGES, type PlannedStage, type StageName } from './ci-planner.js';

const CACHE_VERSION = 1;
const CACHE_SUBDIR = join('.cache', 'ci', `v${CACHE_VERSION}`);
const MTIME_RACE_MS = 1500;

type FileHashEntry = { size: number; mtimeMs: number; ctimeMs: number; sha256: string };
export type PreparedStageCache = { stage: StageName; hash: string };
export type CiCache = {
  checkStage: (
    planned: PlannedStage,
    readEnabled: boolean,
  ) => Promise<
    { hit: true; seconds: number } | { hit: false; prepared: PreparedStageCache | null; backendDistMismatch?: boolean }
  >;
  recordPass: (prepared: PreparedStageCache | null) => Promise<void>;
  flush: () => Promise<void>;
};

const CACHEABLE = new Set<StageName>([
  'lint:fmt',
  'lint:oxlint',
  'lint:focus',
  'lint:design',
  'lint:contract',
  'lint:db',
  'lint:deadcode',
  'lint:ratchet',
  'lint:lines',
  'lint:docs',
  'typecheck:backend',
  'typecheck:web',
  'typecheck:scripts',
  'typecheck:e2e',
  'typecheck:tests',
  'formal',
  'openui:check',
  'build:web',
]);
const MANIFEST_STAGES = new Set<StageName>(['lint:contract', 'lint:deadcode', 'lint:docs']);
const BACKEND_SET = new Set<string>(BACKEND_PACKAGES);
const WEB_DEP_SET = new Set(['shared', 'contract', 'core']);
const TEST_PKG_SET = new Set(['core', 'sandbox', 'api', 'worker']);
const TC_DIST_DEPS: Partial<Record<StageName, readonly string[]>> = {
  'typecheck:web': ['shared', 'contract', 'core'],
  'typecheck:scripts': ['shared', 'core', 'db'],
  'typecheck:e2e': ['shared', 'core'],
  'typecheck:tests': ['shared', 'contract', 'core', 'db'],
};
const OPENUI_TEST_EXTRA = new Set([
  'packages/core/test/workspace-and-security.test.ts',
  'scripts/test-backend.ts',
  'scripts/test-backend-sharded.ts',
  'scripts/check-dist-fresh.ts',
  'scripts/test-env.ts',
  'packages/worker/test/global-setup.ts',
  'packages/worker/test/setup-env.ts',
  'packages/worker/test/isolated-db.ts',
  'bunfig.toml',
]);

export const isCacheableStage = (s: StageName): boolean => CACHEABLE.has(s);
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const hasSeg = (p: string, s: string) =>
  p === s || p.startsWith(`${s}/`) || p.includes(`/${s}/`) || p.endsWith(`/${s}`);
const endsAny = (p: string, sfx: readonly string[]) => sfx.some((s) => p.endsWith(s));
const isFile = (p: string) => existsSync(p) && statSync(p).isFile();
const TS_JSON_RE = /\.(?:[cm]?[jt]sx?|json)$/;
const isRootCfg = (f: string) => f === 'tsconfig.base.json' || f === 'package.json' || f === 'bun.lock';

const isPkgCode = (f: string, allowed?: ReadonlySet<string>) => {
  const m = /^packages\/([^/]+)\/(.+)$/.exec(f);
  if (!m?.[1] || !m[2] || (allowed && !allowed.has(m[1]))) return false;
  return m[2] === 'package.json' || m[2] === 'tsconfig.json' || (m[2].startsWith('src/') && TS_JSON_RE.test(m[2]));
};
const isPkgTest = (f: string, allowed?: ReadonlySet<string>) => {
  const m = /^packages\/([^/]+)\/test\/(.+)$/.exec(f);
  return Boolean(m?.[1] && (!allowed || allowed.has(m[1])) && TS_JSON_RE.test(f));
};

export function findInvalidBackendDistPackages(root: string): string[] {
  const invalid = new Set(findStaleDistPackages(root, BACKEND_PACKAGES).map((i) => i.pkg));
  for (const pkg of ['api', 'worker']) {
    if (!isFile(join(root, 'packages', pkg, 'dist', 'index.js'))) invalid.add(pkg);
  }
  return [...invalid];
}

const isGenExcluded = (f: string) =>
  f.startsWith('packages/core/src/generated/') ||
  f.startsWith('scripts/baselines/') ||
  f === 'packages/web/src/routeTree.gen.ts' ||
  f === 'packages/web/src/lib/cn-tables.ts';

const STAGE_PREDICATES: Partial<Record<StageName, (file: string, planned: PlannedStage) => boolean>> = {
  'lint:fmt': (f) =>
    ['bunfig.toml', 'package.json', 'bun.lock', '.gitignore'].includes(f) ||
    (!hasSeg(f, '.agents') &&
      !hasSeg(f, '.claude') &&
      !hasSeg(f, 'dist') &&
      !f.startsWith('packages/db/migrations/') &&
      !f.endsWith('routeTree.gen.ts') &&
      !f.endsWith('cn-tables.ts') &&
      !f.startsWith('docs/') &&
      !f.startsWith('scripts/baselines/') &&
      !f.startsWith('packages/core/src/generated/') &&
      /\.(?:[cm]?[jt]sx?|jsonc?)$/.test(f)),
  'lint:oxlint': (f) =>
    ['.oxlintrc.json', 'package.json', 'bun.lock', '.gitignore'].includes(f) ||
    (!hasSeg(f, '.agents') &&
      !hasSeg(f, '.claude') &&
      !hasSeg(f, 'dist') &&
      !f.startsWith('packages/db/migrations/') &&
      !f.endsWith('routeTree.gen.ts') &&
      !f.endsWith('cn-tables.ts') &&
      !f.startsWith('packages/core/src/generated/') &&
      /\.(?:[cm]?[jt]sx?)$/.test(f)),
  'lint:focus': (f) =>
    f === 'scripts/check-focus-contract.mjs' || (f.startsWith('packages/web/src/') && f.endsWith('.tsx')),
  'lint:design': (f) =>
    [
      'packages/web/.oxlintrc.json',
      'packages/web/package.json',
      'packages/web/components.json',
      'packages/web/tsconfig.json',
      'bun.lock',
    ].includes(f) ||
    (f.startsWith('packages/web/src/') && /\.(?:tsx?|css)$/.test(f)),
  'lint:contract': (f) =>
    f === 'scripts/check-project-contract.mjs' ||
    f.startsWith('scripts/contract/') ||
    f === 'Dockerfile' ||
    f === 'docker-compose.yml' ||
    f === 'package.json' ||
    /^packages\/[^/]+\/package\.json$/.test(f) ||
    /^packages\/[^/]+\/src\/.*\.(?:tsx?|css)$/.test(f),
  'lint:db': (f) =>
    [
      'scripts/check-db-migrations.ts',
      'packages/db/src/schema.ts',
      'packages/db/drizzle.config.ts',
      'packages/db/package.json',
      'packages/shared/package.json',
      'packages/core/package.json',
      'bun.lock',
    ].includes(f) ||
    f.startsWith('packages/db/src/schema/') ||
    f.startsWith('packages/db/migrations/') ||
    f.startsWith('packages/shared/src/'),
  'lint:deadcode': (f) =>
    ['knip.json', 'package.json', 'bun.lock', 'packages/web/vite.config.ts'].includes(f) ||
    /^packages\/[^/]+\/(?:package|tsconfig)\.json$/.test(f) ||
    /^tsconfig(?:\.[^/]+)?\.json$/.test(f) ||
    /^e2e(?:\.[^/]+)?\.config\.ts$/.test(f) ||
    /^packages\/[^/]+\/(?:src|test)\//.test(f) ||
    f.startsWith('packages/db/scripts/') ||
    f.startsWith('scripts/') ||
    f.startsWith('tests/'),
  'lint:ratchet': (f) =>
    f === 'scripts/check-ratchets.mjs' ||
    f === 'scripts/baselines/suppressions.json' ||
    (!f.startsWith('packages/db/migrations/') && !isGenExcluded(f) && endsAny(f, ['.ts', '.tsx', '.js', '.mjs'])),
  'lint:lines': (f) =>
    f === 'scripts/check-file-lines.mjs' ||
    f === 'scripts/baselines/file-lines.json' ||
    (!f.startsWith('packages/db/migrations/meta/') &&
      !isGenExcluded(f) &&
      endsAny(f, ['.ts', '.tsx', '.js', '.mjs', '.json'])),
  'lint:docs': (f) => f === 'scripts/check-docs.mjs' || f.toLowerCase().endsWith('.md'),
  formal: (f) => f === 'scripts/verify-formal.ts' || f.startsWith('formal/'),
  'openui:check': (f, p) =>
    [
      'scripts/check-openui.mjs',
      'packages/web/tsconfig.json',
      'packages/web/package.json',
      'packages/core/package.json',
      'packages/shared/package.json',
      'package.json',
      'bun.lock',
    ].includes(f) ||
    f.startsWith('packages/web/src/openui/') ||
    f.startsWith('packages/web/src/components/') ||
    f.startsWith('packages/web/src/lib/') ||
    f.startsWith('packages/core/src/generated/') ||
    f.startsWith('packages/core/src/openui') ||
    f.startsWith('packages/shared/src/') ||
    (!p.args.includes('--no-tests') && (f.startsWith('packages/core/src/') || OPENUI_TEST_EXTRA.has(f))),
  'build:web': (f) =>
    (f.startsWith('packages/web/') && !f.startsWith('packages/web/dist/') && !f.endsWith('.tsbuildinfo')) ||
    isPkgCode(f, WEB_DEP_SET) ||
    f === 'package.json' ||
    f === 'bun.lock',
  'typecheck:backend': (f) => isRootCfg(f) || f === 'tsconfig.json' || isPkgCode(f, BACKEND_SET),
  'typecheck:web': (f) =>
    isRootCfg(f) ||
    ['packages/web/tsconfig.json', 'packages/web/package.json', 'packages/web/vite.config.ts'].includes(f) ||
    f.startsWith('packages/web/src/') ||
    isPkgCode(f, WEB_DEP_SET),
  'typecheck:scripts': (f) =>
    isRootCfg(f) ||
    f === 'tsconfig.scripts.json' ||
    (f.startsWith('scripts/') && TS_JSON_RE.test(f)) ||
    isPkgCode(f) ||
    isPkgTest(f) ||
    (f.startsWith('tests/') && TS_JSON_RE.test(f)),
  'typecheck:e2e': (f) =>
    isRootCfg(f) ||
    f === 'tsconfig.e2e.json' ||
    (f.startsWith('tests/') && TS_JSON_RE.test(f)) ||
    /^e2e(?:\.[^/]+)?\.config\.ts$/.test(f) ||
    isPkgCode(f),
  'typecheck:tests': (f) => isRootCfg(f) || f === 'tsconfig.tests.json' || isPkgTest(f, TEST_PKG_SET) || isPkgCode(f),
};

let seq = 0;
async function writeJsonAtomic(filePath: string, data: unknown) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${++seq}`;
  try {
    await Bun.write(tmp, JSON.stringify(data));
    renameSync(tmp, filePath);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

async function readJsonSafe(p: string) {
  if (!existsSync(p)) return null;
  try {
    return await Bun.file(p).json();
  } catch {
    return null;
  }
}

const stageFile = (dir: string, stage: StageName) =>
  join(dir, 'stages', `${stage.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`);

function collectDirSizes(dir: string) {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
  const entries: { path: string; size: number }[] = [];
  for (const stack = [dir]; stack.length > 0;) {
    const cur = stack.pop();
    if (!cur) continue;
    for (const d of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, d.name);
      if (d.isDirectory()) stack.push(full);
      else if (d.isFile())
        entries.push({
          path: relative(dir, full).replaceAll('\\', '/'),
          size: statSync(full).size,
        });
    }
  }
  return entries.sort((a, b) => cmp(a.path, b.path));
}

function hashSizes(entries: readonly { path: string; size: number }[], prefix?: ArrayBuffer) {
  const h = new Bun.CryptoHasher('sha256');
  if (prefix) h.update(prefix);
  for (const e of entries) h.update(`\0${e.path}:${e.size}`);
  return h.digest('hex');
}

async function webDistFingerprint(root: string) {
  const dir = join(root, 'packages', 'web', 'dist');
  const idx = join(dir, 'index.html');
  return isFile(idx) ? hashSizes(collectDirSizes(dir), await Bun.file(idx).arrayBuffer()) : null;
}

function hashBackendDist(root: string) {
  const entries: { path: string; size: number }[] = [];
  for (const pkg of BACKEND_PACKAGES) {
    const pe = collectDirSizes(join(root, 'packages', pkg, 'dist'));
    if (!pe.length) return null;
    for (const e of pe) entries.push({ path: `${pkg}/${e.path}`, size: e.size });
  }
  return hashSizes(entries.sort((a, b) => cmp(a.path, b.path)));
}

const backendDistFingerprint = (root: string) =>
  findInvalidBackendDistPackages(root).length ? null : hashBackendDist(root);

export async function createCiCache(root: string): Promise<CiCache> {
  const cacheDir = join(root, CACHE_SUBDIR);
  const indexPath = join(cacheDir, 'file-hashes.json');
  const nowMs = Date.now();

  const lsProc = Bun.spawn(['git', 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: root,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [lsCode, lsOut, lsErr, rawIndex] = await Promise.all([
    lsProc.exited,
    new Response(lsProc.stdout).text(),
    new Response(lsProc.stderr).text(),
    readJsonSafe(indexPath),
  ]);
  if (lsCode !== 0) throw new Error(lsErr.trim() || `git ls-files exited ${lsCode}`);

  const statsByPath = new Map<string, { size: number; mtimeMs: number; ctimeMs: number }>();
  const existingFiles: string[] = [];
  for (const rel of [
    ...new Set(
      lsOut
        .split('\0')
        .filter(Boolean)
        .map((p) => p.replaceAll('\\', '/')),
    ),
  ].sort(cmp)) {
    const abs = join(root, rel);
    if (!existsSync(abs)) continue;
    const st = statSync(abs);
    if (!st.isFile()) continue;
    statsByPath.set(rel, { size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs });
    existingFiles.push(rel);
  }
  const mh = new Bun.CryptoHasher('sha256');
  for (const f of existingFiles) mh.update(`${f}\0`);
  const repoManifestHash = mh.digest('hex');

  const persisted: Record<string, FileHashEntry> = {};
  let indexDirty = false;
  if (isObj(rawIndex) && rawIndex.version === CACHE_VERSION && isObj(rawIndex.files)) {
    for (const [k, v] of Object.entries(rawIndex.files)) {
      if (
        statsByPath.has(k) &&
        isObj(v) &&
        typeof v.size === 'number' &&
        typeof v.mtimeMs === 'number' &&
        typeof v.ctimeMs === 'number' &&
        typeof v.sha256 === 'string'
      ) {
        persisted[k] = v as FileHashEntry;
      } else indexDirty = true;
    }
  } else if (rawIndex !== null) indexDirty = true;

  const inFlight = new Map<string, Promise<string>>();
  const getDigest = (rel: string): Promise<string> => {
    const cur = inFlight.get(rel);
    if (cur) return cur;
    const p = (async () => {
      const st = statsByPath.get(rel);
      if (!st) return 'missing';
      const racy = st.mtimeMs >= nowMs - MTIME_RACE_MS;
      const c = persisted[rel];
      if (!racy && c && c.size === st.size && c.mtimeMs === st.mtimeMs && c.ctimeMs === st.ctimeMs) return c.sha256;
      const sha256 = new Bun.CryptoHasher('sha256').update(await Bun.file(join(root, rel)).arrayBuffer()).digest('hex');
      if (racy) {
        if (Object.hasOwn(persisted, rel)) {
          delete persisted[rel];
          indexDirty = true;
        }
      } else {
        persisted[rel] = { ...st, sha256 };
        indexDirty = true;
      }
      return sha256;
    })();
    inFlight.set(rel, p);
    return p;
  };

  async function computeStageHash(planned: PlannedStage) {
    const pred = STAGE_PREDICATES[planned.stage];
    if (!pred) return null;
    const selected = existingFiles.filter((f) => pred(f, planned));
    const digests = await Promise.all(selected.map(getDigest));
    const h = new Bun.CryptoHasher('sha256');
    h.update(`v${CACHE_VERSION}\0${planned.stage}\0${Bun.version}\0${planned.args.join('\0')}\0`);
    if (MANIFEST_STAGES.has(planned.stage)) h.update(`manifest:${repoManifestHash}\0`);
    if (planned.stage === 'formal') {
      const jar = join(root, '.cache', 'tla2tools-1.7.4.jar');
      const jst = existsSync(jar)
        ? (() => {
            const s = statSync(jar);
            return `${s.size}:${s.mtimeMs}`;
          })()
        : 'missing';
      h.update(
        `java:${process.env.JAVA ?? ''}\0java_home:${process.env.JAVA_HOME ?? ''}\0which:${Bun.which('java') ?? ''}\0jar:${jst}\0`,
      );
    }
    for (let i = 0; i < selected.length; i += 1) h.update(`${selected[i]}\0${digests[i]}\0`);
    return h.digest('hex');
  }

  return {
    async checkStage(planned, readEnabled) {
      if (!CACHEABLE.has(planned.stage)) return { hit: false, prepared: null };
      const t0 = performance.now();
      const hash = await computeStageHash(planned);
      if (!hash) return { hit: false, prepared: null };
      const prepared: PreparedStageCache = { stage: planned.stage, hash };
      const isBeTc = planned.stage === 'typecheck:backend';
      if (!readEnabled && !isBeTc) return { hit: false, prepared };

      const rec = await readJsonSafe(stageFile(cacheDir, planned.stage));
      const valid = isObj(rec) && rec.version === CACHE_VERSION && rec.stage === planned.stage;
      const storedOut = valid && typeof rec.outputDigest === 'string' ? rec.outputDigest : null;
      const beMismatch = () => storedOut === null || hashBackendDist(root) !== storedOut;

      if (!readEnabled)
        return beMismatch() ? { hit: false, prepared, backendDistMismatch: true } : { hit: false, prepared };
      if (!valid || rec.hash !== hash)
        return isBeTc && beMismatch() ? { hit: false, prepared, backendDistMismatch: true } : { hit: false, prepared };

      if (planned.stage === 'build:web') {
        if ((await webDistFingerprint(root)) !== storedOut) return { hit: false, prepared };
      } else if (isBeTc) {
        if (backendDistFingerprint(root) !== storedOut) return { hit: false, prepared, backendDistMismatch: true };
      } else {
        const deps = TC_DIST_DEPS[planned.stage];
        if (deps && findStaleDistPackages(root, deps).length > 0) return { hit: false, prepared };
      }
      return { hit: true, seconds: (performance.now() - t0) / 1000 };
    },
    async recordPass(prepared) {
      if (!prepared) return;
      const rec: { version: number; stage: StageName; hash: string; outputDigest?: string } = {
        version: CACHE_VERSION,
        ...prepared,
      };
      if (prepared.stage === 'build:web') {
        const fp = await webDistFingerprint(root);
        if (!fp) return;
        rec.outputDigest = fp;
      } else if (prepared.stage === 'typecheck:backend') {
        const fp = backendDistFingerprint(root);
        if (!fp) return;
        rec.outputDigest = fp;
      }
      await writeJsonAtomic(stageFile(cacheDir, prepared.stage), rec);
    },
    async flush() {
      if (!indexDirty) return;
      await writeJsonAtomic(indexPath, { version: CACHE_VERSION, files: persisted });
      indexDirty = false;
    },
  };
}
