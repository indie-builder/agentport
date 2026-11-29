import { createDb } from '@agentport/db';
import { loadTestEnv } from './test-env.js';

const DEFAULT_MAX_AGE_MINUTES = 120;
const EPHEMERAL_REDIS_NAME_RE = /^(?:backend_test|pace_visual)_redis_[0-9a-f]{16}$/;
const EPHEMERAL_CONTAINER_LABEL = 'agentport.test.ephemeral=1';
const TEST_DB_NAME_RE = /^(?:backend_test|e2e_channel|visual|pace_visual)_[a-z0-9_]+$/;
const TEMPLATE_DB_NAME_RE = /^backend_test_tpl_[0-9a-f]+$/;

type CliOptions = {
  dryRun: boolean;
  all: boolean;
  maxAgeMinutes: number;
  help: boolean;
};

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

function parseMaxAgeMinutes(raw: string): number {
  if (raw.trim().length === 0) {
    throw new Error(`无效的 --max-age-minutes 参数: ${JSON.stringify(raw)}（需要 >= 0 的数字）`);
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`无效的 --max-age-minutes 参数: ${raw}（需要 >= 0 的数字）`);
  }
  return parsed;
}

function parseArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = {
    dryRun: false,
    all: false,
    maxAgeMinutes: DEFAULT_MAX_AGE_MINUTES,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg === '--all') {
      options.all = true;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--max-age-minutes') {
      const next = argv[i + 1];
      if (next === undefined) {
        throw new Error('缺少 --max-age-minutes 数值参数');
      }
      options.maxAgeMinutes = parseMaxAgeMinutes(next);
      i += 1;
    } else if (arg.startsWith('--max-age-minutes=')) {
      options.maxAgeMinutes = parseMaxAgeMinutes(arg.slice('--max-age-minutes='.length));
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }

  return options;
}

function runDocker(args: string[]): { ok: boolean; stdout: string; stderr: string } {
  try {
    const result = Bun.spawnSync(['docker', ...args], { stdout: 'pipe', stderr: 'pipe' });
    return {
      ok: result.exitCode === 0,
      stdout: new TextDecoder().decode(result.stdout),
      stderr: new TextDecoder().decode(result.stderr),
    };
  } catch (error) {
    return {
      ok: false,
      stdout: '',
      stderr: error instanceof Error ? error.message : String(error),
    };
  }
}

function firstLine(text: string): string {
  return text.trim().split('\n')[0] ?? '';
}

function hasEphemeralLabel(labelsRaw: string): boolean {
  if (!labelsRaw) return false;
  return labelsRaw.split(',').some((entry) => entry.trim() === EPHEMERAL_CONTAINER_LABEL);
}

function formatAgeMinutes(timestampMs: number, nowMs: number): string {
  const minutes = Math.max(0, Math.round((nowMs - timestampMs) / 60_000));
  return `${minutes}m`;
}

function parseTimestampMs(value: unknown): number | null {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isNaN(ms) ? null : ms;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? null : ms;
  }
  return null;
}

