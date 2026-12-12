import { existsSync, lstatSync, mkdirSync, readlinkSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { BACKEND_DIST_PACKAGES, EMIT_MANIFEST_REL, findStaleDistPackages, walkDistFiles } from './check-dist-fresh.js';
import type { PlannedStage } from './ci-planner.js';
import { findLocalTlaJar } from './verify-formal.js';

const V = 2;
type Entry = { size: number; mtimeMs: number; ctimeMs: number; sha256: string };
type Prep = { stage: string; hash: string; slot: string };
type Probe = { hit: true; seconds: number } | { hit: false; prepared: Prep | null };

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const isEntry = (v: unknown): v is Entry =>
  isObj(v) && ['size', 'mtimeMs', 'ctimeMs'].every((k) => typeof v[k] === 'number') && typeof v.sha256 === 'string';
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const sha = (v: string | ArrayBuffer) => new Bun.CryptoHasher('sha256').update(v).digest('hex');
const readJson = async (p: string) => {
  if (!existsSync(p)) return null;
  return Bun.file(p)
    .json()
    .catch(() => null);
};
const needsOut = (stage: string) => stage === 'build:web' || stage === 'emit:dist';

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

async function outputFingerprint(root: string, stage: string): Promise<string | null> {
  const [h, entries] = [new Bun.CryptoHasher('sha256'), [] as { rel: string; size: number }[]];
  if (stage === 'build:web') {
    const idx = join(root, 'packages/web/dist/index.html');
    if (!statSync(idx, { throwIfNoEntry: false })?.isFile()) return null;
    h.update(await Bun.file(idx).arrayBuffer());
    entries.push(...walkDistFiles(join(root, 'packages/web/dist')));
  } else {
    if (findStaleDistPackages(root, BACKEND_DIST_PACKAGES).length) return null;
    for (const pkg of BACKEND_DIST_PACKAGES) {
      const pe = walkDistFiles(join(root, 'packages', pkg, 'dist')).filter((e) => e.rel !== EMIT_MANIFEST_REL);
      if (!pe.length) return null;
      for (const e of pe) entries.push({ rel: `${pkg}/${e.rel}`, size: e.size });
    }
  }
  for (const e of entries.sort((a, b) => cmp(a.rel, b.rel))) h.update(`\0${e.rel}:${e.size}`);
  return h.digest('hex');
}

export async function createCiCache(root: string) {
  const [cacheDir, nowMs] = [join(root, '.cache/ci', `v${V}`), Date.now()];
  const indexPath = join(cacheDir, 'file-hashes.json');
  const stageFile = (s: string) => join(cacheDir, 'stages', `${s}.json`);
  const ls = Bun.spawnSync(['git', 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root });
  if (!ls.success) throw new Error(ls.stderr.toString('utf8').trim() || `git ls-files exited ${ls.exitCode}`);
  const rawIndex = await readJson(indexPath);

  const stats = new Map<string, { size: number; mtimeMs: number; ctimeMs: number; isSymlink: boolean }>();
  const files: string[] = [];
  const rawPaths = [...new Set(ls.stdout.toString('utf8').split('\0').filter(Boolean))];
  for (const rel of rawPaths.map((p) => p.replaceAll('\\', '/')).sort(cmp)) {
    const st = lstatSync(join(root, rel), { throwIfNoEntry: false });
    if (!st || (!st.isFile() && !st.isSymbolicLink())) continue;
    stats.set(rel, { size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, isSymlink: st.isSymbolicLink() });
    files.push(rel);
  }

  let [manifestHash, dirty]: [string | undefined, boolean] = [undefined, false];
  const persisted: Record<string, Entry> = {};
  if (isObj(rawIndex) && rawIndex.version === V && isObj(rawIndex.files)) {
    for (const [k, v] of Object.entries(rawIndex.files))
      if (stats.has(k) && isEntry(v)) persisted[k] = v;
      else dirty = true;
  } else if (rawIndex !== null) dirty = true;

  const inFlight = new Map<string, Promise<string>>();
  const drop = (rel: string) => {
    if (!Object.hasOwn(persisted, rel)) return;
    delete persisted[rel];
    dirty = true;
  };
  const getDigest = (rel: string): Promise<string> => {
    const cur = inFlight.get(rel);
    if (cur) return cur;
    const p = (async () => {
      const st = stats.get(rel);
      if (!st) return 'missing';
      if (st.isSymlink) {
        drop(rel);
        return sha(`symlink:${readlinkSync(join(root, rel))}`);
      }
      const [racy, c] = [st.mtimeMs >= nowMs - 1500, persisted[rel]];
      if (!racy && c && c.size === st.size && c.mtimeMs === st.mtimeMs && c.ctimeMs === st.ctimeMs) return c.sha256;
      const sha256 = sha(await Bun.file(join(root, rel)).arrayBuffer());
      if (racy) drop(rel);
      else {
        persisted[rel] = { size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, sha256 };
        dirty = true;
      }
      return sha256;
    })();
    inFlight.set(rel, p);
    return p;
  };

  return {
    async checkStage(p: PlannedStage, readEnabled: boolean): Promise<Probe> {
      const m = p.cacheMatch;
      if (!m) return { hit: false, prepared: null };
      const t0 = performance.now();
      const selected = files.filter((f) => (typeof m === 'function' ? m(f) : m.test(f)));
      const digests = await Promise.all(selected.map(getDigest));
      const h = new Bun.CryptoHasher('sha256');
      h.update(`v${V}\0${p.stage}\0${Bun.version}\0${p.args.join('\0')}\0`);
      if (p.manifest) h.update(`manifest:${(manifestHash ??= sha(files.map((f) => `${f}\0`).join('')))}\0`);
      if (p.stage === 'formal') {
        const jar = findLocalTlaJar(root);
        const s = jar ? statSync(jar, { throwIfNoEntry: false }) : null;
        const env = `java:${process.env.JAVA ?? ''}\0java_home:${process.env.JAVA_HOME ?? ''}\0which:${Bun.which('java') ?? ''}`;
        h.update(`${env}\0jar:${s ? `${s.size}:${s.mtimeMs}` : 'missing'}\0`);
      }
      for (let i = 0; i < selected.length; i += 1) h.update(`${selected[i]}\0${digests[i]}\0`);
      const slot = p.stage.replace(/[^a-zA-Z0-9_-]/g, '_');
      const prepared: Prep = { stage: p.stage, hash: h.digest('hex'), slot };
      if (!readEnabled) return { hit: false, prepared };
      const rec = await readJson(stageFile(slot));
      if (!isObj(rec) || rec.version !== V || rec.stage !== p.stage || rec.hash !== prepared.hash)
        return { hit: false, prepared };
      const outOk =
        !needsOut(p.stage) ||
        (typeof rec.outputDigest === 'string' && (await outputFingerprint(root, p.stage)) === rec.outputDigest);
      return outOk ? { hit: true, seconds: (performance.now() - t0) / 1000 } : { hit: false, prepared };
    },
    async recordPass(prepared: Prep | null) {
      if (!prepared) return;
      const fp = needsOut(prepared.stage) ? await outputFingerprint(root, prepared.stage) : undefined;
      if (needsOut(prepared.stage) && !fp) return;
      const { stage, hash, slot } = prepared;
      await writeJsonAtomic(stageFile(slot), { version: V, stage, hash, ...(fp && { outputDigest: fp }) });
    },
    async flush() {
      if (!dirty) return;
      await writeJsonAtomic(indexPath, { version: V, files: persisted });
      dirty = false;
    },
  };
}
