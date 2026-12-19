import {
  accessSync,
  chmodSync,
  constants,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

export const BACKUP_FORMAT = 'agentport-backup';
export const MAX_ENV_BYTES = 1_048_576;

const BACKUP_VERSION = 2;
const MAX_ARCHIVE_MEMBERS = 200_000;
const ALLOWED_TOP = new Set(['manifest.json', 'database.dump', 'env', 'workspaces', 'knowledge']);
const REQUIRED_TOP = ['manifest.json', 'database.dump', 'env', 'workspaces'] as const;
const BACKENDS_SQL =
  "select count(*) from pg_stat_activity where datname = current_database() and backend_type = 'client backend' and pid <> pg_backend_pid()";
const COUNT_FILES_SH =
  'if [ ! -d "$1" ]; then echo 0; exit 0; fi; t=$(mktemp) || exit 1; find "$1" -type f >"$t" || { rm -f "$t"; exit 1; }; wc -l <"$t"; rm -f "$t"';
const SWAP_SH = `set -eu; umask 077; staging="$ROOT/.restore-staging-$TS"; holding="$ROOT/.restore-holding-$TS"; ok=0; owner=''
if [ "$(id -u)" = 0 ]; then owner="$(stat -c '%u:%g' "$ROOT" 2>/dev/null || stat -f '%u:%g' "$ROOT" 2>/dev/null || true)"; case "$owner" in ''|0:0) owner='1000:1000' ;; esac; fi
fail() {
  ok=1; echo "workspace swap failed: $1" >&2; kept=''
  if [ -f "$staging/.swapped" ]; then while IFS= read -r n; do [ -n "$n" ] || continue; bad=0
    if [ -d "$holding/$n" ]; then for r in "$ROOT/$n"/run_*; do [ -e "$r" ] || continue; mv "$r" "$holding/$n/\${r##*/}" 2>/dev/null || { kept="$kept $r"; bad=1; }; done; fi
    [ "$bad" = 0 ] && rm -rf "$ROOT/$n"
  done <"$staging/.swapped"; fi
  for o in "$holding"/*; do [ -e "$o" ] || continue; n=\${o##*/}; [ ! -e "$ROOT/$n" ] && mv "$o" "$ROOT/$n" 2>/dev/null || kept="$kept $o"; done
  rm -rf "$staging"; [ -n "$kept" ] && { echo "workspace swap rollback incomplete; old files kept in:$kept" >&2; exit 1; }
  rm -rf "$holding" 2>/dev/null || true; exit 1
}
trap '[ "$ok" = 1 ] || fail "aborted"' EXIT
rm -rf "$staging" "$holding"; mkdir -p "$staging" "$holding"; cp -a "$SRC"/. "$staging"/
find "$staging" -type d -exec chmod 700 {} \\;; find "$staging" -type f \\( -perm -0100 -exec chmod 700 {} \\; -o -exec chmod 600 {} \\; \\)
[ -z "$owner" ] || { chown "$owner" "$ROOT"; chown -R "$owner" "$staging"; }
for o in "$ROOT"/*; do [ -e "$o" ] || continue; n=\${o##*/}; case "$n" in .restore-*) continue ;; esac; mv "$o" "$holding/$n"; done
for x in "$staging"/*; do [ -e "$x" ] || continue; n=\${x##*/}; mv "$x" "$ROOT/$n"; printf '%s\\n' "$n" >>"$staging/.swapped"; done
for o in "$holding"/*; do [ -d "$o" ] || continue; n=\${o##*/}; has=0; for r in "$o"/run_*; do [ -e "$r" ] && { has=1; break; }; done; [ "$has" = 1 ] || continue
  [ -e "$ROOT/$n" ] || { mkdir -p "$ROOT/$n"; [ -z "$owner" ] || chown "$owner" "$ROOT/$n"; printf '%s\\n' "$n" >>"$staging/.swapped"; }
  for r in "$o"/run_*; do [ -e "$r" ] && mv "$r" "$ROOT/$n/\${r##*/}"; done
done; rm -rf "$staging" "$holding"; ok=1`;

type PgClientMode = 'auto' | 'container' | 'host';
export interface BackupConfig {
  backupKeep: number;
  resticKeep: number;
  backupDir: string;
  envFile: string;
  pgClient: PgClientMode;
  maxRestoreBytes: number;
  workspacesContainerDir: string;
  knowledgeContainerDir: string;
}
export interface PgState {
  client: PgClientMode;
}
export type StorageTarget = { mode: 'host'; path: string } | { mode: 'exec' | 'run'; service: string };
interface DirEntry {
  sha256: string;
  files: number;
  bytes: number;
}
interface BackupManifest {
  format: typeof BACKUP_FORMAT;
  version: typeof BACKUP_VERSION;
  createdAt: string;
  sourceHost: string;
  database: { sha256: string; bytes: number };
  env: { sha256: string; bytes: number };
  workspaces: DirEntry;
  knowledge: DirEntry | null;
  safetyCopyOf?: string;
}
interface StageBackupOptions {
  root: string;
  cfg: BackupConfig;
  pgState: PgState;
  databaseUrl: string;
  stageDir: string;
  envSource: string;
  envMissing: boolean;
  workspaces: StorageTarget;
  knowledge: StorageTarget;
  requireWorkspaces: boolean;
  includeKnowledge: boolean;
  safetyCopyOf: string;
  label: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isSha256 = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const isNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const isFile = (p: string): boolean => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};
export const isDir = (p: string): boolean => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};
const absDir = (root: string, p: string): string => (isAbsolute(p) ? p : join(root, p));
const pad2 = (n: number): string => String(n).padStart(2, '0');
const reject = (msg: string): null => (log(msg), null);
const extractMajor = (out: string): number | null => {
  const m = /\d+/.exec(out);
  return m ? Number.parseInt(m[0], 10) : null;
};

