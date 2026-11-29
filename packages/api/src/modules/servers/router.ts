import { serversContract } from '@agentport/contract/servers';
import * as core from '@agentport/core';
import { assertSafeUrl, assertServerEndpoint } from '@agentport/core/net-guard';
import { repo as dbRepo } from '@agentport/db';
import * as sp from '@agentport/shared';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { implement } from '@orpc/server';
import { requireUser, resourceAccessFilter } from '../../http/access.js';
import { actorOf, type RequestContext } from '../../http/context.js';
import { isPgCode, rethrowConflict } from '../../http/errors.js';
import { cursorOption, requireCursorPage } from '../../http/pagination.js';
import { loadAuthorizedResource, loadOrNotFound } from '../../http/route-helpers.js';
import { checkOutboundToolArgs } from '../security/outbound-policy.js';
import { connectorCatalog } from './connector-catalog-data.js';
import { buildGeneratedServer } from './generated.js';
import * as repo from './repo.js';
import { testConnection, testStdioInSandbox } from './test-connection.js';

const NAME_CONFLICT = '该名称已被其他 MCP Server 占用，请换一个';
const OPENAPI_GENERATED_ONLY = '仅 generated 连接器支持 OpenAPI 导入';
const TOOL_NOT_FOUND = '工具不存在';
type ServerRow = dbRepo.servers.ServerRow;

const authRes = <T extends { id: string; ownerBusinessId: string | null }>(
  c: RequestContext,
  load: () => Promise<T | null>,
  p: sp.PermissionId,
  l: sp.ResourceAccessLevel,
) =>
  loadAuthorizedResource({
    context: c,
    load,
    permissionId: p,
    kind: 'server',
    level: l,
    resource: 'server',
  });

const authSrv = (c: RequestContext, id: string, p: sp.PermissionId, l: sp.ResourceAccessLevel) =>
  authRes(c, () => dbRepo.servers.getServer(c.db, id), p, l);

const audit = (
  c: RequestContext,
  action: string,
  target: string | undefined,
  input?: unknown,
  extra?: { status?: 'ok' | 'error'; durationMs?: number; detail?: Record<string, unknown> },
) =>
  dbRepo.audit.writeAudit(c.db, c.log, {
    actor: actorOf(c),
    action,
    ...(target === undefined ? {} : { target }),
    ...(input === undefined ? {} : { input }),
    ...(extra?.detail === undefined ? {} : { detail: extra.detail }),
    ...(extra?.durationMs === undefined ? {} : { durationMs: extra.durationMs }),
    status: extra?.status ?? 'ok',
    requestId: c.requestId,
  });

const assertGenerated = (row: { kind: string }, msg: string) => {
  if (row.kind !== 'generated') core.fail('INVALID_INPUT', msg);
};
const assertMutable = (row: { kind: string }) => {
  if (row.kind === 'knowledge') core.fail('FORBIDDEN', '知识库连接由知识库设置管理');
  if (row.kind === 'data_domain') core.fail('FORBIDDEN', '数据域连接由数据域设置管理');
};

async function assertServerUrl(
  kind: string,
  url: string | undefined,
  cfg: RequestContext['config'],
) {
  if (!url) return;
  if (kind === 'http') await assertSafeUrl(url, cfg.NODE_ENV);
  else if (kind === 'generated')
    await assertServerEndpoint(url, {
      nodeEnv: cfg.NODE_ENV,
      allowlist: cfg.GENERATED_PRIVATE_HOST_ALLOWLIST,
    });
}

async function authGen(c: RequestContext, id: string, msg: string) {
  const row = await authSrv(c, id, 'servers.tools.manage', 'manage');
  assertGenerated(row, msg);
  return row;
}

async function authToolSrv(c: RequestContext, id: string) {
  const row = await authSrv(c, id, 'servers.tools.manage', 'manage');
  if (row.kind === 'data_domain') core.fail('FORBIDDEN', '数据域连接不支持工具管理');
  return row;
}

async function withNameConflict<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    rethrowConflict(err, NAME_CONFLICT);
  }
}

