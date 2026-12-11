import { fail, type ParsedWrenMdl, type WrenSqlExample } from '@agentport/core';
import { assertServerEndpoint } from '@agentport/core/net-guard';
import type { DataDomainDatasource } from '@agentport/shared';
import { z } from 'zod';

const WREN_RESULT_MAX_BYTES = 64 * 1024;
const [str, bool] = [z.string(), z.boolean()];
const wrenErrSchema = z.object({
  ok: z.literal(false),
  error: str,
  code: str.optional(),
  phase: str.nullable().optional(),
});
const wrenRes = <T extends z.ZodRawShape>(shape: T) =>
  z.discriminatedUnion('ok', [z.object({ ok: z.literal(true), ...shape }), wrenErrSchema]);
const queryOkFields = {
  columns: z.array(str).max(200),
  rows: z.array(z.array(z.json())).max(10_000),
  rowCount: z.number().int().min(0).max(10_000),
  truncated: bool,
};
export const wrenMdlSchema = wrenRes({
  projectFiles: z.record(str, str),
  mdlManifest: str,
  log: str,
  logTruncated: bool,
});
export const wrenDryPlanSchema = wrenRes({ dialectSql: str });
export const wrenQuerySchema = wrenRes(queryOkFields);
export const wrenQueryCubeSqlSchema = wrenRes({ sql: str });
export const wrenQueryCubeSchema = wrenRes({ sql: str, ...queryOkFields });
export const wrenListFunctionsSchema = wrenRes({ functions: z.array(z.json()) });
export type WrenNetOptions = { nodeEnv: string | undefined; allowlist: string };

const PG_PARAMS = new Set(['sslmode', 'connect_timeout', 'application_name']);
const assertAuthority = (host: string, port: string, netOpts: WrenNetOptions) => {
  const bare = host.trim().replace(/^\[|\]$/g, '');
  return assertServerEndpoint(`http://${bare.includes(':') ? `[${bare}]` : bare}:${port}`, {
    ...netOpts,
    allowDevLocal: true,
  });
};
async function assertPgUrl(rawUrl: string, netOpts: WrenNetOptions): Promise<void> {
  const parsed = URL.parse(rawUrl.trim()) ?? fail('INVALID_INPUT', 'Postgres 连接 URL 格式不合法');
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:')
    fail('INVALID_INPUT', 'Postgres 连接 URL 必须以 postgres:// 或 postgresql:// 开头');
  if (!parsed.hostname) fail('INVALID_INPUT', 'Postgres 连接 URL 缺少主机名');
  for (const key of parsed.searchParams.keys())
    if (!PG_PARAMS.has(key)) fail('INVALID_INPUT', `Postgres 连接 URL 包含不支持的查询参数：${key}`);
  await assertAuthority(parsed.hostname, parsed.port || '5432', netOpts);
}
export async function assertConnectionSafety(
  ds: DataDomainDatasource,
  conn: Record<string, string>,
  netOpts: WrenNetOptions,
): Promise<void> {
  if (ds === 'duckdb') {
    if (!conn.url?.trim()) fail('INVALID_INPUT', 'DuckDB 连接配置必须包含非空 url');
    for (const k of ['url', 'source', 'path'] as const) {
      const v = conn[k];
      if (v === undefined) continue;
      if (v.includes('\0')) fail('INVALID_INPUT', 'DuckDB 文件路径不能包含空字节');
      if (v.replaceAll('\\', '/').split('/').includes('..'))
        fail('INVALID_INPUT', 'DuckDB 文件路径不允许包含 .. 目录穿越');
    }
    return;
  }
  let hasEndpoint = false;
  const host = conn.host?.trim() ?? '';
  for (const k of ['connection_url', 'connectionUrl', ...(Object.hasOwn(conn, 'dsn') && !host ? ['dsn'] : [])]) {
    if (!Object.hasOwn(conn, k)) continue;
    const raw = conn[k]?.trim() ?? '';
    if (!raw) fail('INVALID_INPUT', `Postgres ${k} 不能为空`);
    await assertPgUrl(raw, netOpts);
    hasEndpoint = true;
  }
  if (host) {
    const port = conn.port?.trim() || '5432';
    const n = Number(port);
    if (!/^\d+$/.test(port) || n < 1 || n > 65535) fail('INVALID_INPUT', 'Postgres 端口必须是 1 到 65535 之间的整数');
    await assertAuthority(host, port, netOpts);
    hasEndpoint = true;
  }
  if (!hasEndpoint) fail('INVALID_INPUT', 'Postgres 连接配置必须包含 host 或 connection_url');
}

export type WrenCallResult<T> = { kind: 'ok'; data: T } | { kind: 'unavailable'; error: string };
export async function callWren<S extends z.ZodType>(
  baseUrl: string,
  path: string,
  label: string,
  timeoutMs: number,
  body: Record<string, unknown>,
  schema: S,
  signal?: AbortSignal,
): Promise<WrenCallResult<z.infer<S>>> {
  if (!baseUrl) return { kind: 'unavailable', error: `${label}服务未配置（WREN_RUNTIME_URL）` };
  const timeout = AbortSignal.timeout(timeoutMs);
  let raw: unknown;
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (res.status >= 500) return { kind: 'unavailable', error: `${label}服务不可用，请稍后重试` };
    raw = await res.json();
  } catch (err) {
    if (signal?.aborted) throw err;
    return { kind: 'unavailable', error: `${label}服务不可用，请稍后重试` };
  }
  const parsed = schema.safeParse(raw);
  return parsed.success ? { kind: 'ok', data: parsed.data } : { kind: 'unavailable', error: `${label}服务响应异常` };
}

