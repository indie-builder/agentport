import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

import {
  BACKUP_FORMAT,
  die,
  fileBytes,
  formatStorageTarget,
  loadDbUrl,
  log,
  MAX_ENV_BYTES,
  nowTs,
  packArchive,
  pgClientBackends,
  type PgState,
  readBackupConfig,
  resolveKnowledge,
  resolveWorkspaces,
  stageBackup,
} from './backup-lib.js';

const ROOT = dirname(import.meta.dir);
const cfg = readBackupConfig(ROOT);
const { envSource, databaseUrl } = loadDbUrl(cfg, true);

const envBytes = fileBytes(envSource);
if (envBytes <= 0 || envBytes > MAX_ENV_BYTES) {
  die(`env file size out of range (1..${MAX_ENV_BYTES}): ${envSource}`);
}

mkdirSync(cfg.backupDir, { recursive: true, mode: 0o700 });
chmodSync(cfg.backupDir, 0o700);
const workspaces = resolveWorkspaces(ROOT);
const knowledge = resolveKnowledge(ROOT, cfg);

const stage = mkdtempSync(join(cfg.backupDir, '.staging.'));
let tmpArchive = '';
process.once('exit', () => {
  rmSync(stage, { recursive: true, force: true });
  if (tmpArchive) rmSync(tmpArchive, { force: true });
});

log(`workspaces: ${formatStorageTarget(workspaces, cfg.workspacesContainerDir)}`);
log(`knowledge: ${formatStorageTarget(knowledge, cfg.knowledgeContainerDir)}`);

const pgState: PgState = { client: cfg.pgClient };
const others = pgClientBackends(ROOT, pgState, databaseUrl);
if (others === null) die('cannot query database; check DATABASE_URL and the postgres service');
if (others && others !== '0') {
  log(`warning: ${others} other database client(s) connected. Stop api/worker for a fully aligned backup.`);
}

const staged = await stageBackup({
  root: ROOT,
  cfg,
  pgState,
  databaseUrl,
  stageDir: stage,
  envSource,
  envMissing: false,
  workspaces,
  knowledge,
  requireWorkspaces: true,
  includeKnowledge: true,
  safetyCopyOf: '',
  label: 'backup',
});
log(
  staged.knFiles > 0
    ? `knowledge: ${staged.knFiles} files archived`
    : 'knowledge: no files, manifest records knowledge: null',
);

const ts = nowTs();
const out = join(cfg.backupDir, `${ts}.tar.gz`);
tmpArchive = join(cfg.backupDir, `.tmp-${ts}.tar.gz`);
await packArchive(stage, tmpArchive, out, cfg, 'backup');
tmpArchive = '';

const knSuffix = staged.knFiles > 0 ? `, knowledge ${staged.knFiles} files` : '';
log(
  `backup written: ${out} (${fileBytes(out)} bytes, database ${fileBytes(join(stage, 'database.dump'))} bytes, workspaces ${staged.wsFiles} files / ${staged.wsBytes} bytes${knSuffix})`,
);

const backups = readdirSync(cfg.backupDir)
  .filter((name) => name.endsWith('.tar.gz') && !name.startsWith('pre-restore-') && !name.startsWith('.'))
  .map((name) => {
    const path = join(cfg.backupDir, name);
    return { path, mtimeMs: statSync(path).mtimeMs };
  })
  .sort((a, b) => b.mtimeMs - a.mtimeMs);
for (const old of backups.slice(cfg.backupKeep)) {
  rmSync(old.path, { force: true });
}

if (process.env.RESTIC_REPOSITORY) {
  if (!Bun.which('restic')) {
    die(`RESTIC_REPOSITORY is set but restic is not installed; local backup kept at ${out}`);
  }
  log(`restic: backing up ${out}`);
  const runRestic = (args: string[], errMsg: string): void => {
    const res = Bun.spawnSync(['restic', ...args], { stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' });
    if (!res.success) die(`${errMsg}; local backup kept at ${out}`);
  };
  runRestic(['backup', '--tag', BACKUP_FORMAT, out], 'restic backup failed');
  runRestic(
    ['forget', '--tag', BACKUP_FORMAT, '--group-by', 'host', '--keep-last', String(cfg.resticKeep), '--prune'],
    'restic retention failed',
  );
  runRestic(['check'], 'restic check failed');
  log('restic: uploaded, retention applied, repository check passed');
}

console.log(`BACKUP OK ${out}`);
