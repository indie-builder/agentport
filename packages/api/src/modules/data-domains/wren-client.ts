import { fail, type ParsedWrenMdl, type WrenSqlExample } from '@agentport/core';
import { assertServerEndpoint } from '@agentport/core/net-guard';
import type { DataDomainDatasource } from '@agentport/shared';
import { z } from 'zod';

const WREN_RESULT_MAX_BYTES = 64 * 1024;

const wrenErrFields = {
  error: z.string(),
  code: z.string().optional(),
  phase: z.string().nullable().optional(),
};

export const wrenMdlSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    projectFiles: z.record(z.string(), z.string()),
    mdlManifest: z.string(),
    log: z.string(),
    logTruncated: z.boolean(),
  }),
  z.object({ ok: z.literal(false), ...wrenErrFields }),
]);

export const wrenDryPlanSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), dialectSql: z.string() }),
  z.object({ ok: z.literal(false), ...wrenErrFields }),
]);

const queryOkFields = {
  columns: z.array(z.string()).max(200),
  rows: z.array(z.array(z.json())).max(10_000),
  rowCount: z.number().int().min(0).max(10_000),
  truncated: z.boolean(),
};

export const wrenQuerySchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), ...queryOkFields }),
  z.object({ ok: z.literal(false), ...wrenErrFields }),
]);

export const wrenQueryCubeSqlSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), sql: z.string() }),
  z.object({ ok: z.literal(false), ...wrenErrFields }),
]);

export const wrenQueryCubeSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), sql: z.string(), ...queryOkFields }),
  z.object({ ok: z.literal(false), ...wrenErrFields }),
]);

export const wrenListFunctionsSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), functions: z.array(z.json()) }),
  z.object({ ok: z.literal(false), ...wrenErrFields }),
]);

export type WrenNetOptions = { nodeEnv: string | undefined; allowlist: string };

const POSTGRES_ALLOWED_QUERY_PARAMS = new Set(['sslmode', 'connect_timeout', 'application_name']);

const formatAuthority = (host: string, port: string) => {
  const bare = host.trim().replace(/^\[|\]$/g, '');
  const authority = bare.includes(':') ? `[${bare}]` : bare;
  return `http://${authority}:${port}`;
};

async function assertPostgresUrlHost(rawUrl: string, netOpts: WrenNetOptions): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    fail('INVALID_INPUT', 'Postgres 连接 URL 格式不合法');
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    fail('INVALID_INPUT', 'Postgres 连接 URL 必须以 postgres:// 或 postgresql:// 开头');
  }
  if (!parsed.hostname) fail('INVALID_INPUT', 'Postgres 连接 URL 缺少主机名');
  for (const key of parsed.searchParams.keys()) {
    if (!POSTGRES_ALLOWED_QUERY_PARAMS.has(key)) {
      fail('INVALID_INPUT', `Postgres 连接 URL 包含不支持的查询参数：${key}`);
    }
  }
  await assertServerEndpoint(formatAuthority(parsed.hostname, parsed.port || '5432'), {
    ...netOpts,
    allowDevLocal: true,
  });
}

export async function assertConnectionSafety(
  datasource: DataDomainDatasource,
  connection: Record<string, string>,
  netOpts: WrenNetOptions,
): Promise<void> {
  if (datasource === 'duckdb') {
    if (!connection.url?.trim()) fail('INVALID_INPUT', 'DuckDB 连接配置必须包含非空 url');
    for (const key of ['url', 'source', 'path'] as const) {
      const val = connection[key];
      if (val === undefined) continue;
      if (val.includes('\0')) fail('INVALID_INPUT', 'DuckDB 文件路径不能包含空字节');
      if (val.replaceAll('\\', '/').split('/').includes('..')) {
        fail('INVALID_INPUT', 'DuckDB 文件路径不允许包含 .. 目录穿越');
      }
    }
    return;
  }

  let hasEndpoint = false;
  for (const key of ['connection_url', 'connectionUrl'] as const) {
    if (!Object.hasOwn(connection, key)) continue;
    const raw = connection[key]?.trim() ?? '';
    if (!raw) fail('INVALID_INPUT', `Postgres ${key} 不能为空`);
    await assertPostgresUrlHost(raw, netOpts);
    hasEndpoint = true;
  }

  const host = connection.host?.trim() ?? '';
  if (Object.hasOwn(connection, 'dsn') && !host) {
    const rawDsn = connection.dsn?.trim() ?? '';
    if (!rawDsn) fail('INVALID_INPUT', 'Postgres dsn 不能为空');
    await assertPostgresUrlHost(rawDsn, netOpts);
    hasEndpoint = true;
  }

  if (host) {
    const portRaw = connection.port?.trim() ?? '';
    let port = '5432';
    if (portRaw) {
      const n = Number(portRaw);
      if (!/^\d+$/.test(portRaw) || n < 1 || n > 65535) {
        fail('INVALID_INPUT', 'Postgres 端口必须是 1 到 65535 之间的整数');
      }
      port = portRaw;
    }
    await assertServerEndpoint(formatAuthority(host, port), { ...netOpts, allowDevLocal: true });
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
  const url = `${baseUrl.replace(/\/+$/, '')}${path}`;
  const ac = new AbortController();
  const reqSignal = signal ? AbortSignal.any([signal, ac.signal]) : ac.signal;
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  let res: Response;
  let raw: unknown;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: reqSignal,
    });
    if (res.status >= 500) return { kind: 'unavailable', error: `${label}服务不可用，请稍后重试` };
    raw = await res.json();
  } catch (err) {
    if (signal?.aborted) throw err;
    return { kind: 'unavailable', error: `${label}服务不可用，请稍后重试` };
  } finally {
    clearTimeout(timer);
  }
  const parsed = schema.safeParse(raw);
  return parsed.success ? { kind: 'ok', data: parsed.data } : { kind: 'unavailable', error: `${label}服务响应异常` };
}

