import { decryptSecrets, isAppError } from '@agentport/core';
import type { Logger } from '@agentport/core/logger';
import { type Database, repo } from '@agentport/db';
import type { CallToolResult, McpHttpHandler, StandardSchemaWithJSON } from '@modelcontextprotocol/server';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { toolError } from '../../lib/mcp.js';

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
const queryResSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    columns: z.array(z.string()).max(200),
    rows: z.array(z.array(z.json())).max(10_000),
    rowCount: z.number().int().min(0).max(10_000),
    truncated: z.boolean(),
  }),
  z.object({ ok: z.literal(false) }),
]);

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

  const recordQuery = async (e: {
    sql: string;
    versionId: string | null;
    rowCount: number | null;
    succeeded: boolean;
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
        durationMs: e.durationMs,
      })
      .then(() => true)
      .catch(() => {
        log.warn({ dataDomainId: domId, runId }, 'data domain query log write failed');
        return false;
      });
    if (ok)
      await repo.governance
        .notifyDataDomainQueryQuota(db, domId)
        .catch(() => log.warn({ dataDomainId: domId, runId }, 'data domain query quota notification failed'));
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
          await recordQuery({
            sql: s.success ? s.data.sql : '',
            versionId: null,
            rowCount: null,
            succeeded: false,
            durationMs: 0,
            actorBusinessId: await repo.runs.getRunInitiator(db, runId).catch(() => null),
          });
          return { issues: [{ message: 'INVALID_INPUT: 仅允许 sql 和 maxRows 查询参数' }] };
        },
      },
    };

    server.registerTool(
      'run_sql',
      {
        description:
          'Run read-only SQL against the published models of this bound data domain. Use get_mdl to discover models and columns first. Identity and row access are resolved by the server from the current run; do not pass session properties. Returns columns, rows, rowCount and truncated.',
        inputSchema: auditedInput,
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
      async (args, ctx) => {
        try {
          await repo.governance.assertDataDomainQueryQuota(db, domId);
        } catch (err) {
          if (isAppError(err) && err.code === 'BUDGET_EXCEEDED') return toolError('BUDGET_EXCEEDED', err.message);
          throw err;
        }
        const started = Date.now();
        let versionId: string | null = null;
        let rowCount: number | null = null;
        const actor = await repo.runs.getRunInitiator(db, runId).catch(() => null);
        if ((await repo.platform.getDataDomain(db, domId))?.queryApprovalMode === 'all') {
          const sqlHash = new Bun.CryptoHasher('sha256').update(args.sql.trim()).digest('hex');
          const latest = await repo.platform.getLatestDataDomainQueryApproval(db, {
            dataDomainId: domId,
            runId,
            sqlHash,
          });
          const pending = (approvalId: string, message: string): CallToolResult => ({
            content: [
              {
                type: 'text',
                text: JSON.stringify({ status: 'pending_approval', approvalId, message }),
              },
            ],
          });
          if (latest?.status !== 'approved') {
            let res: CallToolResult;
            if (latest?.status === 'pending') res = pending(latest.id, '查询待审批，请审批通过后重试相同 SQL');
            else if (latest?.status === 'rejected')
              res = toolError(
                'QUERY_REJECTED',
                `查询已被审批拒绝${latest.decisionNote ? `：${latest.decisionNote}` : ''}`,
              );
            else {
              const created = await repo.platform.requestDataDomainQueryApproval(db, {
                dataDomainId: domId,
                serverId,
                runId,
                actorBusinessId: actor,
                sqlText: args.sql,
                sqlHash,
              });
              await repo.audit.writeAudit(db, warn('data domain approval audit write failed'), {
                actor: runId,
                actorKind: 'agent',
                action: 'data_domain.query.approval_requested',
                target: created.id,
                status: 'ok',
                durationMs: 0,
                input: {
                  dataDomainId: domId,
                  serverId,
                  sqlHash,
                  sqlSummary: args.sql.slice(0, 500),
                },
              });
              res = pending(created.id, '查询已提交审批，请审批通过后重试相同 SQL');
            }
            await recordQuery({
              sql: args.sql,
              versionId: null,
              rowCount: null,
              succeeded: false,
              durationMs: Date.now() - started,
              actorBusinessId: actor,
            });
            return res;
          }
        }
        const result = await runTimed(
          ctx.mcpReq.signal,
          'QUERY_FAILED',
          '数据查询失败、超时或已取消，请稍后重试',
          async (sig) => {
            const online = await loadOnline(sig);
            if (!online) return toolError('no_online_version', '数据域没有可用的线上版本');
            versionId = online.version.id;
            if (!inp.wrenRuntimeUrl) return toolError('QUERY_UNAVAILABLE', '数据查询服务未配置');
            sig.throwIfAborted();
            const properties = actor
              ? ((await repo.platform.resolveDataDomainSessionProperties(db, domId, actor)) ?? {})
              : {};
            sig.throwIfAborted();
            const connection = await decryptSecrets(online.domain.connectionEncrypted, inp.secretKey);
            const response = await fetch(`${inp.wrenRuntimeUrl.replace(/\/+$/, '')}/query`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                mdlManifest: online.mdlManifest,
                datasource: online.domain.datasource,
                connection,
                sql: args.sql,
                maxRows: args.maxRows,
                properties,
              }),
              signal: sig,
            });
            if (!response.ok) return toolError('QUERY_FAILED', '数据查询服务请求失败');
            const res = queryResSchema.parse(await response.json());
            sig.throwIfAborted();
            if (!res.ok) return toolError('QUERY_FAILED', '查询失败，请检查 SQL 或联系数据域管理员');
            const { columns, rows, truncated } = res;
            if (
              res.rowCount !== rows.length ||
              rows.length > args.maxRows ||
              rows.some((r) => r.length !== columns.length)
            )
              return toolError('QUERY_FAILED', '数据查询服务响应异常');
            rowCount = res.rowCount;
            return {
              content: [
                {
                  type: 'text' as const,
                  text: JSON.stringify({ columns, rows, rowCount, truncated }),
                },
              ],
            };
          },
        );
        const succeeded = result.isError !== true;
        await recordQuery({
          sql: args.sql,
          versionId,
          rowCount,
          succeeded,
          durationMs: Date.now() - started,
          actorBusinessId: actor,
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
      },
    );

    server.registerTool(
      'get_mdl',
      {
        description:
          'Read the current published MDL manifest of this bound data domain to discover semantic models, columns and relationships before writing SQL.',
        inputSchema: z.strictObject({}),
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
      (_args, ctx) =>
        runTimed(ctx.mcpReq.signal, 'MDL_UNAVAILABLE', '数据模型读取失败、超时或已取消，请稍后重试', async (sig) => {
          const online = await loadOnline(sig);
          return online
            ? { content: [{ type: 'text', text: online.mdlManifest }] }
            : toolError('no_online_version', '数据域没有可用的线上版本');
        }),
    );
    return server;
  });
}
