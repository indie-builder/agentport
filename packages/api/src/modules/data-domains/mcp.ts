import * as C from '@agentport/core';
import type { Logger } from '@agentport/core/logger';
import { type Database, repo } from '@agentport/db';
import type * as Mcp from '@modelcontextprotocol/server';
import { z } from 'zod';

import * as K from '../mcp-kit.js';
import * as W from './wren-client.js';

export interface DataDomainServerInput {
  db: Database;
  dataDomainId: string;
  serverId: string;
  runId: string;
  secretKey: string;
  wrenRuntimeUrl: string;
  log: Logger;
  signal?: AbortSignal | undefined;
}

const emptySchema = z.strictObject({});
const tStr = z.string().trim().min(1);
const strList = z.array(tStr);
const runSqlSchema = z.strictObject({
  sql: tStr.describe('Read-only SQL against the bound data domain models.'),
  maxRows: z.number().int().min(1).max(10_000).default(500),
});
const nameSchema = z.strictObject({ name: tStr.describe('Exact model, view, or cube name.') });
const dryPlanSchema = z.strictObject({
  sql: tStr.describe('Read-only SQL to validate and transpile against the MDL.'),
});
const recallSchema = z.strictObject({
  query: z.string().trim().optional().describe('Optional keywords or natural language question.'),
  limit: z.number().int().min(1).max(50).default(10),
});
const queryCubeSchema = z.strictObject({
  cube: tStr.describe('Cube name from list_cubes / describe_cube.'),
  measures: strList.min(1).describe('At least one measure name.'),
  dimensions: strList.optional(),
  timeDimension: tStr.optional(),
  filters: strList.optional(),
  orderBy: strList.optional(),
  limit: z.number().int().min(1).max(10_000).optional(),
  offset: z.number().int().min(0).optional(),
  sqlOnly: z.boolean().default(false).describe('If true, compile and return SQL only without executing.'),
});

const RO = { annotations: { readOnlyHint: true, destructiveHint: false } as const };
const fmtW = W.formatWrenToolError;
const WREN_OPS = {
  query: ['/query', '数据查询', 30_000, W.wrenQuerySchema, 'QUERY_FAILED', fmtW],
  cubeSql: ['/query-cube', '指标 SQL 编译', 15_000, W.wrenQueryCubeSqlSchema, 'QUERY_FAILED', fmtW],
  cube: ['/query-cube', '指标查询', 30_000, W.wrenQueryCubeSchema, 'QUERY_FAILED', fmtW],
  dryPlan: ['/dry-plan', 'SQL 校验', 15_000, W.wrenDryPlanSchema, 'DRY_PLAN_FAILED', fmtW],
  listFunctions: ['/list-functions', '函数列表', 15_000, W.wrenListFunctionsSchema, 'QUERY_UNAVAILABLE', undefined],
} as const;

type WrenOpOk<Op extends keyof typeof WREN_OPS> = Extract<z.infer<(typeof WREN_OPS)[Op][3]>, { ok: true }>;
type QueryPayload = { columns: string[]; rows: unknown[][]; rowCount: number; truncated: boolean; sql?: string };
type QueryExecOut =
  | { ok: true; sql: string; payload: QueryPayload }
  | { ok: false; sql: string; err: Mcp.CallToolResult; errorMessage: string };

const checkRows = (sql: string, d: QueryPayload, max: number, msg: string): QueryExecOut =>
  d.rowCount !== d.rows.length || d.rows.length > max || d.rows.some((r) => r.length !== d.columns.length)
    ? { ok: false, sql, err: K.toolError('QUERY_FAILED', msg), errorMessage: msg }
    : { ok: true, sql, payload: d };

