import { createDb } from '@agentport/db';
import { loadTestEnv } from './test-env.js';

const DEFAULT_MAX_AGE_MINUTES = 120;
const EPHEMERAL_REDIS_NAME_RE = /^(?:backend_test|pace_visual)_redis_[0-9a-f]{16}$/;
const EPHEMERAL_CONTAINER_LABEL = 'agentport.test.ephemeral=1';
const TEST_DB_NAME_RE = /^(?:backend_test|e2e_channel|visual|pace_visual)_[a-z0-9_]+$/;
const TEMPLATE_DB_NAME_RE = /^backend_test_tpl_[0-9a-f]+$/;

type CliOptions = { dryRun: boolean; all: boolean; maxAgeMinutes: number; help: boolean };
type CleanupStats = {
  matched: number;
  removed: number;
  skipped: number;
  failed: number;
  preservedTemplates: number;
};

const USAGE = `用法: bun scripts/cleanup-test-infra.ts [选项]

安全清理过期孤儿测试容器（临时 Redis）与孤儿 PostgreSQL 测试库。

选项:
  --dry-run                仅预览待清理资源，不执行删除
  --all                    忽略过期时间限制，强制清理全部匹配测试资源（含模板库与活跃连接）
  --max-age-minutes <n>    清理早于 <n> 分钟的资源（默认 ${DEFAULT_MAX_AGE_MINUTES}）
  -h, --help               显示帮助信息
`;

function parseArgs(argv: readonly string[]): CliOptions {
  const opts: CliOptions = {
    dryRun: false,
    all: false,
    maxAgeMinutes: DEFAULT_MAX_AGE_MINUTES,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--all') opts.all = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--max-age-minutes' || arg.startsWith('--max-age-minutes=')) {
      const raw = arg === '--max-age-minutes' ? argv[++i] : arg.slice(18);
      if (raw === undefined) throw new Error('缺少 --max-age-minutes 数值参数');
      const n = raw.trim() ? Number(raw) : Number.NaN;
      if (!Number.isFinite(n) || n < 0) {
        throw new Error(
          `无效的 --max-age-minutes 参数: ${raw.trim() ? raw : JSON.stringify(raw)}（需要 >= 0 的数字）`,
        );
      }
      opts.maxAgeMinutes = n;
    } else throw new Error(`未知参数: ${arg}`);
  }
  return opts;
}

const firstLine = (t: string) => t.trim().split('\n')[0] ?? '';
const ageSuffix = (tsMs: number | null, nowMs: number) =>
  tsMs !== null ? `，已存在 ${Math.max(0, Math.round((nowMs - tsMs) / 60_000))}m` : '';
const parseTsMs = (v: unknown): number | null => {
  const ms =
    v instanceof Date
      ? v.getTime()
      : typeof v === 'string' && v.trim()
        ? Date.parse(v)
        : Number.NaN;
  return Number.isNaN(ms) ? null : ms;
};

function runDocker(args: string[]) {
  try {
    const res = Bun.spawnSync(['docker', ...args], { stdout: 'pipe', stderr: 'pipe' });
    return {
      ok: res.exitCode === 0,
      stdout: new TextDecoder().decode(res.stdout),
      stderr: new TextDecoder().decode(res.stderr),
    };
  } catch (error) {
    return {
      ok: false,
      stdout: '',
      stderr: error instanceof Error ? error.message : String(error),
    };
  }
}

async function applyRemove(
  tag: 'docker' | 'postgres',
  noun: '容器' | '数据库',
  name: string,
  age: string,
  dryRun: boolean,
  stats: CleanupStats,
  removeFn: () => Promise<string | null>,
) {
  if (dryRun) {
    stats.removed += 1;
    console.info(`[${tag}][dry-run] 将删除${noun} ${name}${age}`);
    return;
  }
  const err = await removeFn();
  if (!err) {
    stats.removed += 1;
    console.info(`[${tag}] 已删除${noun} ${name}${age}`);
  } else {
    stats.failed += 1;
    console.error(`[${tag}] 删除${noun} ${name} 失败: ${err}`);
  }
}

