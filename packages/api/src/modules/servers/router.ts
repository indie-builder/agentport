import { serversContract } from '@agentport/contract/servers';
import { fail, isAppError, NOT_FOUND_MESSAGES, parseMcpJson } from '@agentport/core';
import { assertSafeUrl } from '@agentport/core/net-guard';
import { repo as dbRepo } from '@agentport/db';
import {
  type AccessFilter,
  connectorCatalogSchema,
  maskSecret,
  mcpEndpointPath,
  type ServerTestResult,
  serverTestResultSchema,
} from '@agentport/shared';
import { implement } from '@orpc/server';
import { requireUser, resourceAccessFilter } from '../../http/access.js';
import type { RequestContext } from '../../http/context.js';
import { rethrowConflict } from '../../http/errors.js';
import { cursorOption, requireCursorPage } from '../../http/pagination.js';
import { loadAuthorizedResource, loadOrNotFound } from '../../http/route-helpers.js';
import { connectorCatalog } from './connector-catalog-data.js';
import * as repo from './repo.js';
import { getMcpToken, maskServer, toApiServer } from './repo.js';
import { testStdioInSandbox } from './sandbox-probe.js';
import {
  assertGeneratedServer,
  assertServerUrl,
  assertUserManagedServer,
  auditServer,
  authorizedServer,
  serverNameConflictMessage,
} from './shared.js';
import { testConnection } from './test-connection.js';
import { serverToolsRouter } from './tools-router.js';

const IMPORT_WARNINGS = ['仅导入连接配置；未测试连接或执行命令，请检查后再使用。'];

const os = implement(serversContract).$context<RequestContext>();

