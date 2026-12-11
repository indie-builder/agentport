import {
  decryptSecrets,
  extractWrenProjectContext,
  isAppError,
  type ParsedWrenMdl,
  parseWrenMdl,
} from '@agentport/core';
import type { Logger } from '@agentport/core/logger';
import { type Database, repo } from '@agentport/db';
import type { CallToolResult, McpHttpHandler, StandardSchemaWithJSON } from '@modelcontextprotocol/server';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { toolError } from '../../lib/mcp.js';
import {
  callWren,
  capJsonArray,
  capQueryResultPayload,
  describeMdlTargetPayload,
  formatRawMdlText,
  formatWrenToolError,
  listMdlCubesPayload,
  listMdlModelsPayload,
  searchSqlExamples,
  wrenDryPlanSchema,
  wrenListFunctionsSchema,
  wrenQueryCubeSchema,
  wrenQueryCubeSqlSchema,
  wrenQuerySchema,
} from './wren-client.js';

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

const runSqlSchema = z.strictObject({
  sql: z.string().trim().min(1).describe('Read-only SQL against the bound data domain models.'),
  maxRows: z.number().int().min(1).max(10_000).default(500),
});
const nameSchema = z.strictObject({
  name: z.string().trim().min(1).describe('Exact model, view, or cube name.'),
});
const dryPlanSchema = z.strictObject({
  sql: z.string().trim().min(1).describe('Read-only SQL to validate and transpile against the MDL.'),
});
const recallSchema = z.strictObject({
  query: z.string().trim().optional().describe('Optional keywords or natural language question.'),
  limit: z.number().int().min(1).max(50).default(10),
});
const strList = z.array(z.string().trim().min(1));
const queryCubeSchema = z.strictObject({
  cube: z.string().trim().min(1).describe('Cube name from list_cubes / describe_cube.'),
  measures: strList.min(1).describe('At least one measure name.'),
  dimensions: strList.optional(),
  timeDimension: z.string().trim().min(1).optional(),
  filters: strList.optional(),
  orderBy: strList.optional(),
  limit: z.number().int().min(1).max(10_000).optional(),
  offset: z.number().int().min(0).optional(),
  sqlOnly: z.boolean().default(false).describe('If true, compile and return SQL only without executing.'),
});

const RO = { readOnlyHint: true, destructiveHint: false } as const;
const jsonContent = (value: unknown): CallToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(value) }],
});