export function buildDataDomainServer(inp: DataDomainServerInput): Mcp.McpHttpHandler {
  const { db, dataDomainId: domId, serverId, runId, log } = inp;
  const warn = (msg: string) => ({ warn: () => log.warn({ dataDomainId: domId, serverId, runId }, msg) });
  const auditDom = (
    msg: string,
    action: string,
    target: string,
    input: object,
    status: 'ok' | 'error' = 'ok',
    ms = 0,
  ) =>
    repo.audit.writeAudit(db, warn(msg), {
      actor: runId,
      actorKind: 'agent',
      action,
      target,
      status,
      durationMs: ms,
      input,
    });

  const loadOnline = async (sig: AbortSignal) => {
    sig.throwIfAborted();
    const domain = await repo.platform.getDataDomain(db, domId);
    sig.throwIfAborted();
    if (!domain?.onlineVersionId) return null;
    const version = await repo.platform.getDataDomainVersion(db, domain.onlineVersionId);
    sig.throwIfAborted();
    if (!version || version.dataDomainId !== domId || version.status !== 'ready' || !version.mdlManifest?.trim())
      return null;
    return { domain, version, mdlManifest: version.mdlManifest };
  };
  type Online = NonNullable<Awaited<ReturnType<typeof loadOnline>>>;

  const withOnline = (
    reqSig: AbortSignal,
    code: string,
    subject: string,
    fn: (c: { sig: AbortSignal; online: Online }) => Mcp.CallToolResult | Promise<Mcp.CallToolResult>,
  ) =>
    K.runTimed([inp.signal, reqSig], 30_000, code, `${subject}失败、超时或已取消，请稍后重试`, async (sig) => {
      const online = await loadOnline(sig);
      return online ? fn({ sig, online }) : K.toolError('no_online_version', '数据域没有可用的线上版本');
    });

  const withWren = (
    reqSig: AbortSignal,
    code: string,
    subject: string,
    fn: (c: { sig: AbortSignal; online: Online }) => Promise<Mcp.CallToolResult>,
  ) =>
    withOnline(reqSig, code, subject, (c) =>
      inp.wrenRuntimeUrl ? fn(c) : K.toolError('QUERY_UNAVAILABLE', '数据查询服务未配置'),
    );

  const withMdl = (reqSig: AbortSignal, fn: (mdl: C.ParsedWrenMdl) => Mcp.CallToolResult) =>
    withOnline(reqSig, 'MDL_UNAVAILABLE', '数据模型读取', ({ online }) => {
      const parsed = C.parseWrenMdl(online.mdlManifest);
      return parsed ? fn(parsed) : K.toolError('MDL_INVALID', '数据域语义模型解析失败');
    });

  const wren = async <Op extends keyof typeof WREN_OPS>(
    op: Op,
    online: Online,
    sig: AbortSignal,
    extra: Record<string, unknown> = {},
  ) => {
    const [path, label, ms, schema, code, fmt] = WREN_OPS[op];
    const body = { mdlManifest: online.mdlManifest, datasource: online.domain.datasource, ...extra };
    const raw = await W.callWren(inp.wrenRuntimeUrl, path, label, ms, body, schema, sig);
    type Res = { kind: 'ok'; data: WrenOpOk<Op> | K.WrenErrPayload } | { kind: 'unavailable'; error: string };
    return K.unwrapWrenResult(raw as Res, code, fmt);
  };

  const resolveRlac = async (mdlManifest: string, actor: string | null, sig: AbortSignal) => {
    const reqProps = C.parseWrenMdl(mdlManifest)?.requiredSessionProperties() ?? [];
    const props = actor ? ((await repo.platform.resolveDataDomainSessionProperties(db, domId, actor)) ?? {}) : {};
    sig.throwIfAborted();
    if (!reqProps.some((k) => !Object.hasOwn(props, k) || !props[k])) return { ok: true as const, properties: props };
    const msg = '当前数据域启用了行级权限，当前用户缺少必要的身份属性映射，请联系管理员配置';
    return { ok: false as const, error: K.toolError('IDENTITY_REQUIRED', msg) };
  };

  const ensureApproved = async (
    sql: string,
    actor: string | null,
    sig: AbortSignal,
  ): Promise<Mcp.CallToolResult | null> => {
    const sqlHash = new Bun.CryptoHasher('sha256').update(sql.trim()).digest('hex');
    const latest = await repo.platform.getLatestDataDomainQueryApproval(db, { dataDomainId: domId, runId, sqlHash });
    sig.throwIfAborted();
    const pending = (approvalId: string, message: string) =>
      K.jsonContent({ status: 'pending_approval', approvalId, dataDomainId: domId, sql, message });
    if (latest?.status === 'approved') return null;
    if (latest?.status === 'pending') return pending(latest.id, '查询待审批，请审批通过后重试相同 SQL');
    if (latest?.status === 'rejected')
      return K.toolError('QUERY_REJECTED', `查询已被审批拒绝${latest.decisionNote ? `：${latest.decisionNote}` : ''}`);
    const req = { dataDomainId: domId, serverId, runId, actorBusinessId: actor, sqlText: sql, sqlHash };
    const created = await repo.platform.requestDataDomainQueryApproval(db, req);
    const aIn = { dataDomainId: domId, serverId, sqlHash, sqlSummary: sql.slice(0, 500) };
    await auditDom('data domain approval audit write failed', 'data_domain.query.approval_requested', created.id, aIn);
    return pending(created.id, '查询已提交审批，请审批通过后重试相同 SQL');
  };

  type ExecCtx = {
    sig: AbortSignal;
    online: Online;
    properties: Record<string, string>;
    connection: Record<string, string>;
    sql: string;
  };
  const runGoverned = async (
    reqSig: AbortSignal,
    initialSql: string,
    opts: {
      compile?: (
        online: Online,
        sig: AbortSignal,
      ) => Promise<{ ok: true; sql: string } | { ok: false; err: Mcp.CallToolResult; errorMessage: string }>;
      run: (ctx: ExecCtx) => Promise<QueryExecOut>;
    },
  ): Promise<Mcp.CallToolResult> => {
    try {
      await repo.governance.assertDataDomainQueryQuota(db, domId);
    } catch (err) {
      if (C.isAppError(err) && err.code === 'BUDGET_EXCEEDED') return K.toolError('BUDGET_EXCEEDED', err.message);
      throw err;
    }
    const t0 = Date.now();
    const actor = await repo.runs.getRunInitiator(db, runId).catch(() => null);
    const st = {
      attempted: false,
      sql: initialSql,
      versionId: null as string | null,
      rowCount: null as number | null,
      err: '',
    };
    const result = await withWren(reqSig, 'QUERY_FAILED', '数据查询', async ({ sig, online }) => {
      st.versionId = online.version.id;
      const rlac = await resolveRlac(online.mdlManifest, actor, sig);
      if (!rlac.ok) return rlac.error;
      const connection = await C.decryptSecrets(online.domain.connectionEncrypted, inp.secretKey);
      sig.throwIfAborted();
      let sql = initialSql;
      if (online.domain.queryApprovalMode === 'all') {
        if (opts.compile) {
          const compiled = await opts.compile(online, sig);
          if (!compiled.ok) {
            st.err = compiled.errorMessage;
            return compiled.err;
          }
          sql = compiled.sql;
        }
        st.sql = sql;
        const blocked = await ensureApproved(sql, actor, sig);
        if (blocked) return blocked;
      }
      st.attempted = true;
      st.sql = sql;
      const out = await opts.run({ sig, online, properties: rlac.properties, connection, sql });
      st.sql = out.sql;
      if (!out.ok) {
        st.err = out.errorMessage;
        return out.err;
      }
      const capped = W.capQueryResultPayload(out.payload);
      st.rowCount = capped.rowCount;
      return K.jsonContent(capped);
    });
    if (!st.attempted) return result;
    const ok = result.isError !== true;
    const durationMs = Date.now() - t0;
    const sqlSummary = st.sql.slice(0, 500);
    const status = ok ? ('ok' as const) : ('error' as const);
    const aIn = {
      dataDomainId: domId,
      versionId: st.versionId,
      sql: sqlSummary,
      rowCount: st.rowCount,
      status: ok ? 'success' : 'failed',
    };
    await auditDom('data domain query audit write failed', 'data_domain.query', serverId, aIn, status, durationMs);
    const logRow = {
      dataDomainId: domId,
      versionId: st.versionId,
      serverId,
      runId,
      actorBusinessId: actor,
      sqlSummary,
      rowCount: st.rowCount,
      status,
      errorMessage: ok ? '' : st.err || '数据查询超时或已取消',
      durationMs,
    };
    const logged = await repo.platform.writeDataDomainQueryLog(db, logRow).then(
      () => true,
      () => (warn('data domain query log write failed').warn(), false),
    );
    if (logged)
      await repo.governance
        .notifyDataDomainQueryQuota(db, domId)
        .catch(warn('data domain query quota notification failed').warn);
    if (ok) {
      try {
        const convId = await repo.runs.getRunConversationId(db, runId);
        if (!convId) throw new Error('run conversation missing');
        await repo.chat.markConversationDataDomainRestricted(db, convId);
      } catch {
        return K.toolError('QUERY_FAILED', '查询结果无法记录，请稍后重试');
      }
    }
    return result;
  };

  return K.mcpServerHandler(`data-domain-${domId}`, (server) => {
    const auditedInput: Mcp.StandardSchemaWithJSON<z.input<typeof runSqlSchema>, z.output<typeof runSqlSchema>> = {
      '~standard': {
        version: 1,
        vendor: 'zod',
        jsonSchema: runSqlSchema['~standard'].jsonSchema,
        validate: async (value) => {
          const p = runSqlSchema.safeParse(value);
          if (p.success) return { value: p.data };
          const s = z.object({ sql: z.string().catch('') }).safeParse(value);
          const input = { dataDomainId: domId, sql: s.success ? s.data.sql.slice(0, 500) : '', reason: 'invalid_args' };
          await auditDom('data domain invalid input audit failed', 'data_domain.query', serverId, input, 'error');
          return { issues: [{ message: 'INVALID_INPUT: 仅允许 sql 和 maxRows 查询参数' }] };
        },
      },
    };
    const ro = <S extends Mcp.StandardSchemaWithJSON>(name: string, desc: string, schema: S, cb: Mcp.ToolCallback<S>) =>
      K.registerMcpTool(server, name, desc, schema, cb, RO);
    const mdlTool = <S extends Mcp.StandardSchemaWithJSON>(
      name: string,
      desc: string,
      schema: S,
      fn: (m: C.ParsedWrenMdl, a: Mcp.StandardSchemaWithJSON.InferOutput<S>) => Mcp.CallToolResult,
    ) =>
      ro(name, desc, schema, ((a: Mcp.StandardSchemaWithJSON.InferOutput<S>, c: { mcpReq: { signal: AbortSignal } }) =>
        withMdl(c.mcpReq.signal, (m) => fn(m, a))) as Mcp.ToolCallback<S>);

    ro(
      'run_sql',
      'Run read-only SQL against the published models of this bound data domain. Use list_models / describe_model / get_instructions first to inspect schemas and rules. Identity and row access are resolved by the server; do not pass session properties.',
      auditedInput,
      (args, ctx) =>
        runGoverned(ctx.mcpReq.signal, args.sql, {
          run: async ({ sig, online, properties, connection }) => {
            const res = await wren('query', online, sig, {
              connection,
              sql: args.sql,
              maxRows: args.maxRows,
              properties,
            });
            if (!res.ok) return { ...res, sql: args.sql };
            const { columns, rows, truncated, rowCount } = res.data;
            return checkRows(args.sql, { columns, rows, rowCount, truncated }, args.maxRows, '数据查询服务响应异常');
          },
        }),
    );

    ro(
      'query_cube',
      'Query a governed semantic cube (metrics, dimensions, time grains, filters, orderBy). Preferred over hand-written SQL when a matching cube exists. Set sqlOnly=true to inspect compiled SQL without executing.',
      queryCubeSchema,
      (args, ctx) => {
        const { sqlOnly, ...cubeFields } = args;
        const cubeBody = Object.fromEntries(Object.entries(cubeFields).filter(([, v]) => v !== undefined));
        if (sqlOnly) {
          return withWren(ctx.mcpReq.signal, 'QUERY_FAILED', '指标 SQL 编译', async ({ sig, online }) => {
            const res = await wren('cubeSql', online, sig, { ...cubeBody, sqlOnly: true });
            return res.ok ? K.jsonContent({ sql: res.data.sql }) : res.err;
          });
        }
        return runGoverned(ctx.mcpReq.signal, `CUBE ${args.cube}(${args.measures.join(', ')})`, {
          compile: async (online, sig) => {
            const res = await wren('cubeSql', online, sig, { ...cubeBody, sqlOnly: true });
            return res.ok ? { ok: true, sql: res.data.sql } : res;
          },
          run: async ({ sig, online, properties, connection, sql: compiledSql }) => {
            const res = await wren('cube', online, sig, { connection, ...cubeBody, sqlOnly: false, properties });
            if (!res.ok) return { ...res, sql: compiledSql };
            const { sql, columns, rows, rowCount, truncated } = res.data;
            return checkRows(
              sql,
              { sql, columns, rows, rowCount, truncated },
              args.limit ?? 500,
              '指标查询服务响应异常',
            );
          },
        });
      },
    );

    ro(
      'dry_plan',
      'Validate read-only SQL and transpile it into datasource dialect SQL without hitting the database. Use before run_sql when testing complex joins or expressions.',
      dryPlanSchema,
      (args, ctx) =>
        withWren(ctx.mcpReq.signal, 'DRY_PLAN_FAILED', 'SQL 校验', async ({ sig, online }) => {
          const actor = await repo.runs.getRunInitiator(db, runId).catch(() => null);
          const rlac = await resolveRlac(online.mdlManifest, actor, sig);
          if (!rlac.ok) return rlac.error;
          const res = await wren('dryPlan', online, sig, { sql: args.sql, properties: rlac.properties });
          return res.ok ? K.jsonContent({ dialectSql: res.data.dialectSql }) : res.err;
        }),
    );

    mdlTool(
      'list_models',
      'List published semantic models and views (name, type, description, columnCount) without dumping the full MDL.',
      emptySchema,
      (m) => K.jsonContent(W.listMdlModelsPayload(m)),
    );
    mdlTool(
      'describe_model',
      'Inspect columns, types, primary key, refSql and relationships of a specific model or view.',
      nameSchema,
      (m, a) => {
        const item = W.describeMdlTargetPayload(m, a.name);
        return item
          ? K.jsonContent(item)
          : K.toolError('MODEL_NOT_FOUND', `未找到模型或视图「${a.name}」，请先调用 list_models 查看可用名称`);
      },
    );
    mdlTool(
      'list_cubes',
      'List semantic cubes with baseObject, measures, dimensions and timeGrains.',
      emptySchema,
      (m) => K.jsonContent(W.listMdlCubesPayload(m)),
    );
    mdlTool(
      'describe_cube',
      'Inspect full definition (measures, dimensions, timeGrains, properties) of a semantic cube.',
      nameSchema,
      (m, a) => {
        const cube = m.describeCube(a.name);
        return cube
          ? K.jsonContent(cube)
          : K.toolError('CUBE_NOT_FOUND', `未找到指标立方体「${a.name}」，请先调用 list_cubes 查看可用名称`);
      },
    );
    ro(
      'get_instructions',
      'Read business rules, domain glossary, metric definitions and caveats for this data domain.',
      emptySchema,
      (_a, c) =>
        withOnline(c.mcpReq.signal, 'CONTEXT_UNAVAILABLE', '业务口径读取', ({ online }) => {
          const { rules, glossary, metrics, caveats } = C.extractWrenProjectContext(online.version.projectFiles);
          return K.jsonContent({ rules, glossary, metrics, caveats });
        }),
    );
    ro(
      'recall_queries',
      'Search or list verified NL-to-SQL example queries documented in this data domain.',
      recallSchema,
      (a, c) =>
        withOnline(c.mcpReq.signal, 'CONTEXT_UNAVAILABLE', '样例 SQL 检索', ({ online }) =>
          K.jsonContent(
            W.searchSqlExamples(C.extractWrenProjectContext(online.version.projectFiles).queries, a.query, a.limit),
          ),
        ),
    );
    ro(
      'list_functions',
      'List SQL scalar and aggregate functions supported by this data domain datasource.',
      emptySchema,
      (_a, c) =>
        withWren(c.mcpReq.signal, 'QUERY_UNAVAILABLE', '函数列表获取', async ({ sig, online }) => {
          const res = await wren('listFunctions', online, sig);
          return res.ok
            ? K.jsonContent(
                W.capJsonArray(res.data.functions, (functions, truncated) => ({ functions, truncated }), false),
              )
            : res.err;
        }),
    );
    ro(
      'get_mdl',
      'Read the raw published MDL manifest JSON of this data domain. For large domains, prefer list_models and describe_model to keep context concise.',
      emptySchema,
      (_a, c) =>
        withOnline(c.mcpReq.signal, 'MDL_UNAVAILABLE', '数据模型读取', ({ online }) =>
          K.textResult(W.formatRawMdlText(online.mdlManifest)),
        ),
    );
  });
}