function cleanupDockerContainers(options: CliOptions, nowMs: number): CleanupStats {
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

  const candidates: string[] = [];
  for (const line of listed.stdout.split('\n')) {
    if (!line.trim()) continue;
    const [name = '', , labels = ''] = line.split('\t');
    if (!name) continue;
    if (EPHEMERAL_REDIS_NAME_RE.test(name) || hasEphemeralLabel(labels)) {
      candidates.push(name);
    }
  }

  stats.matched = candidates.length;
  if (candidates.length === 0) return stats;

  const createdByName = new Map<string, number>();
  if (!options.all) {
    const inspected = runDocker(['inspect', '--format', '{{.Name}}\t{{.Created}}', ...candidates]);
    if (inspected.ok) {
      for (const line of inspected.stdout.split('\n')) {
        if (!line.trim()) continue;
        const [rawName = '', createdIso = ''] = line.split('\t');
        const name = rawName.replace(/^\//, '');
        const createdMs = parseTimestampMs(createdIso);
        if (name && createdMs !== null) {
          createdByName.set(name, createdMs);
        }
      }
    }
  }

  const cutoffMs = nowMs - options.maxAgeMinutes * 60_000;
  for (const name of candidates) {
    const createdMs = createdByName.get(name) ?? null;
    if (!options.all) {
      if (createdMs === null) {
        stats.skipped += 1;
        console.info(`[docker] 跳过 ${name}（无法解析创建时间，需使用 --all 强制清理）`);
        continue;
      }
      if (createdMs > cutoffMs) {
        stats.skipped += 1;
        console.info(
          `[docker] 跳过 ${name}（未过期，已存在 ${formatAgeMinutes(createdMs, nowMs)}）`,
        );
        continue;
      }
    }

    const ageLabel = createdMs !== null ? `，已存在 ${formatAgeMinutes(createdMs, nowMs)}` : '';
    if (options.dryRun) {
      stats.removed += 1;
      console.info(`[docker][dry-run] 将删除容器 ${name}${ageLabel}`);
      continue;
    }

    const removed = runDocker(['rm', '-f', name]);
    if (removed.ok) {
      stats.removed += 1;
      console.info(`[docker] 已删除容器 ${name}${ageLabel}`);
    } else {
      stats.failed += 1;
      console.error(`[docker] 删除容器 ${name} 失败: ${firstLine(removed.stderr)}`);
    }
  }

  return stats;
}

type PgDatabaseRow = {
  name: string;
  active_conns: number;
  modified_at: Date | string | null;
};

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
      const detail = error instanceof Error ? firstLine(error.message) : String(error);
      console.info(`[postgres] 跳过数据库清理（PostgreSQL 不可达）: ${detail}`);
      return stats;
    }

    let rows: PgDatabaseRow[];
    let hasModificationTime = true;
    try {
      rows = await admin.client.unsafe<PgDatabaseRow[]>(`
        select
          d.datname as name,
          (select count(*)::int from pg_stat_activity a where a.datname = d.datname) as active_conns,
          (pg_stat_file('base/' || d.oid || '/PG_VERSION', true)).modification as modified_at
        from pg_database d
        where not d.datistemplate
        order by d.datname
      `);
    } catch {
      hasModificationTime = false;
      rows = await admin.client.unsafe<PgDatabaseRow[]>(`
        select
          d.datname as name,
          (select count(*)::int from pg_stat_activity a where a.datname = d.datname) as active_conns,
          null as modified_at
        from pg_database d
        where not d.datistemplate
        order by d.datname
      `);
      console.info(
        '[postgres] 提示: 当前账号无 pg_stat_file 权限，默认模式将跳过无法确认时间的数据库（如需强制清理请传 --all）',
      );
    }

    const candidates = rows.filter((row) => TEST_DB_NAME_RE.test(row.name));
    stats.matched = candidates.length;
    if (candidates.length === 0) return stats;

    const cutoffMs = nowMs - options.maxAgeMinutes * 60_000;
    for (const row of candidates) {
      const activeConns = Number(row.active_conns) || 0;
      const modifiedMs = parseTimestampMs(row.modified_at);
      const isTemplate = TEMPLATE_DB_NAME_RE.test(row.name);

      if (!options.all) {
        if (isTemplate) {
          stats.skipped += 1;
          stats.preservedTemplates += 1;
          console.info(`[postgres] 保留模板库 ${row.name}（传 --all 可一并清理）`);
          continue;
        }
        if (activeConns > 0) {
          stats.skipped += 1;
          console.info(`[postgres] 跳过 ${row.name}（仍有 ${activeConns} 个活跃连接）`);
          continue;
        }
        if (!hasModificationTime || modifiedMs === null) {
          stats.skipped += 1;
          console.info(`[postgres] 跳过 ${row.name}（无法获取创建时间，需使用 --all 强制清理）`);
          continue;
        }
        if (modifiedMs > cutoffMs) {
          stats.skipped += 1;
          console.info(
            `[postgres] 跳过 ${row.name}（未过期，已存在 ${formatAgeMinutes(modifiedMs, nowMs)}）`,
          );
          continue;
        }
      }

      const ageLabel = modifiedMs !== null ? `，已存在 ${formatAgeMinutes(modifiedMs, nowMs)}` : '';
      if (options.dryRun) {
        stats.removed += 1;
        console.info(`[postgres][dry-run] 将删除数据库 ${row.name}${ageLabel}`);
        continue;
      }

      try {
        await admin.client.unsafe(`drop database if exists "${row.name}" with (force)`);
        stats.removed += 1;
        console.info(`[postgres] 已删除数据库 ${row.name}${ageLabel}`);
      } catch (error) {
        stats.failed += 1;
        const detail = error instanceof Error ? firstLine(error.message) : String(error);
        console.error(`[postgres] 删除数据库 ${row.name} 失败: ${detail}`);
      }
    }
  } finally {
    await admin.client.close();
  }

  return stats;
}

async function main(): Promise<void> {
  let options: CliOptions;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }

  if (options.help) {
    console.info(USAGE);
    return;
  }

  const root = Bun.fileURLToPath(new URL('..', import.meta.url));
  const loadedEnv = loadTestEnv(root);
  const nowMs = Date.now();
  const modeLabel = options.dryRun ? '预览模式 (--dry-run)' : '执行模式';
  const scopeLabel = options.all
    ? '全部测试资源 (--all)'
    : `早于 ${options.maxAgeMinutes} 分钟的过期资源`;
  console.info(
    `[cleanup-test-infra] ${modeLabel} | 范围: ${scopeLabel}${loadedEnv ? ` | env: ${loadedEnv}` : ''}`,
  );

  const dockerStats = cleanupDockerContainers(options, nowMs);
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

  if (dockerStats.failed > 0 || pgStats.failed > 0) {
    process.exitCode = 1;
  }
}

await main();