export function buildDataDomainServer(inp: DataDomainServerInput): McpHttpHandler {
  const { db, dataDomainId: domId, serverId, runId, log } = inp;
  const warn = (msg: string) => ({
    warn: () => log.warn({ dataDomainId: domId, serverId, runId }, msg),
  });

  const runTimed = async (
    reqSig: AbortSignal,
    errCode: string,
    errMsg: string,
    fn: (sig: AbortSignal) => Promise<CallToolResult>,
  ): Promise<CallToolResult> => {
    const ac = new AbortController();
    const sig = inp.signal ? AbortSignal.any([inp.signal, reqSig, ac.signal]) : AbortSignal.any([reqSig, ac.signal]);
    if (sig.aborted) return toolError(errCode, errMsg);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      return await new Promise<CallToolResult>((resolve, reject) => {
        onAbort = () => reject(new Error('aborted'));
        sig.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(() => {
          ac.abort();
          reject(new Error('timeout'));
        }, 30_000);
        Promise.resolve()
          .then(() => fn(sig))
          .then(resolve, reject);
      });
    } catch {
      return toolError(errCode, errMsg);
    } finally {
      clearTimeout(timer);
      if (onAbort) sig.removeEventListener('abort', onAbort);
    }
  };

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

  const withMdl = (reqSig: AbortSignal, fn: (mdl: ParsedWrenMdl) => CallToolResult | Promise<CallToolResult>) =>
    runTimed(reqSig, 'MDL_UNAVAILABLE', '数据模型读取失败、超时或已取消，请稍后重试', async (sig) => {
      const online = await loadOnline(sig);
      if (!online) return toolError('no_online_version', '数据域没有可用的线上版本');
      const parsed = parseWrenMdl(online.mdlManifest);
      if (!parsed) return toolError('MDL_INVALID', '数据域语义模型解析失败');
      return fn(parsed);
    });

  const resolveRlacProperties = async (
    mdlManifest: string,
    actor: string | null,
    sig: AbortSignal,
  ): Promise<{ ok: true; properties: Record<string, string> } | { ok: false; error: CallToolResult }> => {
    const parsed = parseWrenMdl(mdlManifest);
    const reqProps = parsed?.requiredSessionProperties() ?? [];
    const properties = actor ? ((await repo.platform.resolveDataDomainSessionProperties(db, domId, actor)) ?? {}) : {};
    sig.throwIfAborted();
    const missing = reqProps.some(
      (k) => !Object.hasOwn(properties, k) || properties[k] === undefined || properties[k] === '',
    );
    if (reqProps.length > 0 && missing) {
      return {
        ok: false,
        error: toolError(
          'IDENTITY_REQUIRED',
          '当前数据域启用了行级权限，当前用户缺少必要的身份属性映射，请联系管理员配置',
        ),
      };
    }
    return { ok: true, properties };
  };

  const ensureQueryApproved = async (
    sql: string,
    actor: string | null,
    sig: AbortSignal,
  ): Promise<{ approved: true } | { approved: false; result: CallToolResult }> => {
    const sqlHash = new Bun.CryptoHasher('sha256').update(sql.trim()).digest('hex');
    const latest = await repo.platform.getLatestDataDomainQueryApproval(db, {
      dataDomainId: domId,
      runId,
      sqlHash,
    });
    sig.throwIfAborted();
    const pending = (approvalId: string, message: string): CallToolResult =>
      jsonContent({ status: 'pending_approval', approvalId, dataDomainId: domId, sql, message });
    if (latest?.status === 'approved') return { approved: true };
    if (latest?.status === 'pending') {
      return { approved: false, result: pending(latest.id, '查询待审批，请审批通过后重试相同 SQL') };
    }
    if (latest?.status === 'rejected') {
      return {
        approved: false,
        result: toolError('QUERY_REJECTED', `查询已被审批拒绝${latest.decisionNote ? `：${latest.decisionNote}` : ''}`),
      };
    }
    const created = await repo.platform.requestDataDomainQueryApproval(db, {
      dataDomainId: domId,
      serverId,
      runId,
      actorBusinessId: actor,
      sqlText: sql,
      sqlHash,
    });
    await repo.audit.writeAudit(db, warn('data domain approval audit write failed'), {
      actor: runId,
      actorKind: 'agent',
      action: 'data_domain.query.approval_requested',
      target: created.id,
      status: 'ok',
      durationMs: 0,
      input: { dataDomainId: domId, serverId, sqlHash, sqlSummary: sql.slice(0, 500) },
    });
    return { approved: false, result: pending(created.id, '查询已提交审批，请审批通过后重试相同 SQL') };
  };

  const recordQuery = async (e: {
    sql: string;
    versionId: string | null;
    rowCount: number | null;
    succeeded: boolean;
    errorMessage: string;
    durationMs: number;
    actorBusinessId: string | null;
  }) => {
    const sqlSummary = e.sql.slice(0, 500);
    await repo.audit.writeAudit(db, warn('data domain query audit write failed'), {
      actor: runId,
      actorKind: 'agent',
      action: 'data_domain.query',
      target: serverId,
      status: e.succeeded ? 'ok' : 'error',
      durationMs: e.durationMs,
      input: {
        dataDomainId: domId,
        versionId: e.versionId,
        sql: sqlSummary,
        rowCount: e.rowCount,
        status: e.succeeded ? 'success' : 'failed',
      },
    });
    const ok = await repo.platform
      .writeDataDomainQueryLog(db, {
        dataDomainId: domId,
        versionId: e.versionId,
        serverId,
        runId,
        actorBusinessId: e.actorBusinessId,
        sqlSummary,
        rowCount: e.rowCount,
        status: e.succeeded ? 'ok' : 'error',
        errorMessage: e.errorMessage,
        durationMs: e.durationMs,
      })
      .then(() => true)
      .catch(() => {
        log.warn({ dataDomainId: domId, runId }, 'data domain query log write failed');
        return false;
      });
    if (ok) {
      await repo.governance
        .notifyDataDomainQueryQuota(db, domId)
        .catch(() => log.warn({ dataDomainId: domId, runId }, 'data domain query quota notification failed'));
    }
  };

  const runGovernedQuery = async (
    reqSig: AbortSignal,
    opts: {
      initialSql: string;
      execute: (ctx: {
        sig: AbortSignal;
        online: NonNullable<Awaited<ReturnType<typeof loadOnline>>>;
        actor: string | null;
        properties: Record<string, string>;
        connection: Record<string, string>;
        markAttempted: (sql: string) => void;
      }) => Promise<
        | {
            ok: true;
            sql: string;
            payload: { columns: string[]; rows: unknown[][]; rowCount: number; truncated: boolean; sql?: string };
          }
        | { ok: false; sql: string; err: CallToolResult; errorMessage: string }
      >;
    },
  ): Promise<CallToolResult> => {
    try {
      await repo.governance.assertDataDomainQueryQuota(db, domId);
    } catch (err) {
      if (isAppError(err) && err.code === 'BUDGET_EXCEEDED') return toolError('BUDGET_EXCEEDED', err.message);
      throw err;
    }
    const started = Date.now();
    const state = {
      attempted: false,
      sql: opts.initialSql,
      versionId: null as string | null,
      rowCount: null as number | null,
      errorMessage: '',
      actor: await repo.runs.getRunInitiator(db, runId).catch(() => null),
    };
    const markAttempted = (sql: string) => {
      state.attempted = true;
      state.sql = sql;
    };
    const result = await runTimed(reqSig, 'QUERY_FAILED', '数据查询失败、超时或已取消，请稍后重试', async (sig) => {
      const online = await loadOnline(sig);
      if (!online) return toolError('no_online_version', '数据域没有可用的线上版本');
      state.versionId = online.version.id;
      if (!inp.wrenRuntimeUrl) return toolError('QUERY_UNAVAILABLE', '数据查询服务未配置');
      const rlac = await resolveRlacProperties(online.mdlManifest, state.actor, sig);
      if (!rlac.ok) return rlac.error;
      const connection = await decryptSecrets(online.domain.connectionEncrypted, inp.secretKey);
      sig.throwIfAborted();
      const out = await opts.execute({
        sig,
        online,
        actor: state.actor,
        properties: rlac.properties,
        connection,
        markAttempted,
      });
      state.sql = out.sql;
      if (!out.ok) {
        state.errorMessage = out.errorMessage;
        return out.err;
      }
      const capped = capQueryResultPayload(out.payload);
      state.rowCount = capped.rowCount;
      return jsonContent(capped);
    });
    if (!state.attempted) return result;
    const succeeded = result.isError !== true;
    await recordQuery({
      sql: state.sql,
      versionId: state.versionId,
      rowCount: state.rowCount,
      succeeded,
      errorMessage: succeeded ? '' : state.errorMessage || '数据查询超时或已取消',
      durationMs: Date.now() - started,
      actorBusinessId: state.actor,
    });
    if (succeeded) {
      try {
        const convId = await repo.runs.getRunConversationId(db, runId);
        if (!convId) throw new Error('run conversation missing');
        await repo.chat.markConversationDataDomainRestricted(db, convId);
      } catch {
        return toolError('QUERY_FAILED', '查询结果无法记录，请稍后重试');
      }
    }
    return result;
  };

  return createMcpHandler(() => {
    const server = new McpServer({ name: `data-domain-${domId}`, version: '1.0.0' });
    const auditedInput: StandardSchemaWithJSON<z.input<typeof runSqlSchema>, z.output<typeof runSqlSchema>> = {
      '~standard': {
        version: 1,
        vendor: 'zod',
        jsonSchema: runSqlSchema['~standard'].jsonSchema,
        validate: async (value) => {
          const p = runSqlSchema.safeParse(value);
          if (p.success) return { value: p.data };
          const s = z.object({ sql: z.string().catch('') }).safeParse(value);
          await repo.audit.writeAudit(db, warn('data domain invalid input audit failed'), {
            actor: runId,
            actorKind: 'agent',
            action: 'data_domain.query',
            target: serverId,
            status: 'error',
            durationMs: 0,
            input: { dataDomainId: domId, sql: s.success ? s.data.sql.slice(0, 500) : '', reason: 'invalid_args' },
          });
          return { issues: [{ message: 'INVALID_INPUT: 仅允许 sql 和 maxRows 查询参数' }] };
        },
      },
    };

    server.registerTool(
      'run_sql',
      {
        description:
          'Run read-only SQL against the published models of this bound data domain. Use list_models / describe_model / get_instructions first to inspect schemas and rules. Identity and row access are resolved by the server; do not pass session properties.',
        inputSchema: auditedInput,
        annotations: RO,
      },
      (args, ctx) =>
        runGovernedQuery(ctx.mcpReq.signal, {
          initialSql: args.sql,
          execute: async ({ sig, online, actor, properties, connection, markAttempted }) => {
            if (online.domain.queryApprovalMode === 'all') {
              const app = await ensureQueryApproved(args.sql, actor, sig);
              if (!app.approved) return { ok: false, sql: args.sql, err: app.result, errorMessage: '' };
            }
            markAttempted(args.sql);
            const res = await callWren(
              inp.wrenRuntimeUrl,
              '/query',
              '数据查询',
              30_000,
              {
                mdlManifest: online.mdlManifest,
                datasource: online.domain.datasource,
                connection,
                sql: args.sql,
                maxRows: args.maxRows,
                properties,
              },
              wrenQuerySchema,
              sig,
            );
            if (res.kind === 'unavailable') {
              return {
                ok: false,
                sql: args.sql,
                err: toolError('QUERY_FAILED', res.error),
                errorMessage: res.error,
              };
            }
            if (!res.data.ok) {
              const fmt = formatWrenToolError(res.data);
              return {
                ok: false,
                sql: args.sql,
                err: toolError(fmt.code, fmt.message),
                errorMessage: fmt.errorSummary,
              };
            }
            const { columns, rows, truncated, rowCount } = res.data;
            if (
              rowCount !== rows.length ||
              rows.length > args.maxRows ||
              rows.some((r) => r.length !== columns.length)
            ) {
              const msg = '数据查询服务响应异常';
              return {
                ok: false,
                sql: args.sql,
                err: toolError('QUERY_FAILED', msg),
                errorMessage: msg,
              };
            }
            return { ok: true, sql: args.sql, payload: { columns, rows, rowCount, truncated } };
          },
        }),
    );

    server.registerTool(
      'query_cube',
      {
        description:
          'Query a governed semantic cube (metrics, dimensions, time grains, filters, orderBy). Preferred over hand-written SQL when a matching cube exists. Set sqlOnly=true to inspect compiled SQL without executing.',
        inputSchema: queryCubeSchema,
        annotations: RO,
      },
      (args, ctx) => {
        const cubeBody = {
          cube: args.cube,
          measures: args.measures,
          ...(args.dimensions === undefined ? {} : { dimensions: args.dimensions }),
          ...(args.timeDimension === undefined ? {} : { timeDimension: args.timeDimension }),
          ...(args.filters === undefined ? {} : { filters: args.filters }),
          ...(args.orderBy === undefined ? {} : { orderBy: args.orderBy }),
          ...(args.limit === undefined ? {} : { limit: args.limit }),
          ...(args.offset === undefined ? {} : { offset: args.offset }),
        };
        if (args.sqlOnly) {
          return runTimed(
            ctx.mcpReq.signal,
            'QUERY_FAILED',
            '指标 SQL 编译失败、超时或已取消，请稍后重试',
            async (sig) => {
              const online = await loadOnline(sig);
              if (!online) return toolError('no_online_version', '数据域没有可用的线上版本');
              if (!inp.wrenRuntimeUrl) return toolError('QUERY_UNAVAILABLE', '数据查询服务未配置');
              const res = await callWren(
                inp.wrenRuntimeUrl,
                '/query-cube',
                '指标 SQL 编译',
                15_000,
                { mdlManifest: online.mdlManifest, datasource: online.domain.datasource, ...cubeBody, sqlOnly: true },
                wrenQueryCubeSqlSchema,
                sig,
              );
              if (res.kind === 'unavailable') return toolError('QUERY_FAILED', res.error);
              if (!res.data.ok) {
                const fmt = formatWrenToolError(res.data);
                return toolError(fmt.code, fmt.message);
              }
              return jsonContent({ sql: res.data.sql });
            },
          );
        }
        return runGovernedQuery(ctx.mcpReq.signal, {
          initialSql: `CUBE ${args.cube}(${args.measures.join(', ')})`,
          execute: async ({ sig, online, actor, properties, connection, markAttempted }) => {
            let compiledSql = `CUBE ${args.cube}(${args.measures.join(', ')})`;
            if (online.domain.queryApprovalMode === 'all') {
              const sqlRes = await callWren(
                inp.wrenRuntimeUrl,
                '/query-cube',
                '指标 SQL 编译',
                15_000,
                { mdlManifest: online.mdlManifest, datasource: online.domain.datasource, ...cubeBody, sqlOnly: true },
                wrenQueryCubeSqlSchema,
                sig,
              );
              if (sqlRes.kind === 'unavailable') {
                return {
                  ok: false,
                  sql: compiledSql,
                  err: toolError('QUERY_FAILED', sqlRes.error),
                  errorMessage: sqlRes.error,
                };
              }
              if (!sqlRes.data.ok) {
                const fmt = formatWrenToolError(sqlRes.data);
                return {
                  ok: false,
                  sql: compiledSql,
                  err: toolError(fmt.code, fmt.message),
                  errorMessage: fmt.errorSummary,
                };
              }
              compiledSql = sqlRes.data.sql;
              const app = await ensureQueryApproved(compiledSql, actor, sig);
              if (!app.approved) return { ok: false, sql: compiledSql, err: app.result, errorMessage: '' };
            }
            markAttempted(compiledSql);
            const res = await callWren(
              inp.wrenRuntimeUrl,
              '/query-cube',
              '指标查询',
              30_000,
              {
                mdlManifest: online.mdlManifest,
                datasource: online.domain.datasource,
                connection,
                ...cubeBody,
                sqlOnly: false,
                properties,
              },
              wrenQueryCubeSchema,
              sig,
            );
            if (res.kind === 'unavailable') {
              return {
                ok: false,
                sql: compiledSql,
                err: toolError('QUERY_FAILED', res.error),
                errorMessage: res.error,
              };
            }
            if (!res.data.ok) {
              const fmt = formatWrenToolError(res.data);
              return {
                ok: false,
                sql: compiledSql,
                err: toolError(fmt.code, fmt.message),
                errorMessage: fmt.errorSummary,
              };
            }
            const { sql, columns, rows, rowCount, truncated } = res.data;
            const maxRows = args.limit ?? 500;
            if (rowCount !== rows.length || rows.length > maxRows || rows.some((r) => r.length !== columns.length)) {
              const msg = '指标查询服务响应异常';
              return { ok: false, sql, err: toolError('QUERY_FAILED', msg), errorMessage: msg };
            }
            return { ok: true, sql, payload: { sql, columns, rows, rowCount, truncated } };
          },
        });
      },
    );

    server.registerTool(
      'dry_plan',
      {
        description:
          'Validate read-only SQL and transpile it into datasource dialect SQL without hitting the database. Use before run_sql when testing complex joins or expressions.',
        inputSchema: dryPlanSchema,
        annotations: RO,
      },
      (args, ctx) =>
        runTimed(ctx.mcpReq.signal, 'DRY_PLAN_FAILED', 'SQL 校验失败、超时或已取消，请稍后重试', async (sig) => {
          const online = await loadOnline(sig);
          if (!online) return toolError('no_online_version', '数据域没有可用的线上版本');
          if (!inp.wrenRuntimeUrl) return toolError('QUERY_UNAVAILABLE', '数据查询服务未配置');
          const actor = await repo.runs.getRunInitiator(db, runId).catch(() => null);
          const rlac = await resolveRlacProperties(online.mdlManifest, actor, sig);
          if (!rlac.ok) return rlac.error;
          const res = await callWren(
            inp.wrenRuntimeUrl,
            '/dry-plan',
            'SQL 校验',
            15_000,
            {
              mdlManifest: online.mdlManifest,
              datasource: online.domain.datasource,
              sql: args.sql,
              properties: rlac.properties,
            },
            wrenDryPlanSchema,
            sig,
          );
          if (res.kind === 'unavailable') return toolError('DRY_PLAN_FAILED', res.error);
          if (!res.data.ok) {
            const fmt = formatWrenToolError(res.data);
            return toolError(fmt.code, fmt.message);
          }
          return jsonContent({ dialectSql: res.data.dialectSql });
        }),
    );

    server.registerTool(
      'list_models',
      {
        description:
          'List published semantic models and views (name, type, description, columnCount) without dumping the full MDL.',
        inputSchema: z.strictObject({}),
        annotations: RO,
      },
      (_args, ctx) => withMdl(ctx.mcpReq.signal, (mdl) => jsonContent(listMdlModelsPayload(mdl))),
    );

    server.registerTool(
      'describe_model',
      {
        description: 'Inspect columns, types, primary key, refSql and relationships of a specific model or view.',
        inputSchema: nameSchema,
        annotations: RO,
      },
      (args, ctx) =>
        withMdl(ctx.mcpReq.signal, (mdl) => {
          const item = describeMdlTargetPayload(mdl, args.name);
          return item
            ? jsonContent(item)
            : toolError('MODEL_NOT_FOUND', `未找到模型或视图「${args.name}」，请先调用 list_models 查看可用名称`);
        }),
    );

    server.registerTool(
      'list_cubes',
      {
        description: 'List semantic cubes with baseObject, measures, dimensions and timeGrains.',
        inputSchema: z.strictObject({}),
        annotations: RO,
      },
      (_args, ctx) => withMdl(ctx.mcpReq.signal, (mdl) => jsonContent(listMdlCubesPayload(mdl))),
    );

    server.registerTool(
      'describe_cube',
      {
        description: 'Inspect full definition (measures, dimensions, timeGrains, properties) of a semantic cube.',
        inputSchema: nameSchema,
        annotations: RO,
      },
      (args, ctx) =>
        withMdl(ctx.mcpReq.signal, (mdl) => {
          const cube = mdl.describeCube(args.name);
          return cube
            ? jsonContent(cube)
            : toolError('CUBE_NOT_FOUND', `未找到指标立方体「${args.name}」，请先调用 list_cubes 查看可用名称`);
        }),
    );

    server.registerTool(
      'get_instructions',
      {
        description: 'Read business rules, domain glossary, metric definitions and caveats for this data domain.',
        inputSchema: z.strictObject({}),
        annotations: RO,
      },
      (_args, ctx) =>
        runTimed(
          ctx.mcpReq.signal,
          'CONTEXT_UNAVAILABLE',
          '业务口径读取失败、超时或已取消，请稍后重试',
          async (sig) => {
            const online = await loadOnline(sig);
            if (!online) return toolError('no_online_version', '数据域没有可用的线上版本');
            const { rules, glossary, metrics, caveats } = extractWrenProjectContext(online.version.projectFiles);
            return jsonContent({ rules, glossary, metrics, caveats });
          },
        ),
    );

    server.registerTool(
      'recall_queries',
      {
        description: 'Search or list verified NL-to-SQL example queries documented in this data domain.',
        inputSchema: recallSchema,
        annotations: RO,
      },
      (args, ctx) =>
        runTimed(
          ctx.mcpReq.signal,
          'CONTEXT_UNAVAILABLE',
          '样例 SQL 检索失败、超时或已取消，请稍后重试',
          async (sig) => {
            const online = await loadOnline(sig);
            if (!online) return toolError('no_online_version', '数据域没有可用的线上版本');
            const context = extractWrenProjectContext(online.version.projectFiles);
            return jsonContent(searchSqlExamples(context.queries, args.query, args.limit));
          },
        ),
    );

    server.registerTool(
      'list_functions',
      {
        description: 'List SQL scalar and aggregate functions supported by this data domain datasource.',
        inputSchema: z.strictObject({}),
        annotations: RO,
      },
      (_args, ctx) =>
        runTimed(ctx.mcpReq.signal, 'QUERY_UNAVAILABLE', '函数列表获取失败、超时或已取消，请稍后重试', async (sig) => {
          const online = await loadOnline(sig);
          if (!online) return toolError('no_online_version', '数据域没有可用的线上版本');
          if (!inp.wrenRuntimeUrl) return toolError('QUERY_UNAVAILABLE', '数据查询服务未配置');
          const res = await callWren(
            inp.wrenRuntimeUrl,
            '/list-functions',
            '函数列表',
            15_000,
            { mdlManifest: online.mdlManifest, datasource: online.domain.datasource },
            wrenListFunctionsSchema,
            sig,
          );
          if (res.kind === 'unavailable') return toolError('QUERY_UNAVAILABLE', res.error);
          if (!res.data.ok) return toolError('QUERY_UNAVAILABLE', res.data.error);
          return jsonContent(
            capJsonArray(res.data.functions, (functions, truncated) => ({ functions, truncated }), false),
          );
        }),
    );

    server.registerTool(
      'get_mdl',
      {
        description:
          'Read the raw published MDL manifest JSON of this data domain. For large domains, prefer list_models and describe_model to keep context concise.',
        inputSchema: z.strictObject({}),
        annotations: RO,
      },
      (_args, ctx) =>
        runTimed(ctx.mcpReq.signal, 'MDL_UNAVAILABLE', '数据模型读取失败、超时或已取消，请稍后重试', async (sig) => {
          const online = await loadOnline(sig);
          if (!online) return toolError('no_online_version', '数据域没有可用的线上版本');
          return { content: [{ type: 'text', text: formatRawMdlText(online.mdlManifest) }] };
        }),
    );

    return server;
  });
}