export const serversRouter = os.router({
  list: os.list.handler(async ({ input, context }) => {
    const access = await resourceAccessFilter(context, 'servers.read', 'server', 'read');
    return requireCursorPage(
      await repo.listServerPage(context.db, context.config.APP_SECRET_KEY, {
        access,
        ...cursorOption(input.query.cursor),
        limit: input.query.limit,
      }),
    );
  }),
  catalog: os.catalog.handler(() => connectorCatalogSchema.parse(connectorCatalog)),
  create: os.create.handler(async ({ input: { body: input }, context }) => {
    try {
      await assertServerUrl(
        input.kind,
        input.kind === 'http' ? input.url : input.kind === 'generated' ? input.baseUrl : undefined,
        context.config,
      );
      const created = await repo.createServer(
        context.db,
        input,
        context.config.APP_SECRET_KEY,
        requireUser(context).businessId,
      );
      await auditServer(context, 'server.created', created.id, input);
      return created;
    } catch (err) {
      rethrowConflict(err, serverNameConflictMessage);
    }
  }),
  importFile: os.importFile.handler(async ({ input, context }) => {
    let inputs: ReturnType<typeof parseMcpJson>;
    try {
      inputs = parseMcpJson(input.body.mcpJson);
    } catch (err) {
      if (!isAppError(err)) throw err;
      fail('INVALID_INPUT', err.message, { path: '/mcpJson' });
    }
    for (const item of inputs) {
      if (item.kind === 'http') await assertSafeUrl(item.url, context.config.NODE_ENV);
    }
    try {
      const servers = await repo.createServers(
        context.db,
        inputs,
        context.config.APP_SECRET_KEY,
        requireUser(context).businessId,
      );
      await auditServer(context, 'server.imported', undefined, {
        count: servers.length,
        names: servers.map((server) => server.name),
      });
      return { servers, warnings: IMPORT_WARNINGS };
    } catch (err) {
      rethrowConflict(err, serverNameConflictMessage);
    }
  }),
  get: os.get.handler(async ({ input, context }) => {
    const row = await authorizedServer(context, input.params.id, 'servers.read', 'read');
    return maskServer(await toApiServer(row, context.config.APP_SECRET_KEY));
  }),
  token: os.token.handler(async ({ input, context }) => {
    const row = await authorizedServer(context, input.params.id, 'servers.tokens.read', 'manage');
    assertGeneratedServer(
      row,
      '只有平台生成的 Server 才有访问 token；其他类型请在连接配置里填写上游凭据',
    );
    return {
      maskedToken: maskSecret(await getMcpToken(context.db, row.id)),
      endpoint: `${context.config.SELF_URL}${mcpEndpointPath(row.id)}`,
    };
  }),
  rotateToken: os.rotateToken.handler(async ({ input, context }) => {
    const row = await authorizedServer(context, input.params.id, 'servers.tokens.rotate', 'manage');
    assertGeneratedServer(
      row,
      '只有平台生成的 Server 才能轮换 token；其他类型请在连接配置里更新上游凭据',
    );
    const token = loadOrNotFound(await repo.rotateMcpToken(context.db, row.id), 'server');
    await auditServer(context, 'server.token.rotated', row.id);
    return { token, endpoint: `${context.config.SELF_URL}${mcpEndpointPath(row.id)}` };
  }),
  update: os.update.handler(async ({ input, context }) => {
    const { id } = input.params;
    const body = input.body;
    try {
      const row = await authorizedServer(context, id, 'servers.update', 'manage');
      assertUserManagedServer(row);
      await assertServerUrl(
        row.kind,
        row.kind === 'http' ? body.url : row.kind === 'generated' ? body.baseUrl : undefined,
        context.config,
      );
      const updated = loadOrNotFound(
        await repo.updateServer(
          context.db,
          id,
          body,
          context.config.APP_SECRET_KEY,
          body.expectedUpdatedAt === undefined ? undefined : new Date(body.expectedUpdatedAt),
        ),
        'server',
      );
      await auditServer(context, 'server.updated', updated.id, body);
      return updated;
    } catch (err) {
      rethrowConflict(err, serverNameConflictMessage);
    }
  }),
  delete: os.delete.handler(async ({ input, context }) => {
    const row = await authorizedServer(context, input.params.id, 'servers.delete', 'manage');
    assertUserManagedServer(row);
    if (!(await dbRepo.servers.deleteServer(context.db, input.params.id))) {
      return fail('NOT_FOUND', NOT_FOUND_MESSAGES.server);
    }
    await auditServer(context, 'server.deleted', input.params.id);
    return;
  }),
  impact: os.impact.handler(async ({ input, context }) => {
    const row = await authorizedServer(context, input.params.id, 'servers.delete', 'manage');
    const principal = requireUser(context);
    const agentReadAccess: AccessFilter = {
      businessId: principal.businessId,
      scopes: principal.grants
        .filter((grant) => grant.permissionId === 'agents.read')
        .map((grant) => grant.scope),
    };
    const [bound, toolCount] = await Promise.all([
      dbRepo.agents.listServerBoundAgents(context.db, row.id, agentReadAccess),
      dbRepo.servers.countApiTools(context.db, row.id),
    ]);
    return { ...bound, toolCount };
  }),
  test: os.test.handler(async ({ input, context }) => {
    const row = await authorizedServer(context, input.params.id, 'servers.test', 'read');
    const server = await toApiServer(row, context.config.APP_SECRET_KEY);
    if (server.kind === 'data_domain') {
      return fail('FORBIDDEN', '数据域连接由数据域设置管理，不能直接测试连接');
    }
    const runtimeEnvironmentId = input.body?.runtimeEnvironmentId;
    if (runtimeEnvironmentId != null && server.kind !== 'stdio') {
      return fail(
        'INVALID_INPUT',
        '从平台侧发起的连接不使用运行环境；运行环境仅用于 stdio 连接测试',
      );
    }
    if (runtimeEnvironmentId != null && server.kind === 'stdio') {
      await loadAuthorizedResource({
        context,
        load: () =>
          dbRepo.runtimeEnvironments.getRuntimeEnvironmentRow(context.db, runtimeEnvironmentId),
        permissionId: 'runtime_environments.read',
        kind: 'runtime_environment',
        level: 'read',
        resource: 'runtimeEnvironment',
      });
    }
    const result: ServerTestResult & { stderr?: string } =
      server.kind === 'stdio'
        ? await testStdioInSandbox(server.id, context.log, {
            redisUrl: context.config.REDIS_URL,
            ...(runtimeEnvironmentId == null ? {} : { runtimeEnvironmentId }),
          })
        : await testConnection(
            server,
            context.config.NODE_ENV,
            server.kind === 'generated'
              ? {
                  baseUrl: context.config.SELF_URL,
                  token: (await getMcpToken(context.db, server.id)) ?? '',
                }
              : undefined,
            context.log,
            context.config.GENERATED_PRIVATE_HOST_ALLOWLIST,
          );
    await auditServer(
      context,
      'mcp.server.tested',
      server.id,
      {
        kind: server.kind,
        name: server.name,
        ...(result.ok
          ? { tools: result.tools.length }
          : {
              error: result.error ?? 'connection failed',
              ...('stderr' in result && result.stderr ? { stderr: result.stderr } : {}),
            }),
      },
      { status: result.ok ? 'ok' : 'error', durationMs: result.durationMs },
    );
    await dbRepo.servers.recordTestResult(
      context.db,
      server.id,
      result.ok,
      result.ok ? result.tools.length : null,
      result.runtimeEnvironment ?? null,
    );
    if (result.ok && server.kind === 'http') {
      await dbRepo.openui.cacheServerToolCatalog(context.db, server.id, result.tools);
    }
    return serverTestResultSchema.parse(result);
  }),
  tools: serverToolsRouter,
});
