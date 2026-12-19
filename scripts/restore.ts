import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import {
  compose,
  composeAvailable,
  die,
  envValFromFile,
  installSecretFile,
  isDir,
  knowledgeSwap,
  loadDbUrl,
  log,
  nowTs,
  packArchive,
  pgClientBackends,
  pgRunAsync,
  type PgState,
  readBackupConfig,
  resolveKnowledge,
  resolveWorkspaces,
  stageBackup,
  type StorageTarget,
  validateArchive,
  verifyTree,
  wsSwap,
} from './backup-lib.js';

const ROOT = dirname(import.meta.dir);
const USAGE = 'usage: bun run restore <backup.tar.gz> [--target-workspaces <dir>] [--target-knowledge <dir>]';

function isReadable(path: string): boolean {
  try {
    accessSync(path, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

function prepEmptyTarget(flag: string, dir: string): string {
  const st = lstatSync(dir, { throwIfNoEntry: false });
  if (st && !st.isDirectory()) die(`${flag} is not a directory: ${dir}`);
  if (st && readdirSync(dir).length > 0) {
    die(`${flag} must be empty for a side-by-side verification restore: ${dir}`);
  }
  mkdirSync(dir, { recursive: true });
  return resolve(dir);
}

let rawArchive = '';
let targetWs = '';
let targetKn = '';
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i] ?? '';
  if (arg === '--target-workspaces') {
    const next = args[++i];
    if (!next) die('--target-workspaces needs a directory');
    targetWs = next;
  } else if (arg === '--target-knowledge') {
    const next = args[++i];
    if (!next) die('--target-knowledge needs a directory');
    targetKn = next;
  } else if (arg === '-h' || arg === '--help') {
    process.stderr.write(`${USAGE}\n`);
    process.exit(0);
  } else {
    if (rawArchive) die(`unexpected argument: ${arg}`);
    rawArchive = arg;
  }
}
if (!rawArchive) die(USAGE);

const archive = resolve(rawArchive);
const cfg = readBackupConfig(ROOT);
const { envSource, databaseUrl } = loadDbUrl(cfg, false);

log(`validating ${archive}`);
const manifest = await validateArchive(archive, cfg);
if (!manifest) die('restore aborted: archive rejected, nothing changed');

const work = mkdtempSync(join(tmpdir(), 'restore.'));
let safetyStage = '';
process.once('exit', () => {
  rmSync(work, { recursive: true, force: true });
  if (safetyStage) rmSync(safetyStage, { recursive: true, force: true });
});

const blocks = String(Math.floor(cfg.maxRestoreBytes / 512));
const extracted = Bun.spawnSync(
  ['sh', '-c', 'ulimit -f "$1" 2>/dev/null || true; tar -xzf "$2" -C "$3"', '_', blocks, archive, work],
  { stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' },
);
if (!extracted.success) die('extract failed; nothing changed');
if (!(await verifyTree(work, manifest)))
  die('restore aborted: archive content does not match manifest, nothing changed');

const pgState: PgState = { client: cfg.pgClient };
const others = pgClientBackends(ROOT, pgState, databaseUrl);
if (others === null) die('cannot query database; check DATABASE_URL and the postgres service');

let runningCount = 0;
if (process.env.RUNNING) {
  runningCount = Number.parseInt(process.env.RUNNING, 10);
  if (Number.isNaN(runningCount)) die(`invalid RUNNING value: ${process.env.RUNNING}`);
} else if (composeAvailable(ROOT)) {
  const ps = compose(ROOT, ['ps', '--status', 'running', '-q', 'api', 'worker'], { stdout: 'pipe', stderr: 'ignore' });
  if (ps.success) runningCount = ps.stdout.split(/\r?\n/).filter(Boolean).length;
}
if (runningCount !== 0) die('api/worker are running; stop them first: docker compose stop api worker');
if (others && others !== '0') {
  log(`warning: ${others} other database client(s) are connected; restore expects api/worker to be stopped.`);
}

let workspaces: StorageTarget;
if (targetWs) {
  workspaces = { mode: 'host', path: prepEmptyTarget('--target-workspaces', targetWs) };
} else {
  workspaces = resolveWorkspaces(ROOT, true);
  if (workspaces.mode === 'host') mkdirSync(workspaces.path, { recursive: true });
}

const knowledge = resolveKnowledge(ROOT, cfg);
let knTarget = '';
let knSwapTarget: StorageTarget = knowledge;
if (targetKn) {
  knTarget = prepEmptyTarget('--target-knowledge', targetKn);
  knSwapTarget = { mode: 'host', path: knTarget };
} else if (targetWs) {
  log('knowledge not restored (--target-workspaces verification run); set --target-knowledge to write it');
} else if (knowledge.mode === 'host') {
  knTarget = knowledge.path;
  if (isDir(knTarget) && readdirSync(knTarget).length > 0) {
    log(`warning: knowledge dir ${knTarget} is not empty; its files will be replaced`);
  }
} else {
  knTarget = cfg.knowledgeContainerDir;
}

const envStat = statSync(envSource, { throwIfNoEntry: false });
const envMissing = !envStat;
if (envStat && (!envStat.isFile() || envStat.size === 0 || !isReadable(envSource))) {
  die(`config is empty or unreadable for the pre-restore safety copy: ${envSource} (set BACKUP_ENV_FILE)`);
}

const stamp = nowTs();
const safety = join(cfg.backupDir, `pre-restore-${stamp}.tar.gz`);
mkdirSync(cfg.backupDir, { recursive: true, mode: 0o700 });
chmodSync(cfg.backupDir, 0o700);
log(`writing pre-restore safety copy: ${safety}`);
safetyStage = mkdtempSync(join(cfg.backupDir, '.safety.'));
await stageBackup({
  root: ROOT,
  cfg,
  pgState,
  databaseUrl,
  stageDir: safetyStage,
  envSource,
  envMissing,
  workspaces,
  knowledge,
  requireWorkspaces: false,
  includeKnowledge: targetWs === '',
  safetyCopyOf: archive,
  label: 'pre-restore',
});
await packArchive(safetyStage, `${safety}.tmp`, safety, cfg, 'pre-restore safety copy');
rmSync(safetyStage, { recursive: true, force: true });
safetyStage = '';
log(`safety copy: ${safety}`);

const dumpPath = join(work, 'database.dump');
if (!(await pgRunAsync(ROOT, pgState, 'pg_restore', ['--list'], { stdinPath: dumpPath, stdoutIgnore: true }))) {
  die('backup database image is unreadable; database unchanged');
}
log('restoring database');
const restoredDb = await pgRunAsync(
  ROOT,
  pgState,
  'pg_restore',
  [
    '--clean',
    '--if-exists',
    '--no-owner',
    '--no-privileges',
    '--single-transaction',
    '--exit-on-error',
    `--dbname=${databaseUrl}`,
  ],
  { stdinPath: dumpPath },
);
if (!restoredDb) die(`database restore failed and was rolled back. safety copy: ${safety}`);

const archiveEnvPath = join(work, 'env');
const archiveDbUrl = envValFromFile(archiveEnvPath, 'DATABASE_URL');
if (archiveDbUrl && archiveDbUrl !== databaseUrl) {
  log("note: backup's .env points at a different DATABASE_URL than restored target");
}
if (targetWs && !process.env.RESTORE_ENV_TARGET) {
  log('config not restored (--target-workspaces verification run); set RESTORE_ENV_TARGET to write it');
} else {
  const envTarget = process.env.RESTORE_ENV_TARGET || envSource;
  if (existsSync(envTarget)) {
    const savedEnv = join(cfg.backupDir, `pre-restore-${stamp}.env`);
    installSecretFile(envTarget, savedEnv);
    log(`previous config saved: ${savedEnv}`);
  }
  installSecretFile(archiveEnvPath, envTarget);
  log(`config restored: ${envTarget}`);
}

log(`restoring workspaces (${workspaces.mode})`);
if (!wsSwap(ROOT, cfg, workspaces, join(work, 'workspaces'))) die(`workspace restore failed; copy from ${safety}`);
const workKn = join(work, 'knowledge');
if (!knTarget) {
  log('knowledge not restored (side-by-side run without --target-knowledge)');
} else if (isDir(workKn)) {
  log(`restoring knowledge (${knTarget})`);
  if (!knowledgeSwap(ROOT, cfg, knSwapTarget, workKn, knTarget)) die(`knowledge restore failed; copy from ${safety}`);
} else {
  log(`backup has no knowledge/; leaving ${knTarget} unchanged`);
}

log('applying migrations');
const dbHostIsCompose = /@postgres[:/]/.test(databaseUrl);
if (pgState.client === 'container' || (composeAvailable(ROOT) && pgState.client === 'auto' && dbHostIsCompose)) {
  const mig = compose(ROOT, ['run', '--rm', '--no-deps', '-T', 'api', 'bun', 'packages/db/scripts/migrate.ts'], {
    stdout: 'inherit',
    stderr: 'inherit',
  });
  if (!mig.success) {
    die(
      `migrations failed; re-run 'docker compose run --rm --no-deps api bun packages/db/scripts/migrate.ts'. safety copy: ${safety}`,
    );
  }
} else {
  const mig = Bun.spawnSync(['bun', 'run', '--cwd', ROOT, 'db:migrate'], {
    stdin: 'ignore',
    stdout: 'inherit',
    stderr: 'inherit',
    env: { ...process.env, DATABASE_URL: databaseUrl },
  });
  if (!mig.success) die(`migrations failed; re-run 'bun run db:migrate'. safety copy: ${safety}`);
}

console.log(`RESTORE OK ${archive}`);