async function runServerTest(c: RequestContext, id: string, envId?: string | null) {
  const row = await authSrv(c, id, 'servers.test', 'read');
  const server = await repo.toApiServer(row, c.config.APP_SECRET_KEY);
  if (server.kind === 'data_domain')
    core.fail('FORBIDDEN', '数据域连接由数据域设置管理，不能直接测试连接');
  if (envId != null && server.kind !== 'stdio')
    core.fail('INVALID_INPUT', '从平台侧发起的连接不使用运行环境；运行环境仅用于 stdio 连接测试');
  if (envId != null && server.kind === 'stdio')
    await loadAuthorizedResource({
      context: c,
      load: () => dbRepo.runtimeEnvironments.getRuntimeEnvironmentRow(c.db, envId),
      permissionId: 'runtime_environments.read',
      kind: 'runtime_environment',
      level: 'read',
      resource: 'runtimeEnvironment',
    });
  const cfg = c.config;
  const genOpts =
    server.kind === 'generated'
      ? { baseUrl: cfg.SELF_URL, token: (await repo.getMcpToken(c.db, server.id)) ?? '' }
      : undefined;
  const result: sp.ServerTestResult & { stderr?: string } =
    server.kind === 'stdio'
      ? await testStdioInSandbox(server.id, c.log, {
          redisUrl: cfg.REDIS_URL,
          ...(envId == null ? {} : { runtimeEnvironmentId: envId }),
        })
      : await testConnection(
          server,
          cfg.NODE_ENV,
          genOpts,
          c.log,
          cfg.GENERATED_PRIVATE_HOST_ALLOWLIST,
        );
  const detail = result.ok
    ? { tools: result.tools.length }
    : {
        error: result.error ?? 'connection failed',
        ...('stderr' in result && result.stderr ? { stderr: result.stderr } : {}),
      };
  await audit(
    c,
    'mcp.server.tested',
    server.id,
    { kind: server.kind, name: server.name, ...detail },
    { status: result.ok ? 'ok' : 'error', durationMs: result.durationMs },
  );
  await dbRepo.servers.recordTestResult(
    c.db,
    server.id,
    result.ok,
    result.ok ? result.tools.length : null,
    result.runtimeEnvironment ?? null,
  );
  if (result.ok && server.kind === 'http')
    await dbRepo.openui.cacheServerToolCatalog(c.db, server.id, result.tools);
  return sp.serverTestResultSchema.parse(result);
}