async function cleanupDockerContainers(options: CliOptions, nowMs: number): Promise<CleanupStats> {
  const stats: CleanupStats = {
    matched: 0,
    removed: 0,
    skipped: 0,
    failed: 0,
    preservedTemplates: 0,
  };
  const listed = runDocker(['ps', '-a', '--format', '{{.Names}}\t{{.CreatedAt}}\t{{.Labels}}']);
  if (!listed.ok) {
    console.info(
      `[docker] 跳过容器清理（Docker 不可用）: ${firstLine(listed.stderr) || 'unknown error'}`,
    );
    return stats;
  }
  const candidates = listed.stdout
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => l.split('\t'))
    .filter(
      ([name = '', , labels = '']) =>
        name &&
        (EPHEMERAL_REDIS_NAME_RE.test(name) ||
          labels.split(',').some((e) => e.trim() === EPHEMERAL_CONTAINER_LABEL)),
    )
    .map(([name = '']) => name);
  stats.matched = candidates.length;
  if (!candidates.length) return stats;

  const createdByName = new Map<string, number>();
  if (!options.all) {
    const inspected = runDocker(['inspect', '--format', '{{.Name}}\t{{.Created}}', ...candidates]);
    if (inspected.ok) {
      for (const line of inspected.stdout.split('\n')) {
        const [rawName = '', createdIso = ''] = line.split('\t');
        const ms = parseTsMs(createdIso);
        if (rawName && ms !== null) createdByName.set(rawName.replace(/^\//, ''), ms);
      }
    }
  }

  const cutoffMs = nowMs - options.maxAgeMinutes * 60_000;
  for (const name of candidates) {
    const createdMs = createdByName.get(name) ?? null;
    if (!options.all && (createdMs === null || createdMs > cutoffMs)) {
      stats.skipped += 1;
      console.info(
        createdMs === null
          ? `[docker] 跳过 ${name}（无法解析创建时间，需使用 --all 强制清理）`
          : `[docker] 跳过 ${name}（未过期${ageSuffix(createdMs, nowMs)}）`,
      );
      continue;
    }
    await applyRemove(
      'docker',
      '容器',
      name,
      ageSuffix(createdMs, nowMs),
      options.dryRun,
      stats,
      async () => {
        const r = runDocker(['rm', '-f', name]);
        return r.ok ? null : firstLine(r.stderr);
      },
    );
  }
  return stats;
}

type PgRow = { name: string; active_conns: number; modified_at: Date | string | null };

async function cleanupPostgresDatabases(options: CliOptions, nowMs: number): Promise<CleanupStats> {
  const stats: CleanupStats = {
    matched: 0,
    removed: 0,
    skipped: 0,
    failed: 0,
    preservedTemplates: 0,
  };
  const adminUrl = process.env.DATABASE_URL?.trim();
  if (!adminUrl) {
    console.info('[postgres] 跳过数据库清理（未配置 DATABASE_URL）');
    return stats;
  }
  const admin = createDb(adminUrl, { max: 1 });
  try {
    try {
      await admin.client.unsafe('select 1');
    } catch (error) {
      console.info(
        `[postgres] 跳过数据库清理（PostgreSQL 不可达）: ${error instanceof Error ? firstLine(error.message) : String(error)}`,
      );
      return stats;
    }
    const queryRows = (withStat: boolean) =>
      admin.client.unsafe<PgRow[]>(
        `select d.datname as name, (select count(*)::int from pg_stat_activity a where a.datname = d.datname) as active_conns, ${
          withStat ? "(pg_stat_file('base/' || d.oid || '/PG_VERSION', true)).modification" : 'null'
        } as modified_at from pg_database d where not d.datistemplate order by d.datname`,
      );
    let rows: PgRow[];
    let hasModTime = true;
    try {
      rows = await queryRows(true);
    } catch {
      hasModTime = false;
      rows = await queryRows(false);
      console.info(
        '[postgres] 提示: 当前账号无 pg_stat_file 权限，默认模式将跳过无法确认时间的数据库（如需强制清理请传 --all）',
      );
    }

    const candidates = rows.filter((r) => TEST_DB_NAME_RE.test(r.name));
    stats.matched = candidates.length;
    const cutoffMs = nowMs - options.maxAgeMinutes * 60_000;
    for (const row of candidates) {
      const activeConns = Number(row.active_conns) || 0;
      const modifiedMs = parseTsMs(row.modified_at);
      if (!options.all) {
        if (TEMPLATE_DB_NAME_RE.test(row.name)) {
          stats.skipped += 1;
          stats.preservedTemplates += 1;
          console.info(`[postgres] 保留模板库 ${row.name}（传 --all 可一并清理）`);
          continue;
        }
        const reason =
          activeConns > 0
            ? `仍有 ${activeConns} 个活跃连接`
            : !hasModTime || modifiedMs === null
              ? '无法获取创建时间，需使用 --all 强制清理'
              : modifiedMs > cutoffMs
                ? `未过期${ageSuffix(modifiedMs, nowMs)}`
                : null;
        if (reason) {
          stats.skipped += 1;
          console.info(`[postgres] 跳过 ${row.name}（${reason}）`);
          continue;
        }
      }
      await applyRemove(
        'postgres',
        '数据库',
        row.name,
        ageSuffix(modifiedMs, nowMs),
        options.dryRun,
        stats,
        async () => {
          try {
            await admin.client.unsafe(`drop database if exists "${row.name}" with (force)`);
            return null;
          } catch (error) {
            return error instanceof Error ? firstLine(error.message) : String(error);
          }
        },
      );
    }
  } finally {
    await admin.client.close();
  }
  return stats;
}

let options: CliOptions;
try {
  options = parseArgs(process.argv.slice(2));
} catch (error) {
  console.error(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
  process.exit(1);
}
if (options.help) {
  console.info(USAGE);
  process.exit(0);
}
const loadedEnv = loadTestEnv(Bun.fileURLToPath(new URL('..', import.meta.url)));
const nowMs = Date.now();
console.info(
  `[cleanup-test-infra] ${options.dryRun ? '预览模式 (--dry-run)' : '执行模式'} | 范围: ${options.all ? '全部测试资源 (--all)' : `早于 ${options.maxAgeMinutes} 分钟的过期资源`}${loadedEnv ? ` | env: ${loadedEnv}` : ''}`,
);

const dockerStats = await cleanupDockerContainers(options, nowMs);
const pgStats = await cleanupPostgresDatabases(options, nowMs);
const action = options.dryRun ? '待清理' : '已清理';
console.info(
  `[cleanup-test-infra] 汇总: 容器匹配 ${dockerStats.matched}（${action} ${dockerStats.removed}，跳过 ${dockerStats.skipped}，失败 ${dockerStats.failed}）| 数据库匹配 ${pgStats.matched}（${action} ${pgStats.removed}，跳过 ${pgStats.skipped}，失败 ${pgStats.failed}）`,
);
if (pgStats.preservedTemplates > 0 && !options.all) {
  console.info(
    `[cleanup-test-infra] 提示: 已保留 ${pgStats.preservedTemplates} 个模板缓存库 (backend_test_tpl_*) 以加速后续测试；如需一并清理请追加 --all。`,
  );
}
if (dockerStats.failed > 0 || pgStats.failed > 0) process.exitCode = 1;
