import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

import { BACKEND_DIST_PACKAGES, findStaleDistPackages } from './check-dist-fresh.js';
import {
  BACKEND_PACKAGES,
  BACKEND_TEST_ENTRIES,
  DIST_TOOLING_FILES,
  isTypeAwareInput,
  type PlannedStage,
  SANDBOX_TRIGGERS,
  type StageName,
} from './ci-planner.js';
import { resolveEnvFile } from './test-env.js';
import { findLocalTlaJar } from './verify-formal.js';

const CACHE_VERSION = 2;
const CACHE_SUBDIR = join('.cache', 'ci', `v${CACHE_VERSION}`);
const MTIME_RACE_MS = 1500;

type FileHashEntry = { size: number; mtimeMs: number; ctimeMs: number; sha256: string };
export type PreparedStageCache = { stage: StageName; hash: string; slot: string };
export type CiCache = {
  checkStage: (
    planned: PlannedStage,
    readEnabled: boolean,
  ) => Promise<{ hit: true; seconds: number } | { hit: false; prepared: PreparedStageCache | null }>;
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
  'emit:dist',
  'typecheck:backend',
  'typecheck:web',
  'typecheck:scripts',
  'typecheck:e2e',
  'typecheck:tests',
  'formal',
  'openui:check',
  'build:web',
  'test',
]);
const MANIFEST_STAGES = new Set<StageName>(['lint:contract', 'lint:deadcode', 'lint:docs']);
const BACKEND_SET = new Set<string>(BACKEND_PACKAGES);
const DIST_PKG_SET = new Set<string>(BACKEND_DIST_PACKAGES);
const WEB_DEP_SET = new Set(['shared', 'contract', 'core']);
const TEST_PKG_SET = new Set(['core', 'sandbox', 'api', 'worker']);
const BACKEND_TEST_RE = /^packages\/(?:shared|contract|core|db|sandbox|worker|api)\/test\//;
const OPENUI_TEST_EXTRA = new Set([
  'packages/core/test/workspace-and-security.test.ts',
  'bunfig.toml',
  ...BACKEND_TEST_ENTRIES,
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
    isTypeAwareInput(f) ||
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
  formal: (f) => f === 'scripts/verify-formal.ts' || f === 'scripts/test-env.ts' || f.startsWith('formal/'),
  'openui:check': (f, p) =>
    [
      'scripts/check-openui.mjs',
      'scripts/check-dist-fresh.ts',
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
  'emit:dist': (f) => isRootCfg(f) || DIST_TOOLING_FILES.has(f) || isPkgCode(f, DIST_PKG_SET),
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
  test: (f) =>
    isRootCfg(f) ||
    f === 'bunfig.toml' ||
    f === 'tsconfig.json' ||
    f === 'Dockerfile' ||
    SANDBOX_TRIGGERS.has(f) ||
    BACKEND_TEST_ENTRIES.has(f) ||
    isPkgCode(f, BACKEND_SET) ||
    BACKEND_TEST_RE.test(f) ||
    /^tests\/.*\.(?:test|spec)\.[cm]?[jt]sx?$/.test(f) ||
    f.startsWith('packages/db/migrations/') ||
    f.startsWith('tests/support/'),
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

const stageSlot = (planned: PlannedStage): string => {
  const base = planned.stage.replace(/[^a-zA-Z0-9_-]/g, '_');
  if (planned.stage !== 'test') return base;
  const subsetArgs = planned.args.filter((a, i) => !(i === 0 && a === 'run') && !(i === 1 && a === 'test:sharded'));
  if (!subsetArgs.length) return base;
  const digest = new Bun.CryptoHasher('sha256').update(subsetArgs.join('\0')).digest('hex').slice(0, 12);
  return `${base}.${digest}`;
};

const stageFile = (dir: string, slot: string) => join(dir, 'stages', `${slot}.json`);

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

function hashDistPackages(root: string, packages: readonly string[]) {
  const entries: { path: string; size: number }[] = [];
  for (const pkg of packages) {
    const pe = collectDirSizes(join(root, 'packages', pkg, 'dist'));
    if (!pe.length) return null;
    for (const e of pe) entries.push({ path: `${pkg}/${e.path}`, size: e.size });
  }
  return hashSizes(entries.sort((a, b) => cmp(a.path, b.path)));
}

const emitDistFingerprint = (root: string) =>
  findStaleDistPackages(root, BACKEND_DIST_PACKAGES).length ? null : hashDistPackages(root, BACKEND_DIST_PACKAGES);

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
  let cachedManifestHash: string | undefined;
  const getRepoManifestHash = () => {
    if (cachedManifestHash === undefined) {
      const mh = new Bun.CryptoHasher('sha256');
      for (const f of existingFiles) mh.update(`${f}\0`);
      cachedManifestHash = mh.digest('hex');
    }
    return cachedManifestHash;
  };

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
    if (MANIFEST_STAGES.has(planned.stage)) h.update(`manifest:${getRepoManifestHash()}\0`);
    if (planned.stage === 'formal') {
      const jar = findLocalTlaJar(root);
      const s = jar ? statSync(jar, { throwIfNoEntry: false }) : null;
      const jst = s ? `${s.size}:${s.mtimeMs}` : 'missing';
      h.update(
        `java:${process.env.JAVA ?? ''}\0java_home:${process.env.JAVA_HOME ?? ''}\0which:${Bun.which('java') ?? ''}\0jar:${jst}\0`,
      );
    }
    if (planned.stage === 'test') {
      const envPath = resolveEnvFile(root);
      const envStat = envPath ? statSync(envPath, { throwIfNoEntry: false }) : null;
      const envMeta = envPath && envStat?.isFile() ? `${envPath}:${envStat.size}:${envStat.mtimeMs}` : 'missing';
      h.update(
        `shards:${process.env.CI_TEST_SHARDS ?? ''}\0expected:${process.env.CI_TEST_EXPECTED ?? ''}\0pool:${process.env.DB_POOL_MAX ?? ''}\0db:${process.env.DATABASE_URL ?? ''}\0redis:${process.env.REDIS_URL ?? ''}\0skipDist:${process.env.AGENTPORT_SKIP_DIST_CHECK ?? ''}\0env:${envMeta}\0`,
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
      const slot = stageSlot(planned);
      const prepared: PreparedStageCache = { stage: planned.stage, hash, slot };
      if (!readEnabled) return { hit: false, prepared };

      const rec = await readJsonSafe(stageFile(cacheDir, slot));
      const valid = isObj(rec) && rec.version === CACHE_VERSION && rec.stage === planned.stage;
      const storedOut = valid && typeof rec.outputDigest === 'string' ? rec.outputDigest : null;
      if (!valid || rec.hash !== hash) return { hit: false, prepared };

      if (planned.stage === 'build:web') {
        if (!storedOut || (await webDistFingerprint(root)) !== storedOut) return { hit: false, prepared };
      } else if (planned.stage === 'emit:dist') {
        if (!storedOut || emitDistFingerprint(root) !== storedOut) return { hit: false, prepared };
      }
      return { hit: true, seconds: (performance.now() - t0) / 1000 };
    },
    async recordPass(prepared) {
      if (!prepared) return;
      const rec: { version: number; stage: StageName; hash: string; outputDigest?: string } = {
        version: CACHE_VERSION,
        stage: prepared.stage,
        hash: prepared.hash,
      };
      if (prepared.stage === 'build:web') {
        const fp = await webDistFingerprint(root);
        if (!fp) return;
        rec.outputDigest = fp;
      } else if (prepared.stage === 'emit:dist') {
        const fp = emitDistFingerprint(root);
        if (!fp) return;
        rec.outputDigest = fp;
      }
      await writeJsonAtomic(stageFile(cacheDir, prepared.slot), rec);
    },
    async flush() {
      if (!indexDirty) return;
      await writeJsonAtomic(indexPath, { version: CACHE_VERSION, files: persisted });
      indexDirty = false;
    },
  };
}