export function log(msg: string): void {
  process.stderr.write(`${msg}\n`);
}
export function die(msg: string): never {
  process.stderr.write(`ERROR: ${msg}\n`);
  process.exit(1);
}
export function nowTs(): string {
  const d = new Date();
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
}
export const fileBytes = (path: string): number => statSync(path).size;
export function installSecretFile(src: string, dst: string): void {
  const tmp = join(dirname(dst), `.install-${process.pid}-${crypto.randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, readFileSync(src), { mode: 0o600, flag: 'wx' });
    chmodSync(tmp, 0o600);
    renameSync(tmp, dst);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) die(`${name} must be a non-negative integer: ${raw}`);
  return Number.parseInt(raw, 10);
}

export function readBackupConfig(root: string): BackupConfig {
  const rawClient = process.env.PG_CLIENT;
  const pgClient: PgClientMode =
    !rawClient || rawClient === 'auto'
      ? 'auto'
      : rawClient === 'container' || rawClient === 'host'
        ? rawClient
        : die(`PG_CLIENT must be auto, container, or host: ${rawClient}`);
  return {
    backupKeep: envInt('BACKUP_KEEP', 7),
    resticKeep: envInt('BACKUP_RESTIC_KEEP', 7),
    backupDir: process.env.BACKUP_DIR || join(root, 'backups'),
    envFile: process.env.BACKUP_ENV_FILE || join(root, '.env'),
    pgClient,
    maxRestoreBytes: envInt('MAX_RESTORE_BYTES', 21_474_836_480),
    workspacesContainerDir: process.env.WORKSPACES_CONTAINER_DIR || '/workspaces',
    knowledgeContainerDir: process.env.KNOWLEDGE_CONTAINER_DIR || '/knowledge',
  };
}

function workspaceFileCount(dir: string): number {
  let count = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) count += workspaceFileCount(join(dir, e.name));
    else if (e.isFile()) count += 1;
  }
  return count;
}

function hasSymlink(path: string): boolean {
  if (lstatSync(path).isSymbolicLink()) return true;
  for (const e of readdirSync(path, { withFileTypes: true })) {
    if (e.isSymbolicLink() || (e.isDirectory() && hasSymlink(join(path, e.name)))) return true;
  }
  return false;
}

function chmodTree(dir: string): void {
  chmodSync(dir, 0o700);
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) chmodTree(full);
    else if (e.isFile()) chmodSync(full, (lstatSync(full).mode & 0o100) !== 0 ? 0o700 : 0o600);
  }
}

export function envValFromFile(filePath: string, key: string): string {
  const prefix = `${key}=`;
  let raw = '';
  for (const line of readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    if (line.startsWith(prefix)) raw = line.slice(prefix.length);
  }
  if (raw.startsWith("'") && raw.endsWith("'")) {
    return raw.slice(1, raw.length > 1 ? -1 : 1).replaceAll("'\\''", "'");
  }
  return raw.replace(/"$/, '').replace(/^"/, '').replace(/'$/, '').replace(/^'/, '');
}

export function loadDbUrl(cfg: BackupConfig, requireEnvFile: boolean): { envSource: string; databaseUrl: string } {
  const envSource = cfg.envFile;
  const envExists = isFile(envSource);
  if (requireEnvFile && !envExists) die(`env file not found: ${envSource} (set BACKUP_ENV_FILE)`);
  if (!requireEnvFile && !envExists && !process.env.DATABASE_URL) {
    die(`env file not found: ${envSource} (set BACKUP_ENV_FILE or export DATABASE_URL)`);
  }
  const databaseUrl = process.env.DATABASE_URL || (envExists ? envValFromFile(envSource, 'DATABASE_URL') : '');
  if (!databaseUrl) die('DATABASE_URL is empty; export it or set BACKUP_ENV_FILE');
  process.env.DATABASE_URL = databaseUrl;
  return { envSource, databaseUrl };
}

async function hashFileStream(hasher: Bun.CryptoHasher, filePath: string): Promise<void> {
  const reader = Bun.file(filePath).stream().getReader();
  try {
    for (let res = await reader.read(); !res.done; res = await reader.read()) hasher.update(res.value);
  } finally {
    reader.releaseLock();
  }
}

async function sha256File(path: string): Promise<string> {
  const hasher = new Bun.CryptoHasher('sha256');
  await hashFileStream(hasher, path);
  return hasher.digest('hex');
}

async function dirMetrics(root: string): Promise<{ files: number; bytes: bigint; sha256: string }> {
  const files: string[] = [];
  let bytes = 0n;
  const walk = (dir: string, prefix: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const [rel, full] = [prefix ? `${prefix}/${e.name}` : e.name, join(dir, e.name)];
      if (e.isDirectory()) walk(full, rel);
      else if (e.isFile()) {
        files.push(rel);
        bytes += BigInt(lstatSync(full).size);
      }
    }
  };
  walk(root, '');
  files.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const hasher = new Bun.CryptoHasher('sha256');
  for (const rel of files) {
    hasher.update(rel);
    hasher.update('\0');
    await hashFileStream(hasher, join(root, rel));
    hasher.update('\0');
  }
  return { files: files.length, bytes, sha256: hasher.digest('hex') };
}

const composeCmd = (root: string, args: readonly string[]): string[] => [
  'docker',
  'compose',
  '-f',
  join(root, 'docker-compose.yml'),
  ...args,
];
export function compose(
  root: string,
  args: readonly string[],
  opts?: { stdout?: 'pipe' | 'ignore' | 'inherit'; stderr?: 'pipe' | 'ignore' | 'inherit' },
): { success: boolean; stdout: string } {
  const res = Bun.spawnSync(composeCmd(root, args), {
    stdin: 'ignore',
    stdout: opts?.stdout ?? 'pipe',
    stderr: opts?.stderr ?? 'pipe',
  });
  return { success: res.success, stdout: res.stdout?.toString('utf8') ?? '' };
}
export const composeAvailable = (root: string): boolean =>
  Bun.which('docker') !== null && compose(root, ['version'], { stdout: 'ignore', stderr: 'ignore' }).success;

function pgCmd(root: string, state: PgState, bin: string, args: readonly string[]): string[] {
  let useContainer = state.client === 'container' || !Bun.which(bin);
  if (!useContainer && state.client === 'auto') {
    const h = extractMajor(
      Bun.spawnSync([bin, '--version'], { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' }).stdout.toString('utf8'),
    );
    const sOut = compose(root, ['exec', '-T', 'postgres', 'postgres', '--version'], {
      stdout: 'pipe',
      stderr: 'ignore',
    });
    const s = extractMajor(sOut.stdout);
    useContainer = h !== null && s !== null && h < s;
  }
  if (!useContainer) return [bin, ...args];
  if (!Bun.which('docker')) die(`${bin} unavailable: install a PostgreSQL client or start compose`);
  return composeCmd(root, ['exec', '-T', 'postgres', bin, ...args]);
}

export async function pgRunAsync(
  root: string,
  state: PgState,
  bin: string,
  args: readonly string[],
  opts?: { stdinPath?: string; stdoutPath?: string; stdoutIgnore?: boolean },
): Promise<boolean> {
  const proc = Bun.spawn(pgCmd(root, state, bin, args), {
    stdin: opts?.stdinPath ? Bun.file(opts.stdinPath) : 'ignore',
    stdout: opts?.stdoutPath ? Bun.file(opts.stdoutPath) : opts?.stdoutIgnore ? 'ignore' : 'inherit',
    stderr: 'inherit',
  });
  return (await proc.exited) === 0;
}

export function pgClientBackends(root: string, state: PgState, dbUrl: string): string | null {
  const once = (): string | null => {
    const r = Bun.spawnSync(pgCmd(root, state, 'psql', ['-X', '-A', '-t', '-c', BACKENDS_SQL, dbUrl]), {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'inherit',
    });
    return r.success ? r.stdout.toString('utf8').replace(/\s+/g, '') : null;
  };
  const first = once();
  if (first !== null || state.client !== 'auto' || !composeAvailable(root)) return first;
  state.client = 'container';
  return once();
}

function composeRunningService(root: string): string | null {
  for (const s of ['api', 'worker']) {
    const r = compose(root, ['ps', '--status', 'running', '-q', s], { stdout: 'pipe', stderr: 'ignore' });
    if (r.success && r.stdout.trim().length > 0) return s;
  }
  return null;
}

function firstComposeSvc(root: string): string {
  const r = compose(root, ['config', '--services'], { stdout: 'pipe', stderr: 'ignore' });
  const lines = r.success ? r.stdout.split(/\r?\n/) : [];
  return lines.find((line) => line === 'api' || line === 'worker') ?? 'api';
}

function composeVol(root: string, key: string, fallbackVol: string): string | null {
  let vol = '';
  const cfgRes = compose(root, ['config', '--format', 'json'], { stdout: 'pipe', stderr: 'ignore' });
  if (cfgRes.success) {
    try {
      const p: unknown = JSON.parse(cfgRes.stdout);
      if (isRecord(p)) {
        const entry = isRecord(p.volumes) && isRecord(p.volumes[key]) ? p.volumes[key] : undefined;
        if (typeof entry?.name === 'string' && entry.name) vol = entry.name;
        else if (typeof p.name === 'string' && p.name) vol = `${p.name}_${key}`;
      }
    } catch {
      // fall back to default volume name
    }
  }
  vol ||= fallbackVol;
  const run = (fmt?: string) =>
    Bun.spawnSync(['docker', 'volume', 'inspect', vol, ...(fmt ? ['--format', fmt] : [])], {
      stdin: 'ignore',
      stdout: fmt ? 'pipe' : 'ignore',
      stderr: 'ignore',
    });
  if (!run().success) return null;
  const mp = run('{{.Mountpoint}}');
  return mp.success ? (mp.stdout?.toString('utf8').trim() ?? '') : '';
}

export function resolveWorkspaces(root: string, allowMissing = false): StorageTarget {
  const backupWs = process.env.BACKUP_WORKSPACES_DIR;
  if (backupWs) {
    if (isDir(backupWs)) return { mode: 'host', path: resolve(backupWs) };
    if (allowMissing) return { mode: 'host', path: backupWs };
    die(`workspaces dir not found: ${backupWs}`);
  }
  const hostWs = process.env.HOST_WORKSPACES_DIR;
  if (hostWs && isDir(hostWs)) return { mode: 'host', path: resolve(hostWs) };
  if (composeAvailable(root)) {
    const running = composeRunningService(root);
    if (running) return { mode: 'exec', service: running };
    const mount = composeVol(root, 'workspaces', 'agentport_workspaces');
    if (mount !== null) {
      return mount && isDir(mount) ? { mode: 'host', path: mount } : { mode: 'run', service: firstComposeSvc(root) };
    }
  }
  for (const cand of [process.env.WORKSPACES_DIR, join(root, 'data/workspaces')]) {
    if (cand && isDir(cand)) return { mode: 'host', path: resolve(cand) };
  }
  die('cannot locate workspaces; set BACKUP_WORKSPACES_DIR to the host path of the persistent workspaces volume');
}

export function resolveKnowledge(root: string, cfg: BackupConfig): StorageTarget {
  if (process.env.BACKUP_KNOWLEDGE_DIR) return { mode: 'host', path: absDir(root, process.env.BACKUP_KNOWLEDGE_DIR) };
  if (composeAvailable(root)) {
    const mount = composeVol(root, 'knowledgedata', 'agentport_knowledgedata');
    if (mount !== null) {
      let readable = false;
      if (mount && isDir(mount)) {
        try {
          accessSync(mount, constants.R_OK);
          readable = true;
        } catch {
          readable = false;
        }
      }
      if (readable) return { mode: 'host', path: mount };
      const running = composeRunningService(root);
      return running ? { mode: 'exec', service: running } : { mode: 'run', service: firstComposeSvc(root) };
    }
  }
  const cand = process.env.KNOWLEDGE_DIR || (isFile(cfg.envFile) ? envValFromFile(cfg.envFile, 'KNOWLEDGE_DIR') : '');
  return { mode: 'host', path: absDir(root, cand || join(root, 'data/knowledge')) };
}

export const formatStorageTarget = (t: StorageTarget, containerDir: string): string =>
  t.mode === 'host' ? `host ${t.path}` : `${t.mode} ${t.service}:${containerDir}`;

function tarOutCmd(root: string, t: StorageTarget, containerDir: string): string[] {
  switch (t.mode) {
    case 'host':
      return ['tar', '-C', t.path, '-cf', '-', '--exclude=./.restore-*', '.'];
    case 'exec':
      return composeCmd(root, [
        'exec',
        '-T',
        t.service,
        'tar',
        '-C',
        containerDir,
        '-cf',
        '-',
        '--exclude=./.restore-*',
        '.',
      ]);
    case 'run':
      return composeCmd(root, [
        'run',
        '--rm',
        '--no-deps',
        '-T',
        '--entrypoint',
        'tar',
        t.service,
        '-C',
        containerDir,
        '-cf',
        '-',
        '--exclude=./.restore-*',
        '.',
      ]);
  }
}

async function extractStorageTar(root: string, t: StorageTarget, containerDir: string, dest: string): Promise<boolean> {
  mkdirSync(dest, { recursive: true });
  const src = Bun.spawn(tarOutCmd(root, t, containerDir), { stdin: 'ignore', stdout: 'pipe', stderr: 'inherit' });
  const dst = Bun.spawn(['tar', '-xf', '-', '-C', dest], { stdin: src.stdout, stdout: 'ignore', stderr: 'inherit' });
  const [srcExit, dstExit] = await Promise.all([src.exited, dst.exited]);
  return srcExit === 0 && dstExit === 0;
}

function knowledgeFileCount(root: string, t: StorageTarget, containerDir: string): number | null {
  if (t.mode === 'host') return isDir(t.path) ? workspaceFileCount(t.path) : 0;
  const rest = ['-c', COUNT_FILES_SH, '_', containerDir];
  const args =
    t.mode === 'exec'
      ? ['exec', '-T', t.service, 'sh', ...rest]
      : ['run', '--rm', '--no-deps', '-T', '--entrypoint', 'sh', t.service, ...rest];
  const r = compose(root, args, { stdout: 'pipe', stderr: 'inherit' });
  if (!r.success) return null;
  const raw = r.stdout.replace(/\s+/g, '');
  return /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : null;
}

function dirSwap(
  root: string,
  t: StorageTarget,
  src: string,
  dest: string,
  containerDir: string,
  msg: string,
): boolean {
  const ts = nowTs();
  switch (t.mode) {
    case 'host':
      mkdirSync(dest, { recursive: true });
      return Bun.spawnSync(['sh', '-c', SWAP_SH], {
        stdin: 'ignore',
        stdout: 'inherit',
        stderr: 'inherit',
        env: { ...process.env, SRC: src, ROOT: dest, TS: ts },
      }).success;
    case 'run': {
      const args = [
        'run',
        '--rm',
        '--no-deps',
        '-T',
        '-v',
        `${resolve(src)}:/in:ro`,
        '-e',
        'SRC=/in',
        '-e',
        `ROOT=${containerDir}`,
        '-e',
        `TS=${ts}`,
        '--entrypoint',
        'sh',
        t.service,
        '-c',
        SWAP_SH,
      ];
      return compose(root, args, { stdout: 'inherit', stderr: 'inherit' }).success;
    }
    case 'exec':
      die(`stop api/worker before restoring files (${msg})`);
  }
}

export const wsSwap = (root: string, cfg: BackupConfig, t: StorageTarget, src: string): boolean =>
  dirSwap(root, t, src, t.mode === 'host' ? t.path : '', cfg.workspacesContainerDir, 'workspaces are in use');
export const knowledgeSwap = (root: string, cfg: BackupConfig, t: StorageTarget, src: string, dest: string): boolean =>
  dirSwap(root, t, src, dest, cfg.knowledgeContainerDir, 'knowledge storage is in use');

async function runText(cmd: readonly string[]): Promise<{ ok: boolean; stdout: string }> {
  const proc = Bun.spawn([...cmd], { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' });
  const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  return { ok: code === 0, stdout };
}

function hasMember(seen: ReadonlySet<string>, key: string): boolean {
  if (seen.has(key)) return true;
  const prefix = `${key}/`;
  for (const item of seen) if (item.startsWith(prefix)) return true;
  return false;
}

export async function validateArchive(archivePath: string, cfg: BackupConfig): Promise<BackupManifest | null> {
  if (!isFile(archivePath)) return reject(`backup not found: ${archivePath}`);
  const listRes = await runText(['tar', '-tzf', archivePath]);
  if (!listRes.ok) return reject(`not a readable tar.gz archive: ${archivePath}`);
  const typeRes = await runText(['tar', '-tvzf', archivePath]);
  let manRes = await runText(['tar', '-xzOf', archivePath, './manifest.json']);
  if (!manRes.ok) manRes = await runText(['tar', '-xzOf', archivePath, 'manifest.json']);
  if (!manRes.ok) return reject('archive rejected: manifest.json missing or unreadable');
  const lines = listRes.stdout.split(/\r?\n/).filter(Boolean);
  const types = typeRes.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => l.charAt(0));
  if (!typeRes.ok || types.length !== lines.length) {
    return reject('archive rejected: cannot read archive entry types');
  }
  if (!lines.length) return reject('archive is empty');
  if (types.some((c) => c !== '-' && c !== 'd')) {
    return reject('archive rejected: contains symlink, hardlink or special file');
  }
  const seen = new Set<string>();
  for (const raw of lines) {
    if (raw.startsWith('/')) return reject(`archive rejected: unsafe member path: ${raw}`);
    const n = raw.replace(/^\.\//, '').replace(/\/$/, '');
    if (!n || n === '.') continue;
    let unsafe = /(\/\/|\/\.\.\/|\/\.\/)/.test(`/${n}/`) || !ALLOWED_TOP.has(n.split('/')[0] ?? '');
    for (let i = 0; !unsafe && i < n.length; i += 1) {
      const code = n.charCodeAt(i);
      unsafe = code <= 0x1f || code === 0x7f || code === 0x5c;
    }
    if (unsafe) return reject(`archive rejected: unsafe member path: ${raw}`);
    if (seen.has(n)) return reject(`archive rejected: duplicate member: ${n}`);
    seen.add(n);
  }
  if (seen.size > MAX_ARCHIVE_MEMBERS) return reject('archive rejected: too many members');
  for (const req of REQUIRED_TOP) if (!hasMember(seen, req)) return reject(`archive rejected: missing ${req}`);
  let p: unknown;
  try {
    p = JSON.parse(manRes.stdout);
  } catch {
    return reject('archive rejected: manifest.json is not valid JSON');
  }
  if (!isRecord(p) || p.format !== BACKUP_FORMAT || p.version !== BACKUP_VERSION) {
    return reject(`archive rejected: unsupported format (expected ${BACKUP_FORMAT}@${BACKUP_VERSION})`);
  }
  const [d, e, w, k] = [p.database, p.env, p.workspaces, p.knowledge];
  if (
    !isRecord(d) ||
    !isRecord(e) ||
    !isRecord(w) ||
    !isSha256(d.sha256) ||
    !isNonNegInt(d.bytes) ||
    !isSha256(e.sha256) ||
    !isNonNegInt(e.bytes) ||
    !isSha256(w.sha256) ||
    !isNonNegInt(w.files) ||
    !isNonNegInt(w.bytes)
  ) {
    return reject('archive rejected: manifest fields are invalid');
  }
  const hasKn = hasMember(seen, 'knowledge');
  let knowledge: DirEntry | null = null;
  if (k !== null && k !== undefined) {
    if (!isRecord(k) || !isSha256(k.sha256) || !isNonNegInt(k.files) || !isNonNegInt(k.bytes)) {
      return reject('archive rejected: manifest fields are invalid');
    }
    if (!hasKn) return reject('archive rejected: manifest lists knowledge but archive has no knowledge/');
    knowledge = { sha256: k.sha256, files: k.files, bytes: k.bytes };
  } else if (hasKn) {
    return reject('archive rejected: archive contains knowledge/ but manifest has none');
  }
  if (d.bytes <= 0 || e.bytes <= 0 || e.bytes > MAX_ENV_BYTES) {
    return reject('archive rejected: manifest sizes are out of range');
  }
  if (d.bytes + e.bytes + w.bytes + (knowledge ? knowledge.bytes : 0) > cfg.maxRestoreBytes) {
    return reject(`archive rejected: manifest size exceeds MAX_RESTORE_BYTES (${cfg.maxRestoreBytes})`);
  }
  const manifest: BackupManifest = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    createdAt: typeof p.createdAt === 'string' ? p.createdAt : '',
    sourceHost: typeof p.sourceHost === 'string' ? p.sourceHost : '',
    database: { sha256: d.sha256, bytes: d.bytes },
    env: { sha256: e.sha256, bytes: e.bytes },
    workspaces: { sha256: w.sha256, files: w.files, bytes: w.bytes },
    knowledge,
  };
  if (typeof p.safetyCopyOf === 'string' && p.safetyCopyOf) manifest.safetyCopyOf = p.safetyCopyOf;
  return manifest;
}

async function verifyDir(dir: string, expected: DirEntry, label: string): Promise<boolean> {
  if (hasSymlink(dir)) return reject(`archive rejected: symlink left in ${label}`) !== null;
  const m = await dirMetrics(dir);
  if (m.files !== expected.files || m.bytes !== BigInt(expected.bytes) || m.sha256 !== expected.sha256) {
    return reject(`archive rejected: ${label} content mismatch`) !== null;
  }
  chmodTree(dir);
  return true;
}

export async function verifyTree(workDir: string, manifest: BackupManifest): Promise<boolean> {
  const [db, env, ws, kn] = [
    join(workDir, 'database.dump'),
    join(workDir, 'env'),
    join(workDir, 'workspaces'),
    join(workDir, 'knowledge'),
  ];
  if (!isFile(db) || !isFile(env) || !isDir(ws))
    return reject('archive rejected: expected files are missing after extraction') !== null;
  if ((await sha256File(db)) !== manifest.database.sha256 || fileBytes(db) !== manifest.database.bytes)
    return reject('archive rejected: database.dump mismatch') !== null;
  if ((await sha256File(env)) !== manifest.env.sha256 || fileBytes(env) !== manifest.env.bytes)
    return reject('archive rejected: env mismatch') !== null;
  if (!(await verifyDir(ws, manifest.workspaces, 'workspace'))) return false;
  if (manifest.knowledge !== null) {
    if (!isDir(kn)) return reject('archive rejected: knowledge/ is missing after extraction') !== null;
    if (!(await verifyDir(kn, manifest.knowledge, 'knowledge'))) return false;
  }
  chmodSync(db, 0o600);
  chmodSync(env, 0o600);
  return true;
}

export async function stageBackup(
  o: StageBackupOptions,
): Promise<{ wsFiles: number; wsBytes: bigint; knFiles: number }> {
  const [dumpPath, envPath, wsStage] = [
    join(o.stageDir, 'database.dump'),
    join(o.stageDir, 'env'),
    join(o.stageDir, 'workspaces'),
  ];
  const dumpArgs = ['--format=custom', '--no-owner', '--no-privileges', o.databaseUrl];
  if (!(await pgRunAsync(o.root, o.pgState, 'pg_dump', dumpArgs, { stdoutPath: dumpPath })))
    die(`${o.label} database backup failed`);
  chmodSync(dumpPath, 0o600);
  if (o.envMissing) {
    writeFileSync(envPath, `# generated by restore.ts\nDATABASE_URL='${o.databaseUrl.replaceAll("'", "'\\''")}'\n`, {
      mode: 0o600,
    });
    chmodSync(envPath, 0o600);
  } else installSecretFile(o.envSource, envPath);

  if (!(await extractStorageTar(o.root, o.workspaces, o.cfg.workspacesContainerDir, wsStage)))
    die(`${o.label} workspace backup failed`);
  for (const slug of readdirSync(wsStage, { withFileTypes: true })) {
    if (!slug.isDirectory()) continue;
    const slugDir = join(wsStage, slug.name);
    for (const entry of readdirSync(slugDir, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.startsWith('run_'))
        rmSync(join(slugDir, entry.name), { recursive: true, force: true });
    }
  }
  rmSync(join(wsStage, 'sandbox-probes'), { recursive: true, force: true });
  chmodSync(o.stageDir, 0o700);
  chmodTree(wsStage);
  if (o.requireWorkspaces && workspaceFileCount(wsStage) === 0 && process.env.BACKUP_ALLOW_EMPTY_WORKSPACES !== '1') {
    const wsPath = o.workspaces.mode === 'host' ? o.workspaces.path : '';
    die(
      `workspace resolved to an empty directory (mode=${o.workspaces.mode} path=${wsPath}); set BACKUP_WORKSPACES_DIR or BACKUP_ALLOW_EMPTY_WORKSPACES=1`,
    );
  }

  let stagedKn: string | null = null;
  if (o.includeKnowledge) {
    const knFiles = knowledgeFileCount(o.root, o.knowledge, o.cfg.knowledgeContainerDir);
    if (knFiles === null) die(`${o.label} cannot read knowledge storage`);
    if (knFiles > 0) {
      stagedKn = join(o.stageDir, 'knowledge');
      if (!(await extractStorageTar(o.root, o.knowledge, o.cfg.knowledgeContainerDir, stagedKn)))
        die(`${o.label} knowledge backup failed`);
      chmodTree(stagedKn);
    }
  }
  const ws = await dirMetrics(wsStage);
  const kn = stagedKn ? await dirMetrics(stagedKn) : null;
  const manifest: BackupManifest = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    createdAt: new Date().toISOString(),
    sourceHost: process.env.HOSTNAME ?? '',
    database: { sha256: await sha256File(dumpPath), bytes: fileBytes(dumpPath) },
    env: { sha256: await sha256File(envPath), bytes: fileBytes(envPath) },
    workspaces: { sha256: ws.sha256, files: ws.files, bytes: Number(ws.bytes) },
    knowledge: kn ? { sha256: kn.sha256, files: kn.files, bytes: Number(kn.bytes) } : null,
  };
  if (o.safetyCopyOf) manifest.safetyCopyOf = o.safetyCopyOf;
  const manPath = join(o.stageDir, 'manifest.json');
  writeFileSync(manPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  chmodSync(manPath, 0o600);
  return { wsFiles: ws.files, wsBytes: ws.bytes, knFiles: kn ? kn.files : 0 };
}

export async function packArchive(
  stage: string,
  tmp: string,
  out: string,
  cfg: BackupConfig,
  label: string,
): Promise<void> {
  const fail = (msg: string): never => {
    rmSync(tmp, { force: true });
    die(msg);
  };
  if (
    !Bun.spawnSync(['tar', '-C', stage, '-czf', tmp, '.'], { stdin: 'ignore', stdout: 'ignore', stderr: 'inherit' })
      .success
  ) {
    fail(`${label} archive creation failed`);
  }
  if (!Bun.spawnSync(['gzip', '-t', tmp], { stdin: 'ignore', stdout: 'ignore', stderr: 'inherit' }).success) {
    fail(`${label} archive integrity check failed`);
  }
  if ((await validateArchive(tmp, cfg)) === null) fail(`${label} archive failed validation`);
  chmodSync(tmp, 0o600);
  renameSync(tmp, out);
}
