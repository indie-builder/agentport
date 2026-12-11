import { serversContract } from '@agentport/contract/servers';
import { fail, isAppError, NOT_FOUND_MESSAGES, parseMcpJson, parseOpenApiDocument } from '@agentport/core';
import { assertSafeUrl, assertServerEndpoint } from '@agentport/core/net-guard';
import { repo as dbRepo } from '@agentport/db';
import {
  type ApiToolInput,
  apiToolInputSchema,
  type ConnectorCatalogItem,
  connectorCatalogSchema,
  maskSecret,
  mcpEndpointPath,
  type PermissionId,
  type ResourceAccessLevel,
  type ServerTestResult,
  serverTestResultSchema,
} from '@agentport/shared';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';

import { requireResource, requireUser, resourceAccessFilter } from '../../http/access.js';
import { domainAudit } from '../../http/audit.js';
import { actorOf, type RequestContext } from '../../http/context.js';
import { isPgCode, rethrowConflict } from '../../http/errors.js';
import { routerFor } from '../../http/orpc.js';
import { cursorOption, requireCursorPage } from '../../http/pagination.js';
import { checkOutboundToolArgs } from '../security/outbound-policy.js';
import { buildGeneratedServer } from './generated.js';
import * as repo from './repo.js';
import { testConnection, testStdioInSandbox } from './test-connection.js';

const auditSrv = domainAudit('server');
const IMPORT_WARNINGS = ['仅导入连接配置；未测试连接或执行命令，请检查后再使用。'];
const NAME_CONFLICT = '该名称已被其他 MCP Server 占用，请换一个';
const REVIEWED_AT = '2026-10-23';

const catalogRows = [
  'h|context7|Context7|按库/框架拉取最新官方文档与示例，避免模型用过时知识回答。|https://mcp.context7.com/mcp|https://github.com/upstash/context7',
  'h|deepwiki|DeepWiki|对公开 GitHub 仓库生成可查询的维基式文档问答。|https://mcp.deepwiki.com/mcp|https://docs.devin.ai/work-with-devin/deepwiki-mcp',
  'h|notion|Notion|读取与检索 Notion 页面、数据库，辅助写作与知识整理。|https://mcp.notion.com/mcp|https://developers.notion.com/docs/mcp',
  'h|linear|Linear|查询与创建 Linear issue、项目与团队信息。|https://mcp.linear.app/mcp|https://linear.app/docs/mcp',
  'h|sentry|Sentry|查询错误、性能与发布相关信息，辅助排障。|https://mcp.sentry.dev/mcp|https://docs.sentry.io/product/sentry-mcp/',
  'h|supabase|Supabase|查询 Supabase 项目、表结构与数据（需对应项目权限）。|https://mcp.supabase.com/mcp|https://supabase.com/docs/guides/getting-started/mcp',
  'h|stripe|Stripe|查询客户、支付与产品等 Stripe 资源（需 API 凭证）。|https://mcp.stripe.com|https://docs.stripe.com/mcp',
  'h|huggingface|Hugging Face|搜索模型、数据集与 Spaces。|https://huggingface.co/mcp|https://huggingface.co/settings/mcp',
  's|fetch|Fetch（官方参考）|抓取网页并转 Markdown；stdio 参考服务器，测试连接会在沙盒执行命令。|uvx|mcp-server-fetch|https://github.com/modelcontextprotocol/servers/tree/main/src/fetch',
  's|memory|Memory（官方参考）|基于知识图谱的持久记忆；stdio 参考服务器，测试连接会在沙盒执行命令。|npx|-y,@modelcontextprotocol/server-memory|https://github.com/modelcontextprotocol/servers/tree/main/src/memory',
];
const connectorCatalog: ConnectorCatalogItem[] = catalogRows.map((row) => {
  const [t, slug = '', name = '', description = '', a = '', b = '', c = ''] = row.split('|');
  return t === 'h'
    ? {
        slug,
        name,
        description,
        kind: 'http' as const,
        url: a,
        sourceUrl: b,
        reviewedAt: REVIEWED_AT,
      }
    : {
        slug,
        name,
        description,
        kind: 'stdio' as const,
        command: a,
        args: b.split(','),
        sourceUrl: c,
        reviewedAt: REVIEWED_AT,
      };
});

const notFound = (w: 'server' | 'tool'): never => fail('NOT_FOUND', NOT_FOUND_MESSAGES[w]);
const authSrv = async (ctx: RequestContext, id: string, p: PermissionId, lv: ResourceAccessLevel) =>
  requireResource(ctx, await dbRepo.servers.getServer(ctx.db, id), p, 'server', lv, NOT_FOUND_MESSAGES.server);