export function formatWrenToolError(err: {
  error: string;
  code?: string | undefined;
  phase?: string | null | undefined;
}) {
  const [code, phase] = [err.code || 'QUERY_FAILED', err.phase ?? ''];
  const hint =
    phase === 'SQL_POLICY_CHECK' || code === 'INVALID_SQL'
      ? '（仅支持单条只读 SELECT 查询且不得包含 catalog.schema 前缀或递归 CTE；请调用 describe_model 核对模型）'
      : code === 'MODEL_NOT_FOUND' || code === 'COLUMN_NOT_FOUND'
        ? '（请先调用 list_models / describe_model 检查模型名与列名）'
        : phase === 'SQL_DRY_PLAN' || phase === 'SQL_PARSING'
          ? '（请核对数据源 SQL 语法，可调用 list_functions 查看支持函数并用 dry_plan 验证）'
          : phase === 'SQL_DRY_RUN' || phase === 'SQL_EXECUTION'
            ? '（语义校验通过但执行失败，请检查过滤条件、类型转换或行级权限属性）'
            : phase
              ? `（阶段：${phase}）`
              : '';
  const message = `${err.error}${hint}`;
  return { code, message, errorSummary: message.slice(0, 1000) };
}
export function capJsonArray<Item, Out>(
  items: readonly Item[],
  build: (slice: Item[], truncated: boolean) => Out,
  initiallyTruncated: boolean,
  maxBytes = WREN_RESULT_MAX_BYTES,
): Out {
  const fits = (v: Out) => Buffer.byteLength(JSON.stringify(v), 'utf8') <= maxBytes;
  const full = build([...items], initiallyTruncated);
  if (fits(full)) return full;
  let [lo, hi] = [0, items.length];
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(build(items.slice(0, mid), true))) lo = mid;
    else hi = mid - 1;
  }
  return build(items.slice(0, lo), true);
}
export const capQueryResultPayload = <
  T extends { columns: string[]; rows: unknown[][]; rowCount: number; truncated: boolean },
>(
  payload: T,
  maxBytes = WREN_RESULT_MAX_BYTES,
): T =>
  capJsonArray(
    payload.rows,
    (rows, truncated) => ({ ...payload, rows, rowCount: rows.length, truncated }),
    payload.truncated,
    maxBytes,
  );

export const listMdlModelsPayload = (mdl: ParsedWrenMdl) => ({
  items: [
    ...mdl.models.map(({ name, description, columns, primaryKey }) => ({
      name,
      type: 'model' as const,
      description,
      columnCount: columns.length,
      primaryKey,
    })),
    ...mdl.views.map(({ name, description }) => ({
      name,
      type: 'view' as const,
      description,
      columnCount: null,
      primaryKey: null,
    })),
  ],
});
export function describeMdlTargetPayload(mdl: ParsedWrenMdl, rawName: string) {
  const m = mdl.describeModel(rawName);
  if (m)
    return {
      kind: 'model' as const,
      name: m.name,
      description: m.description,
      primaryKey: m.primaryKey,
      refSql: m.refSql,
      columns: m.columns.map(({ properties: _, ...c }) => c),
      relationships: mdl.relationships.filter((r) => r.models.includes(m.name)),
      rowLevelAccessControls: m.rowLevelAccessControls.map(({ name, requiredProperties }) => ({
        name,
        requiredProperties,
      })),
    };
  const v = mdl.views.find((x) => x.name.toLowerCase() === rawName.trim().toLowerCase());
  return v ? { kind: 'view' as const, name: v.name, description: v.description, statement: v.statement } : null;
}
export const listMdlCubesPayload = (mdl: ParsedWrenMdl) => ({ cubes: mdl.cubes.map(({ properties: _, ...c }) => c) });
export function formatRawMdlText(raw: string): string {
  const body =
    raw.length > 100_000
      ? `${raw.slice(0, 100_000)}\n\n[Truncated at 100,000 chars; total ${raw.length} chars. Use list_models and describe_model to inspect individual models.]`
      : raw;
  return raw.length > 30_000
    ? `[Note: MDL manifest is large (${raw.length} chars). Prefer list_models / describe_model / list_cubes / describe_cube to save context.]\n\n${body}`
    : body;
}
export function searchSqlExamples(examples: readonly WrenSqlExample[], query: string | undefined, limit: number) {
  const q = query?.trim().toLowerCase() ?? '';
  if (!q) return { items: examples.slice(0, limit), matchedCount: examples.length, total: examples.length };
  const tokens = [...new Set(q.split(/\s+/).filter(Boolean))];
  const scored = examples
    .map((ex, idx) => {
      const hay = `${ex.nl}\n${ex.description}\n${ex.sql}`.toLowerCase();
      return { ex, idx, score: (hay.includes(q) ? 5 : 0) + tokens.filter((t) => hay.includes(t)).length };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.idx - b.idx);
  return {
    items: (scored.length ? scored.map((x) => x.ex) : examples).slice(0, limit),
    matchedCount: scored.length,
    total: examples.length,
  };
}
