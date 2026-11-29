import { serversContract } from '@agentport/contract/servers';
import { fail, parseOpenApiDocument } from '@agentport/core';
import { repo as dbRepo } from '@agentport/db';
import { type ApiToolInput, apiToolInputSchema } from '@agentport/shared';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { implement } from '@orpc/server';
import type { RequestContext } from '../../http/context.js';
import { isPgCode, rethrowConflict } from '../../http/errors.js';
import { loadAuthorizedResource, loadOrNotFound } from '../../http/route-helpers.js';
import { checkOutboundToolArgs } from '../security/outbound-policy.js';
import { buildGeneratedServer } from './generated.js';
import * as repo from './repo.js';
import { toApiServer } from './repo.js';
import {
  assertGeneratedServer,
  auditServer,
  authorizedServer,
  serverNameConflictMessage,
} from './shared.js';

const OPENAPI_GENERATED_ONLY_MESSAGE = '仅 generated 连接器支持 OpenAPI 导入';
const DATA_DOMAIN_TOOLS_FORBIDDEN_MESSAGE = '数据域连接不支持工具管理';

async function authorizedGeneratedServer(context: RequestContext, id: string, message: string) {
  const row = await authorizedServer(context, id, 'servers.tools.manage', 'manage');
  assertGeneratedServer(row, message);
  return row;
}

async function authorizedToolServer(context: RequestContext, id: string) {
  const row = await authorizedServer(context, id, 'servers.tools.manage', 'manage');
  if (row.kind === 'data_domain') return fail('FORBIDDEN', DATA_DOMAIN_TOOLS_FORBIDDEN_MESSAGE);
  return row;
}

const os = implement(serversContract).$context<RequestContext>();