const assertNotManaged = (kind: string) => {
  if (kind === 'knowledge' || kind === 'data_domain')
    fail('FORBIDDEN', kind === 'knowledge' ? '知识库连接由知识库设置管理' : '数据域连接由数据域设置管理');
};
const assertEndpoint = async (ctx: RequestContext, kind: string, url?: string, baseUrl?: string) => {
  if (kind === 'http' && url !== undefined) await assertSafeUrl(url, ctx.config.NODE_ENV);
  else if (kind === 'generated' && baseUrl !== undefined)
    await assertServerEndpoint(baseUrl, {
      nodeEnv: ctx.config.NODE_ENV,
      allowlist: ctx.config.GENERATED_PRIVATE_HOST_ALLOWLIST,
    });
};

const os = routerFor(serversContract);
export const serversRouter = os.router({
  list: os.list.handler(async ({ input, context: ctx }) => {
    const access = await resourceAccessFilter(ctx, 'servers.read', 'server', 'read');
    return requireCursorPage(
      await repo.listServerPage(ctx.db, ctx.config.APP_SECRET_KEY, {
        access,
        ...cursorOption(input.query.cursor),
        limit: input.query.limit,
      }),
    );
  }),
  catalog: os.catalog.handler(() => connectorCatalogSchema.parse(connectorCatalog)),
  create: os.create.handler(async ({ input: { body }, context: ctx }) => {
    try {
      await assertEndpoint(
        ctx,
        body.kind,
        body.kind === 'http' ? body.url : undefined,
        body.kind === 'generated' ? body.baseUrl : undefined,
      );
      const created = await repo.createServer(ctx.db, body, ctx.config.APP_SECRET_KEY, requireUser(ctx).businessId);
      await auditSrv(ctx, 'created', created.id, body);
      return created;
    } catch (err) {
      rethrowConflict(err, NAME_CONFLICT);
    }
  }),
  importFile: os.importFile.handler(async ({ input, context: ctx }) => {
    let inputs: ReturnType<typeof parseMcpJson>;
    try {
      inputs = parseMcpJson(input.body.mcpJson);
    } catch (err) {
      if (!isAppError(err)) throw err;
      fail('INVALID_INPUT', err.message, { path: '/mcpJson' });
    }
    for (const item of inputs) if (item.kind === 'http') await assertSafeUrl(item.url, ctx.config.NODE_ENV);
    try {
      const servers = await repo.createServers(ctx.db, inputs, ctx.config.APP_SECRET_KEY, requireUser(ctx).businessId);
      await dbRepo.audit.writeAudit(ctx.db, ctx.log, {
        actor: actorOf(ctx),
        action: 'server.imported',
        input: { count: servers.length, names: servers.map((s) => s.name) },
        status: 'ok',
        requestId: ctx.requestId,
      });
      return { servers, warnings: IMPORT_WARNINGS };
    } catch (err) {
      rethrowConflict(err, NAME_CONFLICT);
    }
  }),
  get: os.get.handler(async ({ input, context: ctx }) =>
    repo.maskServer(
      await repo.toApiServer(await authSrv(ctx, input.params.id, 'servers.read', 'read'), ctx.config.APP_SECRET_KEY),
    ),
  ),
  token: os.token.handler(async ({ input, context: ctx }) => {
    const row = await authSrv(ctx, input.params.id, 'servers.tokens.read', 'manage');
    if (row.kind !== 'generated')
      return fail('INVALID_INPUT', '只有平台生成的 Server 才有访问 token；其他类型请在连接配置里填写上游凭据');
    return {
      maskedToken: maskSecret(await repo.getMcpToken(ctx.db, row.id)),
      endpoint: `${ctx.config.SELF_URL}${mcpEndpointPath(row.id)}`,
    };
  }),
  rotateToken: os.rotateToken.handler(async ({ input, context: ctx }) => {
    const row = await authSrv(ctx, input.params.id, 'servers.tokens.rotate', 'manage');
    if (row.kind !== 'generated')
      return fail('INVALID_INPUT', '只有平台生成的 Server 才能轮换 token；其他类型请在连接配置里更新上游凭据');
    const token = await repo.rotateMcpToken(ctx.db, row.id);
    if (!token) return notFound('server');
    await auditSrv(ctx, 'token.rotated', row.id);
    return { token, endpoint: `${ctx.config.SELF_URL}${mcpEndpointPath(row.id)}` };
  }),
  update: os.update.handler(
    async ({
      input: {
        params: { id },
        body,
      },
      context: ctx,
    }) => {
      try {
        const row = await authSrv(ctx, id, 'servers.update', 'manage');
        assertNotManaged(row.kind);
        await assertEndpoint(ctx, row.kind, body.url, body.baseUrl);
        const updated = await repo.updateServer(
          ctx.db,
          id,
          body,
          ctx.config.APP_SECRET_KEY,
          body.expectedUpdatedAt === undefined ? undefined : new Date(body.expectedUpdatedAt),
        );
        if (!updated) return notFound('server');
        await auditSrv(ctx, 'updated', updated.id, body);
        return updated;
      } catch (err) {
        rethrowConflict(err, NAME_CONFLICT);
      }
    },
  ),
  delete: os.delete.handler(async ({ input, context: ctx }) => {
    const row = await authSrv(ctx, input.params.id, 'servers.delete', 'manage');
    assertNotManaged(row.kind);
    if (!(await dbRepo.servers.deleteServer(ctx.db, input.params.id))) return notFound('server');
    await auditSrv(ctx, 'deleted', input.params.id);
  }),
  impact: os.impact.handler(async ({ input, context: ctx }) => {
    const row = await authSrv(ctx, input.params.id, 'servers.delete', 'manage');
    const { businessId, grants } = requireUser(ctx);
    const [bound, toolCount] = await Promise.all([
      dbRepo.agents.listServerBoundAgents(ctx.db, row.id, {
        businessId,
        scopes: grants.filter((g) => g.permissionId === 'agents.read').map((g) => g.scope),
      }),
      dbRepo.servers.countApiTools(ctx.db, row.id),
    ]);
    return { ...bound, toolCount };
  }),
  test: os.test.handler(async ({ input, context: ctx }) => {
    const server = await repo.toApiServer(
      await authSrv(ctx, input.params.id, 'servers.test', 'read'),
      ctx.config.APP_SECRET_KEY,
    );
    if (server.kind === 'data_domain') return fail('FORBIDDEN', '数据域连接由数据域设置管理，不能直接测试连接');
    const envId = input.body?.runtimeEnvironmentId;
    if (envId != null && server.kind !== 'stdio')
      return fail('INVALID_INPUT', '从平台侧发起的连接不使用运行环境；运行环境仅用于 stdio 连接测试');
    if (envId != null) {
      await requireResource(
        ctx,
        await dbRepo.platform.getRuntimeEnvironmentRow(ctx.db, envId),
        'runtime_environments.read',
        'runtime_environment',
        'read',
        NOT_FOUND_MESSAGES.runtimeEnvironment,
      );
    }
    const res: ServerTestResult & { stderr?: string } =
      server.kind === 'stdio'
        ? await testStdioInSandbox(server.id, ctx.log, {
            redisUrl: ctx.config.REDIS_URL,
            ...(envId == null ? {} : { runtimeEnvironmentId: envId }),
          })
        : await testConnection(
            server,
            ctx.config.NODE_ENV,
            server.kind === 'generated'
              ? {
                  baseUrl: ctx.config.SELF_URL,
                  token: (await repo.getMcpToken(ctx.db, server.id)) ?? '',
                }
              : undefined,
            ctx.log,
            ctx.config.GENERATED_PRIVATE_HOST_ALLOWLIST,
          );
    await dbRepo.audit.writeAudit(ctx.db, ctx.log, {
      actor: actorOf(ctx),
      action: 'mcp.server.tested',
      target: server.id,
      input: {
        kind: server.kind,
        name: server.name,
        ...(res.ok
          ? { tools: res.tools.length }
          : {
              error: res.error ?? 'connection failed',
              ...('stderr' in res && res.stderr ? { stderr: res.stderr } : {}),
            }),
      },
      status: res.ok ? 'ok' : 'error',
      durationMs: res.durationMs,
      requestId: ctx.requestId,
    });
    await dbRepo.servers.recordTestResult(
      ctx.db,
      server.id,
      res.ok,
      res.ok ? res.tools.length : null,
      res.runtimeEnvironment ?? null,
    );
    if (res.ok && server.kind === 'http') await dbRepo.chat.cacheServerToolCatalog(ctx.db, server.id, res.tools);
    return serverTestResultSchema.parse(res);
  }),
  tools: {
    list: os.tools.list.handler(async ({ input, context: ctx }) => {
      await requireResource(
        ctx,
        await dbRepo.servers.getServerAccessRow(ctx.db, input.params.id),
        'servers.read',
        'server',
        'read',
        NOT_FOUND_MESSAGES.server,
      );
      return repo.listTools(ctx.db, input.params.id);
    }),
    create: os.tools.create.handler(
      async ({
        input: {
          params: { id },
          body,
        },
        context: ctx,
      }) => {
        if ((await authSrv(ctx, id, 'servers.tools.manage', 'manage')).kind !== 'generated')
          return fail('INVALID_INPUT', '只有平台生成的 Server 才能添加 HTTP 工具；其他类型请直接连接上游 MCP 端点');
        try {
          const tool = repo.toApiTool(
            await dbRepo.servers.createApiTool(ctx.db, {
              ...body,
              serverId: id,
              outputSchema: body.outputSchema ?? null,
            }),
          );
          await auditSrv(ctx, 'tool.created', id, { name: body.name, method: body.method });
          return tool;
        } catch (err) {
          rethrowConflict(err, NAME_CONFLICT);
        }
      },
    ),
    previewOpenApi: os.tools.previewOpenApi.handler(async ({ input, context: ctx }) => {
      if ((await authSrv(ctx, input.params.id, 'servers.tools.manage', 'manage')).kind !== 'generated')
        return fail('INVALID_INPUT', '仅 generated 连接器支持 OpenAPI 导入');
      const { tools, warnings } = parseOpenApiDocument(input.body.spec);
      return { tools, warnings, total: tools.length };
    }),
    importOpenApi: os.tools.importOpenApi.handler(
      async ({
        input: {
          params: { id },
          body,
        },
        context: ctx,
      }) => {
        if ((await authSrv(ctx, id, 'servers.tools.manage', 'manage')).kind !== 'generated')
          return fail('INVALID_INPUT', '仅 generated 连接器支持 OpenAPI 导入');
        const { tools, warnings } = parseOpenApiDocument(body.spec);
        const sel = body.selectedNames ? new Set(body.selectedNames) : undefined;
        const inputs: ApiToolInput[] = [];
        for (const t of tools) {
          if (sel && !sel.has(t.name)) continue;
          const p = apiToolInputSchema.safeParse(t);
          if (!p.success)
            return fail(
              'INVALID_INPUT',
              `工具「${t.name}」的 OpenAPI 定义无效：${p.error.issues[0]?.message ?? '校验失败'}`,
            );
          inputs.push(p.data);
        }
        try {
          const created = (await dbRepo.servers.createApiTools(ctx.db, id, inputs)).map(repo.toApiTool);
          await auditSrv(ctx, 'tools.imported', id, { count: created.length });
          return { created, warnings };
        } catch (err) {
          if (isPgCode(err, '23505')) return fail('CONFLICT', '工具名已被同一连接器占用，请先删除同名工具再导入');
          throw err;
        }
      },
    ),
    batchSetEnabled: os.tools.batchSetEnabled.handler(
      async ({
        input: {
          params: { id },
          body,
        },
        context: ctx,
      }) => {
        if ((await authSrv(ctx, id, 'servers.tools.manage', 'manage')).kind !== 'generated')
          return fail('INVALID_INPUT', '仅 generated 连接器支持工具管理');
        let updated = 0;
        for (const toolId of body.toolIds) {
          if (await dbRepo.servers.updateApiTool(ctx.db, id, toolId, { enabled: body.enabled })) updated += 1;
        }
        await auditSrv(ctx, 'tools.batch-enabled', id, { updated, enabled: body.enabled });
        return { updated };
      },
    ),
    testInvoke: os.tools.testInvoke.handler(
      async ({
        input: {
          params: { id, toolId },
          body,
        },
        context: ctx,
      }) => {
        const server = await repo.toApiServer(
          await authSrv(ctx, id, 'servers.tools.manage', 'manage'),
          ctx.config.APP_SECRET_KEY,
        );
        if (server.kind !== 'generated') return fail('INVALID_INPUT', '仅 generated 连接器支持工具测试');
        const tool = (await repo.listTools(ctx.db, id)).find((e) => e.id === toolId);
        if (!tool) return notFound('tool');
        const built = buildGeneratedServer({
          name: server.name,
          baseUrl: server.baseUrl,
          headers: server.headers,
          tools: [
            {
              ...tool,
              enabled: true,
              approvalMode: tool.approvalMode === 'deny' ? 'deny' : 'allow',
            },
          ],
          nodeEnv: ctx.config.NODE_ENV,
          privateHostAllowlist: ctx.config.GENERATED_PRIVATE_HOST_ALLOWLIST,
          checkOutbound: (toolName, args) =>
            checkOutboundToolArgs({
              db: ctx.db,
              agentId: null,
              runId: null,
              sourceId: `${id}/${toolName}`,
              args,
            }),
        });
        const [cSide, sSide] = InMemoryTransport.createLinkedPair();
        await built.connect(sSide);
        const client = new Client({ name: 'agentport-tools-test', version: '0.1.0' });
        const started = Date.now();
        let ok = false;
        try {
          await client.connect(cSide);
          const r = await client.callTool({ name: tool.name, arguments: body.args }, { timeout: 35_000 });
          const text = r.content?.filter((i) => i.type === 'text').map((i) => i.text ?? '')[0];
          ok = r.isError !== true;
          return {
            ok,
            ...(text === undefined ? {} : { text }),
            isError: r.isError === true,
            durationMs: Date.now() - started,
          };
        } catch (err) {
          return {
            ok: false,
            error: err instanceof Error ? err.message : '工具调用失败',
            durationMs: Date.now() - started,
          };
        } finally {
          await dbRepo.audit.writeAudit(ctx.db, ctx.log, {
            actor: actorOf(ctx),
            action: 'server.tools.test-invoked',
            target: `${id}/${toolId}`,
            input: { ok, durationMs: Date.now() - started },
            status: ok ? 'ok' : 'error',
            requestId: ctx.requestId,
          });
          await client.close().catch(() => undefined);
          await built.close().catch(() => undefined);
        }
      },
    ),
    update: os.tools.update.handler(
      async ({
        input: {
          params: { id, toolId },
          body,
        },
        context: ctx,
      }) => {
        if ((await authSrv(ctx, id, 'servers.tools.manage', 'manage')).kind === 'data_domain')
          return fail('FORBIDDEN', '数据域连接不支持工具管理');
        const patch: dbRepo.servers.ApiToolPatch = {
          ...body,
          ...('outputSchema' in body ? { outputSchema: body.outputSchema ?? null } : {}),
        };
        const before = (await repo.listTools(ctx.db, id)).find((t) => t.id === toolId);
        let row: dbRepo.servers.ApiToolRow | null;
        try {
          row = await dbRepo.servers.updateApiTool(ctx.db, id, toolId, patch);
        } catch (err) {
          if (isPgCode(err, '23505')) return fail('CONFLICT', '该工具名已被同一连接器下的其他工具占用，请换一个');
          throw err;
        }
        if (!row) return notFound('tool');
        const tool = repo.toApiTool(row);
        await auditSrv(ctx, 'tool.updated', id, { toolId, name: tool.name, ...patch });
        if (body.approvalMode !== undefined && before && before.approvalMode !== tool.approvalMode) {
          await dbRepo.audit.writeAudit(ctx.db, ctx.log, {
            actor: actorOf(ctx),
            action: 'server.tool.approval_mode.changed',
            target: id,
            input: { toolId, toolName: tool.name },
            detail: {
              toolId,
              toolName: tool.name,
              from: before.approvalMode,
              to: tool.approvalMode,
            },
            status: 'ok',
            requestId: ctx.requestId,
          });
        }
        return tool;
      },
    ),
    delete: os.tools.delete.handler(
      async ({
        input: {
          params: { id, toolId },
        },
        context: ctx,
      }) => {
        const srv = await authSrv(ctx, id, 'servers.tools.manage', 'manage');
        if (srv.kind === 'data_domain') return fail('FORBIDDEN', '数据域连接不支持工具管理');
        const deleted = await ctx.db.transaction(async (tx) => {
          const captured = await dbRepo.servers.deleteApiTool(tx, id, toolId);
          if (!captured) return null;
          const { tool, policies } = captured;
          const actor = actorOf(ctx);
          const voidedIds = await dbRepo.runs.voidPendingToolApprovals(
            tx,
            id,
            [tool.name, `mcp__${srv.name}__${tool.name}`],
            actor,
          );
          await dbRepo.audit.writeAuditInTx(tx, {
            actor,
            action: 'server.tool.deleted',
            target: id,
            input: { toolId, toolName: tool.name },
            detail: {
              toolId,
              toolName: tool.name,
              deletedPoliciesCount: String(policies.length),
              deletedPolicies: JSON.stringify(
                policies.map((p) => ({
                  id: p.id,
                  serverId: p.serverId,
                  agentId: p.agentId,
                  toolId: p.toolId,
                  role: p.role,
                  httpMethod: p.httpMethod,
                  pathTemplate: p.pathTemplate,
                  approvalMode: p.approvalMode,
                  enabled: p.enabled,
                  version: p.version,
                })),
              ),
              voidedApprovalsCount: String(voidedIds.length),
              voidedApprovalIds: JSON.stringify(voidedIds),
            },
            status: 'ok',
            requestId: ctx.requestId,
          });
          return tool;
        });
        if (!deleted) return notFound('tool');
      },
    ),
  },
});
