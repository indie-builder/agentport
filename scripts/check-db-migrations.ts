import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { join, relative, resolve } from 'node:path';

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
const listSqlFiles = (dir: string) =>
  existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.endsWith('.sql'))
        .map((e) => e.name)
        .sort()
    : [];

function readJournalJson(path: string): { entries?: unknown; error?: string } {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    return isPlainObject(raw)
      ? { entries: raw.entries }
      : { error: `[db-migrations] _journal.json 格式无效: ${path}` };
  } catch (err) {
    return {
      error: `[db-migrations] 无法解析 _journal.json (${path}): ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function validateJournal(migrationsDir: string) {
  const journalPath = join(migrationsDir, 'meta', '_journal.json');
  if (!existsSync(journalPath))
    return { errors: [`[db-migrations] 缺少迁移索引文件: ${journalPath}`], count: 0 };
  const parsed = readJournalJson(journalPath);
  if (parsed.error) return { errors: [parsed.error], count: 0 };
  const entries = parsed.entries;
  if (!Array.isArray(entries) || !entries.length) {
    return {
      errors: [`[db-migrations] _journal.json 的 entries 必须为非空数组: ${journalPath}`],
      count: 0,
    };
  }

  const errors: string[] = [];
  const seenTags = new Set<string>();
  entries.forEach((entry, i) => {
    if (!isPlainObject(entry)) {
      errors.push(`[db-migrations] _journal.json 第 ${i} 项格式无效`);
      return;
    }
    if (entry.idx !== i)
      errors.push(
        `[db-migrations] _journal.json 条目 idx 不连续：期望 ${i}，实际为 ${String(entry.idx)} (tag=${String(entry.tag)})`,
      );
    if (typeof entry.tag !== 'string' || !entry.tag) {
      errors.push(`[db-migrations] _journal.json 第 ${i} 项缺少有效的 tag`);
      return;
    }
    if (seenTags.has(entry.tag)) {
      errors.push(`[db-migrations] _journal.json 存在重复 tag: ${entry.tag}`);
      return;
    }
    seenTags.add(entry.tag);
    const sqlPath = join(migrationsDir, `${entry.tag}.sql`);
    if (!existsSync(sqlPath) || !statSync(sqlPath).isFile())
      errors.push(`[db-migrations] 迁移 ${entry.tag} 缺少对应 SQL 文件: ${sqlPath}`);
    else if (!readFileSync(sqlPath, 'utf8').trim())
      errors.push(`[db-migrations] 迁移 SQL 文件为空: ${sqlPath}`);
  });
  for (const name of listSqlFiles(migrationsDir)) {
    if (!seenTags.has(name.slice(0, -4)))
      errors.push(
        `[db-migrations] 发现未注册到 _journal.json 的孤立 SQL 文件: ${join(migrationsDir, name)}`,
      );
  }
  return { errors, count: entries.length };
}

const fmtOut = (stdout: Uint8Array, stderr: Uint8Array) =>
  [Buffer.from(stderr).toString('utf8').trim(), Buffer.from(stdout).toString('utf8').trim()]
    .filter(Boolean)
    .join('\n');

const drizzleBin = (root: string) => {
  const pkgBin = join(root, 'packages', 'db', 'node_modules', '.bin', 'drizzle-kit');
  return existsSync(pkgBin) ? pkgBin : join(root, 'node_modules', '.bin', 'drizzle-kit');
};

function runDrizzleCheck(root: string): string | null {
  const bin = drizzleBin(root);
  if (!existsSync(bin)) return `[db-migrations] 找不到 drizzle-kit 可执行文件: ${bin}`;
  const res = Bun.spawnSync([bin, 'check'], {
    cwd: join(root, 'packages', 'db'),
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const stderr = Buffer.from(res.stderr).toString('utf8').trim();
  return !res.success || stderr.length > 0
    ? `[db-migrations] drizzle-kit check 失败：${fmtOut(res.stdout, res.stderr) || `exit ${res.exitCode ?? 1}`}`
    : null;
}

function runDrizzleDriftCheck(
  root: string,
  migrationsDir: string,
  expectedCount: number,
  tmpDir: string,
): string | null {
  if (
    !existsSync(join(root, 'packages', 'shared', 'dist', 'index.js')) ||
    !existsSync(join(root, 'packages', 'core', 'dist', 'index.js'))
  ) {
    return '[db-migrations] 缺少 workspace dist 产物，请先运行 bun run typecheck:backend 后再执行 bun run lint:db';
  }
  const pkgDbDir = join(root, 'packages', 'db');
  const bin = drizzleBin(root);
  if (!existsSync(bin)) return `[db-migrations] 找不到 drizzle-kit 可执行文件: ${bin}`;

  mkdirSync(tmpDir, { recursive: true });
  const scratch = mkdtempSync(join(tmpDir, 'db-drift-'));
  try {
    const tmpMigrations = join(scratch, 'migrations');
    cpSync(migrationsDir, tmpMigrations, { recursive: true });
    const outRel = relative(pkgDbDir, tmpMigrations).replaceAll('\\', '/');
    const res = Bun.spawnSync(
      [
        bin,
        'generate',
        '--dialect',
        'postgresql',
        '--schema',
        './src/schema.ts',
        '--out',
        outRel,
        '--name',
        '__ci_drift_probe__',
      ],
      {
        cwd: pkgDbDir,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    const stdout = Buffer.from(res.stdout).toString('utf8');
    const stderr = Buffer.from(res.stderr).toString('utf8');
    if (!res.success) {
      return `[db-migrations] drizzle-kit generate 离线漂移检测失败（可能存在待确认的列/表重命名或 schema 错误），请运行 bun run db:generate 核对：\n${fmtOut(res.stdout, res.stderr) || `exit ${res.exitCode ?? 1}`}`;
    }
    const origSql = new Set(listSqlFiles(migrationsDir));
    const genSql = listSqlFiles(tmpMigrations).filter((n) => !origSql.has(n));
    const tmpEntries = readJournalJson(join(tmpMigrations, 'meta', '_journal.json')).entries;
    if (
      genSql.length > 0 ||
      (Array.isArray(tmpEntries) ? tmpEntries.length : expectedCount) > expectedCount
    ) {
      const preview = genSql[0]
        ? `：\n${readFileSync(join(tmpMigrations, genSql[0]), 'utf8').split('\n').slice(0, 25).join('\n')}`
        : '';
      return `[db-migrations] packages/db/src/schema.ts 与 packages/db/migrations/ 存在未生成迁移的漂移，请运行 bun run db:generate${preview}`;
    }
    if (stderr.trim().length > 0 || !stdout.includes('No schema changes, nothing to migrate')) {
      return `[db-migrations] drizzle-kit generate 离线漂移检测未确认零变更（可能存在交互式重命名提示或加载错误），请运行 bun run db:generate 核对：\n${stderr.trim() || stdout.trim()}`;
    }
    return null;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function parseArgs(argv: string[]) {
  let root = resolve(import.meta.dir, '..');
  let staticOnly = false;
  let tmpDir: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--static-only') staticOnly = true;
    else if (arg === '--root' || arg?.startsWith('--root=')) {
      const val = arg === '--root' ? argv[++i] : arg.slice(7);
      if (!val) throw new Error('[db-migrations] --root 需要提供目录路径');
      root = resolve(val);
    } else if (arg === '--tmp-dir' || arg?.startsWith('--tmp-dir=')) {
      const val = arg === '--tmp-dir' ? argv[++i] : arg.slice(10);
      if (!val) throw new Error('[db-migrations] --tmp-dir 需要提供目录路径');
      tmpDir = resolve(val);
    } else throw new Error(`[db-migrations] 未知参数: ${arg ?? ''}`);
  }
  return { root, staticOnly, tmpDir: tmpDir ?? join(root, 'tmp') };
}

if (import.meta.main) {
  try {
    const { root, staticOnly, tmpDir } = parseArgs(process.argv.slice(2));
    const migrationsDir = join(root, 'packages', 'db', 'migrations');
    const journal = validateJournal(migrationsDir);
    if (journal.errors.length > 0) {
      console.error(journal.errors.join('\n'));
      process.exit(1);
    }
    if (staticOnly) {
      console.log(`db migrations OK (${journal.count} migrations, static)`);
    } else {
      const err =
        runDrizzleCheck(root) ?? runDrizzleDriftCheck(root, migrationsDir, journal.count, tmpDir);
      if (err) {
        console.error(err);
        process.exit(1);
      }
      console.log(
        `db migrations OK (${journal.count} migrations, snapshots valid, 0 schema drift)`,
      );
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(msg.startsWith('[db-migrations]') ? msg : `[db-migrations] ${msg}`);
    process.exit(1);
  }
}