export const serverToolsRouter = {
  list: os.tools.list.handler(async ({ input, context }) => {
    await loadAuthorizedResource({
      context,
      load: () => dbRepo.servers.getServerAccessRow(context.db, input.params.id),
      permissionId: 'servers.read',
      kind: 'server',
      level: 'read',
      resource: 'server',
    });
    return repo.listTools(context.db, input.params.id);
  }),
  create: os.tools.create.handler(async ({ input, context }) => {
    await authorizedGeneratedServer(
      context,
      input.params.id,
      '只有平台生成的 Server 才能添加 HTTP 工具；其他类型请直接连接上游 MCP 端点',
    );
    try {
      const tool = await repo.createTool(context.db, input.params.id, input.body);
      await auditServer(context, 'server.tool.created', input.params.id, {
        name: input.body.name,
        method: input.body.method,
      });
      return tool;
    } catch (err) {
      rethrowConflict(err, serverNameConflictMessage);
    }
  }),
  previewOpenApi: os.tools.previewOpenApi.handler(async ({ input, context }) => {
    await authorizedGeneratedServer(context, input.params.id, OPENAPI_GENERATED_ONLY_MESSAGE);
    const { tools, warnings } = parseOpenApiDocument(input.body.spec);
    return { tools, warnings, total: tools.length };
  }),
  importOpenApi: os.tools.importOpenApi.handler(async ({ input, context }) => {
    const { id } = input.params;
    await authorizedGeneratedServer(context, id, OPENAPI_GENERATED_ONLY_MESSAGE);
    const { tools, warnings } = parseOpenApiDocument(input.body.spec);
    const selectedNames = input.body.selectedNames ? new Set(input.body.selectedNames) : undefined;
    const inputs: ApiToolInput[] = [];
    for (const tool of tools) {
      if (selectedNames && !selectedNames.has(tool.name)) continue;
      const parsed = apiToolInputSchema.safeParse(tool);
      if (!parsed.success) {
        return fail(
          'INVALID_INPUT',
          `工具「${tool.name}」的 OpenAPI 定义无效：${parsed.error.issues[0]?.message ?? '校验失败'}`,
        );
      }
      inputs.push(parsed.data);
    }
    try {
      const created = await repo.createTools(context.db, id, inputs);
      await auditServer(context, 'server.tools.imported', id, { count: created.length });
      return { created, warnings };
    } catch (err) {
      if (isPgCode(err, '23505')) {
        return fail('CONFLICT', '工具名已被同一连接器占用，请先删除同名工具再导入');
      }
      throw err;
    }
  }),
  batchSetEnabled: os.tools.batchSetEnabled.handler(async ({ input, context }) => {
    const { id } = input.params;
    const { toolIds, enabled } = input.body;
    await authorizedGeneratedServer(context, id, '仅 generated 连接器支持工具管理');
    let updated = 0;
    for (const toolId of toolIds) {
      if (await repo.updateTool(context.db, id, toolId, { enabled })) updated += 1;
    }
    await auditServer(context, 'server.tools.batch-enabled', id, { updated, enabled });
    return { updated };
  }),
  testInvoke: os.tools.testInvoke.handler(async ({ input, context }) => {
    const { id, toolId } = input.params;
    const row = await authorizedServer(context, id, 'servers.tools.manage', 'manage');
    const server = await toApiServer(row, context.config.APP_SECRET_KEY);
    if (server.kind !== 'generated') {
      return fail('INVALID_INPUT', '仅 generated 连接器支持工具测试');
    }
    const tool = loadOrNotFound(
      (await repo.listTools(context.db, id)).find((entry) => entry.id === toolId),
      'tool',
    );
    const built = buildGeneratedServer({
      name: server.name,
      baseUrl: server.baseUrl,
      headers: server.headers,
      tools: [
        { ...tool, enabled: true, approvalMode: tool.approvalMode === 'deny' ? 'deny' : 'allow' },
      ],
      nodeEnv: context.config.NODE_ENV,
      privateHostAllowlist: context.config.GENERATED_PRIVATE_HOST_ALLOWLIST,
      checkOutbound: (toolName, args) =>
        checkOutboundToolArgs({
          db: context.db,
          agentId: null,
          runId: null,
          sourceId: `${id}/${toolName}`,
          args,
        }),
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await built.connect(serverSide);
    const client = new Client({ name: 'agentport-tools-test', version: '0.1.0' });
    const startedAt = Date.now();
    let ok = false;
    try {
      await client.connect(clientSide);
      const result = await client.callTool(
        { name: tool.name, arguments: input.body.args },
        { timeout: 35_000 },
      );
      const text = result.content
        ?.filter((item) => item.type === 'text')
        .map((item) => item.text ?? '')[0];
      ok = result.isError !== true;
      return {
        ok,
        ...(text === undefined ? {} : { text }),
        isError: result.isError === true,
        durationMs: Date.now() - startedAt,
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : '工具调用失败',
        durationMs: Date.now() - startedAt,
      };
    } finally {
      await auditServer(
        context,
        'server.tools.test-invoked',
        `${id}/${toolId}`,
        { ok, durationMs: Date.now() - startedAt },
        { status: ok ? 'ok' : 'error' },
      );
      await client.close().catch(() => undefined);
      await built.close().catch(() => undefined);
    }
  }),
  update: os.tools.update.handler(async ({ input, context }) => {
    const { id, toolId } = input.params;
    await authorizedToolServer(context, id);
    const body = input.body;
    const patch: dbRepo.servers.ApiToolPatch = {
      ...(body.name === undefined ? {} : { name: body.name }),
      ...(body.description === undefined ? {} : { description: body.description }),
      ...(body.method === undefined ? {} : { method: body.method }),
      ...(body.pathTemplate === undefined ? {} : { pathTemplate: body.pathTemplate }),
      ...(body.inputSchema === undefined ? {} : { inputSchema: body.inputSchema }),
      ...('outputSchema' in body ? { outputSchema: body.outputSchema ?? null } : {}),
      ...(body.paramsIn === undefined ? {} : { paramsIn: body.paramsIn }),
      ...(body.approvalMode === undefined ? {} : { approvalMode: body.approvalMode }),
      ...(body.enabled === undefined ? {} : { enabled: body.enabled }),
    };
    const before = (await repo.listTools(context.db, id)).find((t) => t.id === toolId);
    let tool: Awaited<ReturnType<typeof repo.updateTool>>;
    try {
      tool = await repo.updateTool(context.db, id, toolId, patch);
    } catch (err) {
      if (isPgCode(err, '23505')) {
        return fail('CONFLICT', '该工具名已被同一连接器下的其他工具占用，请换一个');
      }
      throw err;
    }
    if (!tool) return fail('NOT_FOUND', '工具不存在');
    await auditServer(context, 'server.tool.updated', id, { toolId, name: tool.name, ...patch });
    if (
      body.approvalMode !== undefined &&
      before !== undefined &&
      before.approvalMode !== tool.approvalMode
    ) {
      await auditServer(
        context,
        'server.tool.approval_mode.changed',
        id,
        { toolId, toolName: tool.name },
        {
          detail: {
            toolId,
            toolName: tool.name,
            from: before.approvalMode,
            to: tool.approvalMode,
          },
        },
      );
    }
    return tool;
  }),
  delete: os.tools.delete.handler(async ({ input, context }) => {
    const { id, toolId } = input.params;
    await authorizedToolServer(context, id);
    if (!(await dbRepo.servers.deleteApiTool(context.db, id, toolId))) {
      return fail('NOT_FOUND', '工具不存在');
    }
    await auditServer(context, 'server.tool.deleted', id, { toolId });
    return;
  }),
};
