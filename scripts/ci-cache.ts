import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { findStaleDistPackages } from './check-dist-fresh.js';
import type { PlannedStage, StageName } from './ci-planner.js';

const CACHE_VERSION = 1;
const CACHE_SUBDIR = join('.cache', 'ci', `v${CACHE_VERSION}`);
const MTIME_RACE_WINDOW_MS = 1500;

type FileHashEntry = {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  sha256: string;
};

type FileHashIndex = {
  version: number;
  files: Record<string, FileHashEntry>;
};

type StageCacheRecord = {
  version: number;
  stage: StageName;
  hash: string;
  outputDigest?: string;
};

export type PreparedStageCache = {
  stage: StageName;
  hash: string;
};

export type CiCache = {
  checkStage: (
    planned: PlannedStage,
    readEnabled: boolean,
  ) => Promise<
    | { hit: true; seconds: number }
    | { hit: false; prepared: PreparedStageCache | null; backendDistMismatch?: boolean }
  >;
  recordPass: (prepared: PreparedStageCache | null) => Promise<void>;
  flush: () => Promise<void>;
};

const CACHEABLE_STAGES = new Set<StageName>([
  'lint:biome',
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

export const BACKEND_ALL_PACKAGES = [
  'shared',
  'contract',
  'core',
  'db',
  'sandbox',
  'worker',
  'api',
] as const;

const BACKEND_PACKAGE_SET = new Set<string>(BACKEND_ALL_PACKAGES);
const WEB_DEP_PACKAGE_SET = new Set<string>(['shared', 'contract', 'core']);
const TEST_CHECKED_PACKAGE_SET = new Set<string>(['core', 'sandbox', 'api', 'worker']);

const TYPECHECK_DIST_DEPS: Partial<Record<StageName, readonly string[]>> = {
  'typecheck:web': ['shared', 'contract', 'core'],
  'typecheck:scripts': ['shared', 'core', 'db'],
  'typecheck:e2e': ['shared', 'core'],
  'typecheck:tests': ['shared', 'contract', 'core', 'db'],
};

export const isCacheableStage = (stage: StageName): boolean => CACHEABLE_STAGES.has(stage);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isValidHashEntry = (value: unknown): value is FileHashEntry =>
  isPlainObject(value) &&
  typeof value.size === 'number' &&
  typeof value.mtimeMs === 'number' &&
  typeof value.ctimeMs === 'number' &&
  typeof value.sha256 === 'string';

const compareByteOrder = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const hasSegment = (relPath: string, segment: string): boolean =>
  relPath === segment ||
  relPath.startsWith(`${segment}/`) ||
  relPath.includes(`/${segment}/`) ||
  relPath.endsWith(`/${segment}`);

const endsWithAny = (relPath: string, suffixes: readonly string[]): boolean =>
  suffixes.some((suffix) => relPath.endsWith(suffix));

const isPackageSrcAsset = (relPath: string): boolean =>
  /^packages\/[^/]+\/src\/.*\.(?:tsx?|css)$/.test(relPath);

const isPackageManifest = (relPath: string): boolean =>
  /^packages\/[^/]+\/package\.json$/.test(relPath);

const TS_CONFIG_INPUT_RE = /\.(?:[cm]?[jt]sx?|json)$/;

const isPackageCodeOrManifest = (
  relPath: string,
  allowedPackages?: ReadonlySet<string>,
): boolean => {
  const match = /^packages\/([^/]+)\/(.+)$/.exec(relPath);
  if (!match) return false;
  const pkg = match[1];
  const rest = match[2];
  if (!pkg || !rest) return false;
  if (allowedPackages && !allowedPackages.has(pkg)) return false;
  if (rest === 'package.json' || rest === 'tsconfig.json') return true;
  return rest.startsWith('src/') && TS_CONFIG_INPUT_RE.test(rest);
};

const isPackageTestAsset = (relPath: string, allowedPackages?: ReadonlySet<string>): boolean => {
  const match = /^packages\/([^/]+)\/test\/(.+)$/.exec(relPath);
  if (!match) return false;
  const pkg = match[1];
  if (!pkg) return false;
  if (allowedPackages && !allowedPackages.has(pkg)) return false;
  return TS_CONFIG_INPUT_RE.test(relPath);
};

const isRootBuildConfig = (file: string): boolean =>
  file === 'tsconfig.base.json' || file === 'package.json' || file === 'bun.lock';

const isE2eSourceOrConfig = (file: string): boolean =>
  (file.startsWith('tests/') && TS_CONFIG_INPUT_RE.test(file)) ||
  /^e2e(?:\.[^/]+)?\.config\.ts$/.test(file);

const isExistingFile = (filePath: string): boolean =>
  existsSync(filePath) && statSync(filePath).isFile();

export const findInvalidBackendDistPackages = (root: string): string[] => {
  const invalid = new Set(
    findStaleDistPackages(root, BACKEND_ALL_PACKAGES).map((item) => item.pkg),
  );
  if (!isExistingFile(join(root, 'packages', 'api', 'dist', 'index.js'))) {
    invalid.add('api');
  }
  if (!isExistingFile(join(root, 'packages', 'worker', 'dist', 'index.js'))) {
    invalid.add('worker');
  }
  return [...invalid];
};

const isBiomeInput = (file: string): boolean => {
  if (
    file === 'biome.json' ||
    file === 'package.json' ||
    file === 'bun.lock' ||
    file === '.gitignore'
  ) {
    return true;
  }
  if (
    hasSegment(file, '.agents') ||
    hasSegment(file, '.claude') ||
    hasSegment(file, 'dist') ||
    file.startsWith('migrations/meta/') ||
    file.includes('/migrations/meta/') ||
    file.endsWith('/routeTree.gen.ts') ||
    file === 'routeTree.gen.ts' ||
    file.endsWith('/cn-tables.ts') ||
    file === 'cn-tables.ts' ||
    (file.startsWith('docs/') && file.endsWith('.json')) ||
    file.startsWith('packages/core/src/generated/')
  ) {
    return false;
  }
  return (
    endsWithAny(file, ['.ts', '.tsx', '.json']) ||
    (file.startsWith('scripts/') && file.endsWith('.mjs'))
  );
};

const isRatchetInput = (file: string): boolean => {
  if (file === 'scripts/check-ratchets.mjs' || file === 'scripts/baselines/suppressions.json') {
    return true;
  }
  if (
    file.startsWith('packages/db/migrations/') ||
    file.startsWith('packages/core/src/generated/') ||
    file.startsWith('scripts/baselines/') ||
    file === 'packages/web/src/routeTree.gen.ts' ||
    file === 'packages/web/src/lib/cn-tables.ts'
  ) {
    return false;
  }
  return endsWithAny(file, ['.ts', '.tsx', '.js', '.mjs']);
};

const isLinesInput = (file: string): boolean => {
  if (file === 'scripts/check-file-lines.mjs' || file === 'scripts/baselines/file-lines.json') {
    return true;
  }
  if (
    file.startsWith('packages/db/migrations/meta/') ||
    file.startsWith('packages/core/src/generated/') ||
    file.startsWith('scripts/baselines/') ||
    file === 'packages/web/src/routeTree.gen.ts' ||
    file === 'packages/web/src/lib/cn-tables.ts'
  ) {
    return false;
  }
  return endsWithAny(file, ['.ts', '.tsx', '.js', '.mjs', '.json']);
};

const isDeadcodeInput = (file: string): boolean =>
  file === 'knip.json' ||
  file === 'package.json' ||
  file === 'bun.lock' ||
  isPackageManifest(file) ||
  /^packages\/[^/]+\/tsconfig\.json$/.test(file) ||
  /^tsconfig(?:\.[^/]+)?\.json$/.test(file) ||
  /^e2e(?:\.[^/]+)?\.config\.ts$/.test(file) ||
  file === 'packages/web/vite.config.ts' ||
  /^packages\/[^/]+\/(?:src|test)\//.test(file) ||
  file.startsWith('packages/db/scripts/') ||
  file.startsWith('scripts/') ||
  file.startsWith('tests/') ||
  (file.startsWith('formal/') && file.endsWith('.mjs'));

const isOpenuiBaseInput = (file: string): boolean =>
  file === 'scripts/check-openui.mjs' ||
  file === 'packages/web/tsconfig.json' ||
  file === 'packages/web/package.json' ||
  file === 'packages/core/package.json' ||
  file === 'packages/shared/package.json' ||
  file === 'package.json' ||
  file === 'bun.lock' ||
  file.startsWith('packages/web/src/openui/') ||
  file.startsWith('packages/web/src/components/') ||
  file.startsWith('packages/web/src/lib/') ||
  file.startsWith('packages/core/src/generated/') ||
  file.startsWith('packages/core/src/openui') ||
  file.startsWith('packages/shared/src/');

const OPENUI_TEST_EXTRA_FILES = new Set([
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

const STAGE_PREDICATES: Record<
  StageName,
  ((file: string, planned: PlannedStage) => boolean) | undefined
> = {
  'lint:biome': (file) => isBiomeInput(file),
  'lint:focus': (file) =>
    file === 'scripts/check-focus-contract.mjs' ||
    (file.startsWith('packages/web/src/') && file.endsWith('.tsx')),
  'lint:design': (file) =>
    file === 'packages/web/.oxlintrc.json' ||
    file === 'packages/web/package.json' ||
    file === 'packages/web/components.json' ||
    file === 'packages/web/tsconfig.json' ||
    file === 'bun.lock' ||
    (file.startsWith('packages/web/src/') && /\.(?:tsx?|css)$/.test(file)),
  'lint:contract': (file) =>
    file === 'scripts/check-project-contract.mjs' ||
    file.startsWith('scripts/contract/') ||
    file === 'Dockerfile' ||
    file === 'package.json' ||
    isPackageManifest(file) ||
    isPackageSrcAsset(file),
  'lint:db': (file) =>
    file === 'scripts/check-db-migrations.ts' ||
    file === 'packages/db/src/schema.ts' ||
    file.startsWith('packages/db/src/schema/') ||
    file.startsWith('packages/db/migrations/') ||
    file === 'packages/db/drizzle.config.ts' ||
    file === 'packages/db/package.json' ||
    file.startsWith('packages/shared/src/') ||
    file === 'packages/shared/package.json' ||
    file === 'packages/core/package.json' ||
    file === 'bun.lock',
  'lint:deadcode': (file) => isDeadcodeInput(file),
  'lint:ratchet': (file) => isRatchetInput(file),
  'lint:lines': (file) => isLinesInput(file),
  'lint:docs': (file) => file === 'scripts/check-docs.mjs' || file.toLowerCase().endsWith('.md'),
  formal: (file) => file === 'scripts/verify-formal.ts' || file.startsWith('formal/'),
  'openui:check': (file, planned) =>
    isOpenuiBaseInput(file) ||
    (!planned.args.includes('--no-tests') &&
      (file.startsWith('packages/core/src/') || OPENUI_TEST_EXTRA_FILES.has(file))),
  'build:web': (file) =>
    (file.startsWith('packages/web/') &&
      !file.startsWith('packages/web/dist/') &&
      !file.endsWith('.tsbuildinfo')) ||
    file.startsWith('packages/shared/src/') ||
    file === 'packages/shared/package.json' ||
    file.startsWith('packages/contract/src/') ||
    file === 'packages/contract/package.json' ||
    file.startsWith('packages/core/src/') ||
    file === 'packages/core/package.json' ||
    file === 'package.json' ||
    file === 'bun.lock',
  'typecheck:backend': (file) =>
    isRootBuildConfig(file) ||
    file === 'tsconfig.json' ||
    isPackageCodeOrManifest(file, BACKEND_PACKAGE_SET),
  'typecheck:web': (file) =>
    isRootBuildConfig(file) ||
    file === 'packages/web/tsconfig.json' ||
    file === 'packages/web/package.json' ||
    file === 'packages/web/vite.config.ts' ||
    file.startsWith('packages/web/src/') ||
    isPackageCodeOrManifest(file, WEB_DEP_PACKAGE_SET),
  'typecheck:scripts': (file) =>
    isRootBuildConfig(file) ||
    file === 'tsconfig.scripts.json' ||
    (file.startsWith('scripts/') && TS_CONFIG_INPUT_RE.test(file)) ||
    isPackageCodeOrManifest(file) ||
    isPackageTestAsset(file) ||
    (file.startsWith('tests/') && TS_CONFIG_INPUT_RE.test(file)),
  'typecheck:e2e': (file) =>
    isRootBuildConfig(file) ||
    file === 'tsconfig.e2e.json' ||
    isE2eSourceOrConfig(file) ||
    isPackageCodeOrManifest(file),
  'typecheck:tests': (file) =>
    isRootBuildConfig(file) ||
    file === 'tsconfig.tests.json' ||
    isPackageTestAsset(file, TEST_CHECKED_PACKAGE_SET) ||
    isPackageCodeOrManifest(file),
  test: undefined,
  e2e: undefined,
  'audit:high': undefined,
};

const MANIFEST_DEPENDENT_STAGES = new Set<StageName>([
  'lint:contract',
  'lint:deadcode',
  'lint:docs',
]);

let atomicWriteSeq = 0;

const writeJsonAtomic = async (filePath: string, data: unknown): Promise<void> => {
  mkdirSync(dirname(filePath), { recursive: true });
  atomicWriteSeq += 1;
  const tmpPath = `${filePath}.tmp.${process.pid}.${atomicWriteSeq}`;
  let renamed = false;
  try {
    await Bun.write(tmpPath, JSON.stringify(data));
    renameSync(tmpPath, filePath);
    renamed = true;
  } finally {
    if (!renamed) {
      rmSync(tmpPath, { force: true });
    }
  }
};

const readJsonSafe = async (filePath: string): Promise<unknown> => {
  if (!existsSync(filePath)) return null;
  try {
    return await Bun.file(filePath).json();
  } catch {
    return null;
  }
};

const stageFilePath = (cacheDir: string, stage: StageName): string =>
  join(cacheDir, 'stages', `${stage.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`);

const listRepoFiles = async (root: string): Promise<string[]> => {
  const proc = Bun.spawn(['git', 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: root,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (code !== 0) {
    const detail = stderr.trim();
    throw new Error(detail ? `git ls-files failed: ${detail}` : `git ls-files exited ${code}`);
  }
  const unique = new Set<string>();
  for (const raw of stdout.split('\0')) {
    if (raw.length === 0) continue;
    unique.add(raw.replaceAll('\\', '/'));
  }
  return [...unique].sort(compareByteOrder);
};

const collectDirFileSizes = (dir: string): { rel: string; size: number }[] => {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
  const entries: { rel: string; size: number }[] = [];
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    for (const dirent of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, dirent.name);
      if (dirent.isDirectory()) {
        stack.push(full);
      } else if (dirent.isFile()) {
        entries.push({
          rel: relative(dir, full).replaceAll('\\', '/'),
          size: statSync(full).size,
        });
      }
    }
  }
  return entries.sort((a, b) => compareByteOrder(a.rel, b.rel));
};

const hashSortedFileSizes = (
  entries: readonly { path: string; size: number }[],
  prefixBytes?: ArrayBuffer,
): string => {
  const hasher = new Bun.CryptoHasher('sha256');
  if (prefixBytes) hasher.update(prefixBytes);
  for (const entry of entries) {
    hasher.update('\0');
    hasher.update(entry.path);
    hasher.update(':');
    hasher.update(String(entry.size));
  }
  return hasher.digest('hex');
};

const computeWebDistFingerprint = async (root: string): Promise<string | null> => {
  const distDir = join(root, 'packages', 'web', 'dist');
  const indexHtml = join(distDir, 'index.html');
  if (!isExistingFile(indexHtml)) return null;

  const entries = collectDirFileSizes(distDir).map((entry) => ({
    path: entry.rel,
    size: entry.size,
  }));
  return hashSortedFileSizes(entries, await Bun.file(indexHtml).arrayBuffer());
};

const hashBackendDistFiles = (root: string): string | null => {
  const entries: { path: string; size: number }[] = [];
  for (const pkg of BACKEND_ALL_PACKAGES) {
    const pkgEntries = collectDirFileSizes(join(root, 'packages', pkg, 'dist'));
    if (pkgEntries.length === 0) return null;
    for (const entry of pkgEntries) {
      entries.push({ path: `${pkg}/${entry.rel}`, size: entry.size });
    }
  }
  entries.sort((a, b) => compareByteOrder(a.path, b.path));
  return hashSortedFileSizes(entries);
};

export const computeBackendDistFingerprint = (root: string): string | null => {
  if (findInvalidBackendDistPackages(root).length > 0) return null;
  return hashBackendDistFiles(root);
};

export const createCiCache = async (root: string): Promise<CiCache> => {
  const cacheDir = join(root, CACHE_SUBDIR);
  const indexPath = join(cacheDir, 'file-hashes.json');
  const nowMs = Date.now();

  const [repoPaths, rawIndex] = await Promise.all([listRepoFiles(root), readJsonSafe(indexPath)]);

  const statsByPath = new Map<string, { size: number; mtimeMs: number; ctimeMs: number }>();
  const existingFiles: string[] = [];
  for (const relPath of repoPaths) {
    const absPath = join(root, relPath);
    if (!existsSync(absPath)) continue;
    const st = statSync(absPath);
    if (!st.isFile()) continue;
    statsByPath.set(relPath, { size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs });
    existingFiles.push(relPath);
  }

  const manifestHasher = new Bun.CryptoHasher('sha256');
  for (const relPath of existingFiles) {
    manifestHasher.update(relPath);
    manifestHasher.update('\0');
  }
  const repoManifestHash = manifestHasher.digest('hex');

  const persistedFiles: Record<string, FileHashEntry> = {};
  let indexDirty = false;
  if (
    isPlainObject(rawIndex) &&
    rawIndex.version === CACHE_VERSION &&
    isPlainObject(rawIndex.files)
  ) {
    for (const [relPath, entry] of Object.entries(rawIndex.files)) {
      if (statsByPath.has(relPath) && isValidHashEntry(entry)) {
        persistedFiles[relPath] = entry;
      } else {
        indexDirty = true;
      }
    }
  } else if (rawIndex !== null) {
    indexDirty = true;
  }

  const inFlightDigests = new Map<string, Promise<string>>();

  const getFileDigest = (relPath: string): Promise<string> => {
    const inFlight = inFlightDigests.get(relPath);
    if (inFlight) return inFlight;

    const promise = (async (): Promise<string> => {
      const st = statsByPath.get(relPath);
      if (!st) return 'missing';

      const isRacy = st.mtimeMs >= nowMs - MTIME_RACE_WINDOW_MS;
      const cached = persistedFiles[relPath];
      if (
        !isRacy &&
        cached &&
        cached.size === st.size &&
        cached.mtimeMs === st.mtimeMs &&
        cached.ctimeMs === st.ctimeMs
      ) {
        return cached.sha256;
      }

      const bytes = await Bun.file(join(root, relPath)).arrayBuffer();
      const sha256 = new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
      if (isRacy) {
        if (Object.hasOwn(persistedFiles, relPath)) {
          delete persistedFiles[relPath];
          indexDirty = true;
        }
      } else {
        persistedFiles[relPath] = {
          size: st.size,
          mtimeMs: st.mtimeMs,
          ctimeMs: st.ctimeMs,
          sha256,
        };
        indexDirty = true;
      }
      return sha256;
    })();

    inFlightDigests.set(relPath, promise);
    return promise;
  };

  const computeStageHash = async (planned: PlannedStage): Promise<string | null> => {
    const predicate = STAGE_PREDICATES[planned.stage];
    if (!predicate) return null;

    const selected = existingFiles.filter((file) => predicate(file, planned));
    const digests = await Promise.all(selected.map((file) => getFileDigest(file)));

    const hasher = new Bun.CryptoHasher('sha256');
    hasher.update(`v${CACHE_VERSION}\0${planned.stage}\0${Bun.version}\0`);
    for (const arg of planned.args) {
      hasher.update(arg);
      hasher.update('\0');
    }
    if (MANIFEST_DEPENDENT_STAGES.has(planned.stage)) {
      hasher.update('manifest:');
      hasher.update(repoManifestHash);
      hasher.update('\0');
    }
    if (planned.stage === 'formal') {
      hasher.update(`java:${process.env.JAVA ?? ''}\0`);
      hasher.update(`java_home:${process.env.JAVA_HOME ?? ''}\0`);
      hasher.update(`which:${Bun.which('java') ?? ''}\0`);
      const jarPath = join(root, '.cache', 'tla2tools-1.7.4.jar');
      const jarState = existsSync(jarPath)
        ? (() => {
            const st = statSync(jarPath);
            return `${st.size}:${st.mtimeMs}`;
          })()
        : 'missing';
      hasher.update(`jar:${jarState}\0`);
    }

    for (let i = 0; i < selected.length; i += 1) {
      const file = selected[i];
      const digest = digests[i];
      if (!file || !digest) continue;
      hasher.update(file);
      hasher.update('\0');
      hasher.update(digest);
      hasher.update('\0');
    }
    return hasher.digest('hex');
  };

  return {
    checkStage: async (planned, readEnabled) => {
      if (!CACHEABLE_STAGES.has(planned.stage)) {
        return { hit: false, prepared: null };
      }
      const started = performance.now();
      const hash = await computeStageHash(planned);
      if (!hash) {
        return { hit: false, prepared: null };
      }
      const prepared: PreparedStageCache = { stage: planned.stage, hash };
      const isBackendTypecheck = planned.stage === 'typecheck:backend';
      if (!readEnabled && !isBackendTypecheck) {
        return { hit: false, prepared };
      }

      const rawRecord = await readJsonSafe(stageFilePath(cacheDir, planned.stage));
      const validRecord =
        isPlainObject(rawRecord) &&
        rawRecord.version === CACHE_VERSION &&
        rawRecord.stage === planned.stage;
      const storedOutputDigest =
        validRecord && typeof rawRecord.outputDigest === 'string' ? rawRecord.outputDigest : null;
      const hasBackendDistMismatch = (): boolean =>
        storedOutputDigest === null || hashBackendDistFiles(root) !== storedOutputDigest;

      if (!readEnabled) {
        return hasBackendDistMismatch()
          ? { hit: false, prepared, backendDistMismatch: true }
          : { hit: false, prepared };
      }

      if (!validRecord || rawRecord.hash !== hash) {
        return isBackendTypecheck && hasBackendDistMismatch()
          ? { hit: false, prepared, backendDistMismatch: true }
          : { hit: false, prepared };
      }

      if (planned.stage === 'build:web') {
        const distFingerprint = await computeWebDistFingerprint(root);
        if (!distFingerprint || storedOutputDigest !== distFingerprint) {
          return { hit: false, prepared };
        }
      } else if (isBackendTypecheck) {
        const distFingerprint = computeBackendDistFingerprint(root);
        if (!distFingerprint || storedOutputDigest !== distFingerprint) {
          return { hit: false, prepared, backendDistMismatch: true };
        }
      } else {
        const distDeps = TYPECHECK_DIST_DEPS[planned.stage];
        if (distDeps && findStaleDistPackages(root, distDeps).length > 0) {
          return { hit: false, prepared };
        }
      }

      return { hit: true, seconds: (performance.now() - started) / 1000 };
    },

    recordPass: async (prepared) => {
      if (!prepared) return;
      const record: StageCacheRecord = {
        version: CACHE_VERSION,
        stage: prepared.stage,
        hash: prepared.hash,
      };
      if (prepared.stage === 'build:web') {
        const distFingerprint = await computeWebDistFingerprint(root);
        if (!distFingerprint) return;
        record.outputDigest = distFingerprint;
      } else if (prepared.stage === 'typecheck:backend') {
        const distFingerprint = computeBackendDistFingerprint(root);
        if (!distFingerprint) return;
        record.outputDigest = distFingerprint;
      }
      await writeJsonAtomic(stageFilePath(cacheDir, prepared.stage), record);
    },

    flush: async () => {
      if (!indexDirty) return;
      const payload: FileHashIndex = { version: CACHE_VERSION, files: persistedFiles };
      await writeJsonAtomic(indexPath, payload);
      indexDirty = false;
    },
  };
};