export function formatWrenToolError(err: {
  error: string;
  code?: string | undefined;
  phase?: string | null | undefined;
}): { code: string; message: string; errorSummary: string } {
  const code = err.code || 'QUERY_FAILED';
  const phase = err.phase ?? '';
  let hint = '';
  if (phase === 'SQL_POLICY_CHECK' || code === 'INVALID_SQL') {
    hint = '（仅支持单条只读 SELECT 查询且不得包含 catalog.schema 前缀或递归 CTE；请调用 describe_model 核对模型）';
  } else if (code === 'MODEL_NOT_FOUND' || code === 'COLUMN_NOT_FOUND') {
    hint = '（请先调用 list_models / describe_model 检查模型名与列名）';
  } else if (phase === 'SQL_DRY_PLAN' || phase === 'SQL_PARSING') {
    hint = '（请核对数据源 SQL 语法，可调用 list_functions 查看支持函数并用 dry_plan 验证）';
  } else if (phase === 'SQL_DRY_RUN' || phase === 'SQL_EXECUTION') {
    hint = '（语义校验通过但执行失败，请检查过滤条件、类型转换或行级权限属性）';
  } else if (phase) {
    hint = `（阶段：${phase}）`;
  }
  const message = `${err.error}${hint}`;
  return { code, message, errorSummary: message.slice(0, 1000) };
}

export function capJsonArray<Item, Out>(
  items: readonly Item[],
  build: (slice: Item[], truncated: boolean) => Out,
  initiallyTruncated: boolean,
  maxBytes = WREN_RESULT_MAX_BYTES,
): Out {
  const full = build([...items], initiallyTruncated);
  if (Buffer.byteLength(JSON.stringify(full), 'utf8') <= maxBytes) return full;
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(JSON.stringify(build(items.slice(0, mid), true)), 'utf8') <= maxBytes) lo = mid;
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

export function listMdlModelsPayload(mdl: ParsedWrenMdl) {
  return {
    items: [
      ...mdl.models.map((m) => ({
        name: m.name,
        type: 'model' as const,
        description: m.description,
        columnCount: m.columns.length,
        primaryKey: m.primaryKey,
      })),
      ...mdl.views.map((v) => ({
        name: v.name,
        type: 'view' as const,
        description: v.description,
        columnCount: null,
        primaryKey: null,
      })),
    ],
  };
}

export function describeMdlTargetPayload(mdl: ParsedWrenMdl, rawName: string) {
  const model = mdl.describeModel(rawName);
  if (model) {
    return {
      kind: 'model' as const,
      name: model.name,
      description: model.description,
      primaryKey: model.primaryKey,
      refSql: model.refSql,
      columns: model.columns.map(({ name, type, description, isCalculated, notNull, relationship, expression }) => ({
        name,
        type,
        description,
        isCalculated,
        notNull,
        relationship,
        expression,
      })),
      relationships: mdl.relationships.filter((r) => r.models.includes(model.name)),
      rowLevelAccessControls: model.rowLevelAccessControls.map(({ name, requiredProperties }) => ({
        name,
        requiredProperties,
      })),
    };
  }
  const target = rawName.trim().toLowerCase();
  const view = mdl.views.find((v) => v.name.toLowerCase() === target);
  return view
    ? { kind: 'view' as const, name: view.name, description: view.description, statement: view.statement }
    : null;
}

export const listMdlCubesPayload = (mdl: ParsedWrenMdl) => ({
  cubes: mdl.cubes.map(({ name, baseObject, description, measures, dimensions, timeGrains }) => ({
    name,
    baseObject,
    description,
    measures,
    dimensions,
    timeGrains,
  })),
});

export function formatRawMdlText(raw: string): string {
  const limit = 100_000;
  const body =
    raw.length > limit
      ? `${raw.slice(0, limit)}\n\n[Truncated at 100,000 chars; total ${raw.length} chars. Use list_models and describe_model to inspect individual models.]`
      : raw;
  return raw.length > 30_000
    ? `[Note: MDL manifest is large (${raw.length} chars). Prefer list_models / describe_model / list_cubes / describe_cube to save context.]\n\n${body}`
    : body;
}

export function searchSqlExamples(
  examples: readonly WrenSqlExample[],
  query: string | undefined,
  limit: number,
): { items: WrenSqlExample[]; matchedCount: number; total: number } {
  const q = query?.trim().toLowerCase() ?? '';
  if (!q) return { items: examples.slice(0, limit), matchedCount: examples.length, total: examples.length };
  const tokens = [...new Set(q.split(/\s+/).filter(Boolean))];
  const scored = examples
    .map((ex, idx) => {
      const hay = `${ex.nl}\n${ex.description}\n${ex.sql}`.toLowerCase();
      let score = hay.includes(q) ? 5 : 0;
      for (const tok of tokens) if (hay.includes(tok)) score += 1;
      return { ex, idx, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.idx - b.idx);
  const items = scored.length > 0 ? scored.slice(0, limit).map((x) => x.ex) : examples.slice(0, limit);
  return { items, matchedCount: scored.length, total: examples.length };
}