async function runToolTestInvoke(
  c: RequestContext,
  id: string,
  toolId: string,
  args: Record<string, unknown>,
) {
  const row = await authSrv(c, id, 'servers.tools.manage', 'manage');
  const server = await repo.toApiServer(row, c.config.APP_SECRET_KEY);
  if (server.kind !== 'generated') core.fail('INVALID_INPUT', '仅 generated 连接器支持工具测试');
  const tool = loadOrNotFound(
    (await repo.listTools(c.db, id)).find((e) => e.id === toolId),
    'tool',
  );
  const allowMode = tool.approvalMode === 'deny' ? ('deny' as const) : ('allow' as const);
  const built = buildGeneratedServer({
    name: server.name,
    baseUrl: server.baseUrl,
    headers: server.headers,
    tools: [{ ...tool, enabled: true, approvalMode: allowMode }],
    nodeEnv: c.config.NODE_ENV,
    privateHostAllowlist: c.config.GENERATED_PRIVATE_HOST_ALLOWLIST,
    checkOutbound: (toolName, a) =>
      checkOutboundToolArgs({
        db: c.db,
        agentId: null,
        runId: null,
        sourceId: `${id}/${toolName}`,
        args: a,
      }),
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await built.connect(serverSide);
  const client = new Client({ name: 'agentport-tools-test', version: '0.1.0' });
  const startedAt = Date.now();
  let ok = false;
  try {
    await client.connect(clientSide);
    const res = await client.callTool({ name: tool.name, arguments: args }, { timeout: 35_000 });
    const text = res.content?.filter((i) => i.type === 'text').map((i) => i.text ?? '')[0];
    ok = res.isError !== true;
    return {
      ok,
      ...(text === undefined ? {} : { text }),
      isError: !ok,
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    const error = err instanceof Error ? err.message : '工具调用失败';
    return { ok: false, error, durationMs: Date.now() - startedAt };
  } finally {
    const meta = { ok, durationMs: Date.now() - startedAt };
    await audit(c, 'server.tools.test-invoked', `${id}/${toolId}`, meta, {
      status: ok ? 'ok' : 'error',
    });
    await client.close().catch(() => undefined);
    await built.close().catch(() => undefined);
  }
}

const onSrv =
  <I extends { params: { id: string } }, O>(
    perm: sp.PermissionId,
    level: sp.ResourceAccessLevel,
    fn: (c: RequestContext, row: ServerRow, i: I) => O,
  ) =>
  async ({ input: i, context: c }: { input: I; context: RequestContext }): Promise<Awaited<O>> =>
    await fn(c, await authSrv(c, i.params.id, perm, level), i);

const os = implement(serversContract).$context<RequestContext>();
const T = os.tools;

export const serversRouter = os.router({
  list: os.list.handler(async ({ input, context: c }) => {
    const access = await resourceAccessFilter(c, 'servers.read', 'server', 'read');
    const opts = { access, ...cursorOption(input.query.cursor), limit: input.query.limit };
    return requireCursorPage(await repo.listServerPage(c.db, c.config.APP_SECRET_KEY, opts));
  }),
  catalog: os.catalog.handler(() => sp.connectorCatalogSchema.parse(connectorCatalog)),
  create: os.create.handler(({ input: { body }, context: c }) =>
    withNameConflict(async () => {
      const url =
        body.kind === 'http' ? body.url : body.kind === 'generated' ? body.baseUrl : undefined;
      await assertServerUrl(body.kind, url, c.config);
      const owner = requireUser(c).businessId;
      const created = await repo.createServer(c.db, body, c.config.APP_SECRET_KEY, owner);
      await audit(c, 'server.created', created.id, body);
      return created;
    }),
  ),
  importFile: os.importFile.handler(async ({ input, context: c }) => {
    let inputs: ReturnType<typeof core.parseMcpJson>;
    try {
      inputs = core.parseMcpJson(input.body.mcpJson);
    } catch (err) {
      if (!core.isAppError(err)) throw err;
      core.fail('INVALID_INPUT', err.message, { path: '/mcpJson' });
    }
    for (const item of inputs)
      if (item.kind === 'http') await assertSafeUrl(item.url, c.config.NODE_ENV);
    return withNameConflict(async () => {
      const owner = requireUser(c).businessId;
      const servers = await repo.createServers(c.db, inputs, c.config.APP_SECRET_KEY, owner);
      await audit(c, 'server.imported', undefined, {
        count: servers.length,
        names: servers.map((s) => s.name),
      });
      return { servers, warnings: ['仅导入连接配置；未测试连接或执行命令，请检查后再使用。'] };
    });
  }),
  get: os.get.handler(
    onSrv('servers.read', 'read', async (c, row) =>
      repo.maskServer(await repo.toApiServer(row, c.config.APP_SECRET_KEY)),
    ),
  ),
  token: os.token.handler(
    onSrv('servers.tokens.read', 'manage', async (c, row) => {
      assertGenerated(
        row,
        '只有平台生成的 Server 才有访问 token；其他类型请在连接配置里填写上游凭据',
      );
      return {
        maskedToken: sp.maskSecret(await repo.getMcpToken(c.db, row.id)),
        endpoint: `${c.config.SELF_URL}${sp.mcpEndpointPath(row.id)}`,
      };
    }),
  ),
  rotateToken: os.rotateToken.handler(
    onSrv('servers.tokens.rotate', 'manage', async (c, row) => {
      assertGenerated(
        row,
        '只有平台生成的 Server 才能轮换 token；其他类型请在连接配置里更新上游凭据',
      );
      const token = loadOrNotFound(await repo.rotateMcpToken(c.db, row.id), 'server');
      await audit(c, 'server.token.rotated', row.id);
      return { token, endpoint: `${c.config.SELF_URL}${sp.mcpEndpointPath(row.id)}` };
    }),
  ),
  update: os.update.handler(({ input: { params, body }, context: c }) =>
    withNameConflict(async () => {
      const row = await authSrv(c, params.id, 'servers.update', 'manage');
      assertMutable(row);
      const url =
        row.kind === 'http' ? body.url : row.kind === 'generated' ? body.baseUrl : undefined;
      await assertServerUrl(row.kind, url, c.config);
      const exp = body.expectedUpdatedAt ? new Date(body.expectedUpdatedAt) : undefined;
      const updated = loadOrNotFound(
        await repo.updateServer(c.db, params.id, body, c.config.APP_SECRET_KEY, exp),
        'server',
      );
      await audit(c, 'server.updated', updated.id, body);
      return updated;
    }),
  ),
  delete: os.delete.handler(
    onSrv('servers.delete', 'manage', async (c, row) => {
      assertMutable(row);
      if (!(await dbRepo.servers.deleteServer(c.db, row.id)))
        core.fail('NOT_FOUND', core.NOT_FOUND_MESSAGES.server);
      await audit(c, 'server.deleted', row.id);
    }),
  ),
  impact: os.impact.handler(
    onSrv('servers.delete', 'manage', async (c, row) => {
      const u = requireUser(c);
      const scopes = u.grants.filter((g) => g.permissionId === 'agents.read').map((g) => g.scope);
      const [bound, toolCount] = await Promise.all([
        dbRepo.agents.listServerBoundAgents(c.db, row.id, { businessId: u.businessId, scopes }),
        dbRepo.servers.countApiTools(c.db, row.id),
      ]);
      return { ...bound, toolCount };
    }),
  ),
  test: os.test.handler(({ input, context: c }) =>
    runServerTest(c, input.params.id, input.body?.runtimeEnvironmentId),
  ),
  tools: {
    list: T.list.handler(async ({ input, context: c }) => {
      const id = input.params.id;
      await authRes(c, () => dbRepo.servers.getServerAccessRow(c.db, id), 'servers.read', 'read');
      return repo.listTools(c.db, id);
    }),
    create: T.create.handler(async ({ input, context: c }) => {
      const { id } = input.params;
      await authGen(
        c,
        id,
        '只有平台生成的 Server 才能添加 HTTP 工具；其他类型请直接连接上游 MCP 端点',
      );
      return withNameConflict(async () => {
        const tool = await repo.createTool(c.db, id, input.body);
        await audit(c, 'server.tool.created', id, {
          name: input.body.name,
          method: input.body.method,
        });
        return tool;
      });
    }),
    previewOpenApi: T.previewOpenApi.handler(async ({ input, context: c }) => {
      await authGen(c, input.params.id, OPENAPI_GENERATED_ONLY);
      const { tools, warnings } = core.parseOpenApiDocument(input.body.spec);
      return { tools, warnings, total: tools.length };
    }),
    importOpenApi: T.importOpenApi.handler(async ({ input, context: c }) => {
      const { id } = input.params;
      await authGen(c, id, OPENAPI_GENERATED_ONLY);
      const { tools, warnings } = core.parseOpenApiDocument(input.body.spec);
      const selected = input.body.selectedNames ? new Set(input.body.selectedNames) : undefined;
      const inputs: sp.ApiToolInput[] = [];
      for (const tool of tools) {
        if (selected && !selected.has(tool.name)) continue;
        const parsed = sp.apiToolInputSchema.safeParse(tool);
        if (!parsed.success) {
          const reason = parsed.error.issues[0]?.message ?? '校验失败';
          core.fail('INVALID_INPUT', `工具「${tool.name}」的 OpenAPI 定义无效：${reason}`);
        }
        inputs.push(parsed.data);
      }
      try {
        const created = await repo.createTools(c.db, id, inputs);
        await audit(c, 'server.tools.imported', id, { count: created.length });
        return { created, warnings };
      } catch (err) {
        if (isPgCode(err, '23505'))
          core.fail('CONFLICT', '工具名已被同一连接器占用，请先删除同名工具再导入');
        throw err;
      }
    }),
    batchSetEnabled: T.batchSetEnabled.handler(async ({ input, context: c }) => {
      const { id } = input.params;
      const { toolIds, enabled } = input.body;
      await authGen(c, id, '仅 generated 连接器支持工具管理');
      let updated = 0;
      for (const toolId of toolIds)
        if (await repo.updateTool(c.db, id, toolId, { enabled })) updated += 1;
      await audit(c, 'server.tools.batch-enabled', id, { updated, enabled });
      return { updated };
    }),
    testInvoke: T.testInvoke.handler(({ input, context: c }) =>
      runToolTestInvoke(c, input.params.id, input.params.toolId, input.body.args),
    ),
    update: T.update.handler(async ({ input: { params, body }, context: c }) => {
      const { id, toolId } = params;
      await authToolSrv(c, id);
      const entries = Object.entries(body).filter(([, v]) => v !== undefined);
      const patch = Object.fromEntries(entries) as dbRepo.servers.ApiToolPatch;
      if ('outputSchema' in body) patch.outputSchema = body.outputSchema ?? null;
      const before = (await repo.listTools(c.db, id)).find((t) => t.id === toolId);
      let tool: Awaited<ReturnType<typeof repo.updateTool>>;
      try {
        tool = await repo.updateTool(c.db, id, toolId, patch);
      } catch (err) {
        if (isPgCode(err, '23505'))
          core.fail('CONFLICT', '该工具名已被同一连接器下的其他工具占用，请换一个');
        throw err;
      }
      if (!tool) core.fail('NOT_FOUND', TOOL_NOT_FOUND);
      await audit(c, 'server.tool.updated', id, { toolId, name: tool.name, ...patch });
      if (body.approvalMode !== undefined && before && before.approvalMode !== tool.approvalMode) {
        const detail = {
          toolId,
          toolName: tool.name,
          from: before.approvalMode,
          to: tool.approvalMode,
        };
        await audit(
          c,
          'server.tool.approval_mode.changed',
          id,
          { toolId, toolName: tool.name },
          { detail },
        );
      }
      return tool;
    }),
    delete: T.delete.handler(async ({ input, context: c }) => {
      const { id, toolId } = input.params;
      await authToolSrv(c, id);
      if (!(await dbRepo.servers.deleteApiTool(c.db, id, toolId)))
        core.fail('NOT_FOUND', TOOL_NOT_FOUND);
      await audit(c, 'server.tool.deleted', id, { toolId });
    }),
  },
});
