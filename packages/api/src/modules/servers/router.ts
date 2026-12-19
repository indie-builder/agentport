import { serversContract } from '@agentport/contract/servers';
import * as C from '@agentport/core';
import { assertSafeUrl, assertServerEndpoint } from '@agentport/core/net-guard';
import { repo as dbRepo, type Transaction } from '@agentport/db';
import * as S from '@agentport/shared';

import { requireResource, requireUser, resourceAccessFilter } from '../../http/access.js';
import { auditedMutation } from '../../http/audit.js';
import { actorOf, type RequestContext as Ctx } from '../../http/context.js';
import { rethrowConflict } from '../../http/errors.js';
import { routerFor } from '../../http/orpc.js';
import { cursorOption, requireCursorPage } from '../../http/pagination.js';
import { toApiServer, toApiTool } from '../mcp-kit.js';
import { checkOutboundToolArgs } from '../security/outbound-policy.js';
import { invokeGeneratedInMemory } from './generated.js';
import { invalidateGeneratedToolsCache } from './mcp-endpoint.js';
import { testConnection, testStdioInSandbox } from './test-connection.js';

const sr = dbRepo.servers;
const IMPORT_WARNINGS = ['仅导入连接配置；未测试连接或执行命令，请检查后再使用。'];
const NAME_CONFLICT = '该名称已被其他 MCP Server 占用，请换一个';
const REVIEWED_AT = '2026-10-23';
const GEN_ERR = {
  tok: '只有平台生成的 Server 才有访问 token；其他类型请在连接配置里填写上游凭据',
  rot: '只有平台生成的 Server 才能轮换 token；其他类型请在连接配置里更新上游凭据',
  tool: '只有平台生成的 Server 才能添加 HTTP 工具；其他类型请直接连接上游 MCP 端点',
  oa: '仅 generated 连接器支持 OpenAPI 导入',
  mg: '仅 generated 连接器支持工具管理',
  test: '仅 generated 连接器支持工具测试',
} as const;

const connectorCatalog: S.ConnectorCatalogItem[] = [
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
].map((row) => {
  const [t, slug = '', name = '', description = '', a = '', b = '', c = ''] = row.split('|');
  const base = { slug, name, description, reviewedAt: REVIEWED_AT };
  return t === 'h'
    ? { ...base, kind: 'http' as const, url: a, sourceUrl: b }
    : { ...base, kind: 'stdio' as const, command: a, args: b.split(','), sourceUrl: c };
});

const randomToken = () =>
  crypto.getRandomValues(new Uint8Array(32)).toBase64({ alphabet: 'base64url', omitPadding: true });
function maskServer(s: S.Server): S.Server {
  if (s.kind === 'knowledge' || s.kind === 'data_domain') return s;
  const masked = Object.fromEntries(Object.keys(s.kind === 'stdio' ? s.env : s.headers).map((k) => [k, S.SECRET_MASK]));
  if (s.kind === 'stdio') return { ...s, env: masked };
  return s.kind === 'http'
    ? { ...s, url: S.maskUrlCredentials(s.url), headers: masked }
    : { ...s, baseUrl: S.maskUrlCredentials(s.baseUrl), headers: masked };
}
async function splitInput(inp: S.ServerInput, key: string, mcpToken?: string) {
  const sec = inp.kind === 'stdio' ? inp.env : inp.headers;
  const secretsEncrypted = Object.keys(sec).length > 0 ? await C.encryptSecrets(sec, key) : null;
  const config =
    inp.kind === 'stdio'
      ? { command: inp.command, args: inp.args }
      : inp.kind === 'http'
        ? { url: inp.url }
        : { baseUrl: inp.baseUrl, mcpToken: mcpToken ?? randomToken() };
  return { config, secretsEncrypted };
}
const toServerWrite = async (x: S.ServerInput, key: string) => ({
  name: x.name,
  kind: x.kind,
  description: x.description,
  ...(await splitInput(x, key)),
});
const mergeSec = (next: Record<string, string> | undefined, prev: Record<string, string>) =>
  next
    ? Object.fromEntries(Object.entries(next).map(([k, v]) => [k, v === S.SECRET_MASK ? (prev[k] ?? '') : v]))
    : prev;

const notFound = (w: 'server' | 'tool'): never => C.fail('NOT_FOUND', C.NOT_FOUND_MESSAGES[w]);
const toMasked = async (c: Ctx, r: dbRepo.servers.ServerRow) =>
  maskServer(await toApiServer(r, c.config.APP_SECRET_KEY));
const authSrv = async (c: Ctx, id: string, p: S.PermissionId, lv: S.ResourceAccessLevel) =>
  requireResource(c, await sr.getServer(c.db, id), p, 'server', lv, C.NOT_FOUND_MESSAGES.server);
const authGen = async (c: Ctx, id: string, p: S.PermissionId, key: keyof typeof GEN_ERR) => {
  const row = await authSrv(c, id, p, 'manage');
  if (row.kind !== 'generated') C.fail('INVALID_INPUT', GEN_ERR[key]);
  return row;
};
const authToolMgmt = async (c: Ctx, id: string) => {
  const srv = await authSrv(c, id, 'servers.tools.manage', 'manage');
  if (srv.kind === 'data_domain') C.fail('FORBIDDEN', '数据域连接不支持工具管理');
  return srv;
};
const assertNotManaged = (kind: string) => {
  if (kind === 'knowledge' || kind === 'data_domain')
    C.fail('FORBIDDEN', kind === 'knowledge' ? '知识库连接由知识库设置管理' : '数据域连接由数据域设置管理');
};
const assertEndpoint = async (c: Ctx, kind: string, url?: string, baseUrl?: string) => {
  if (kind === 'http' && url !== undefined) await assertSafeUrl(url, c.config.NODE_ENV);
  else if (kind === 'generated' && baseUrl !== undefined)
    await assertServerEndpoint(baseUrl, {
      nodeEnv: c.config.NODE_ENV,
      allowlist: c.config.GENERATED_PRIVATE_HOST_ALLOWLIST,
    });
};
type AuditExtra = {
  target?: string;
  input?: unknown;
  detail?: Record<string, string>;
  status?: 'ok' | 'error';
  durationMs?: number;
};
const audit = (c: Ctx, action: string, ex: AuditExtra) =>
  dbRepo.audit.writeAudit(c.db, c.log, { actor: actorOf(c), action, status: 'ok', requestId: c.requestId, ...ex });

const os = routerFor(serversContract);
type UpdateBody = Parameters<Parameters<typeof os.update.handler>[0]>[0]['input']['body'];
const mut = <T>(
  c: Ctx,
  action: string,
  target: string | ((r: T) => string),
  run: (tx: Transaction) => Promise<T>,
  ex?: { input?: unknown; conflict?: string },
) => {
  const o = { domain: 'server', action, target, ...(ex?.input !== undefined && { input: ex.input }) };
  return auditedMutation(c, { ...o, ...(ex?.conflict && { conflict: { unique: ex.conflict } }) }, run);
};

async function updateServerRow(tx: Transaction, c: Ctx, id: string, b: UpdateBody) {
  const [expAt, key] = [
    b.expectedUpdatedAt === undefined ? undefined : new Date(b.expectedUpdatedAt),
    c.config.APP_SECRET_KEY,
  ];
  const row = await sr.lockServer(tx, id);
  if (!row) return notFound('server');
  if (expAt && row.updatedAt.getTime() !== expAt.getTime())
    throw new C.AppError('CONFLICT_STALE', C.CONFIG_STALE_MESSAGE);
  const cur = await toApiServer(row, key);
  if (b.kind !== undefined && b.kind !== cur.kind)
    C.fail('INVALID_INPUT', 'Server 类型创建后不能修改；需要其他类型请新建一个 Server');
  if (cur.kind === 'knowledge' || cur.kind === 'data_domain') C.fail('FORBIDDEN', '平台托管连接由所属设置管理');
  const cm = { name: b.name ?? cur.name, description: b.description ?? cur.description };
  const next: S.ServerInput =
    cur.kind === 'stdio'
      ? {
          ...cm,
          kind: 'stdio',
          command: b.command ?? cur.command,
          args: b.args ?? cur.args,
          env: mergeSec(b.env, cur.env),
        }
      : cur.kind === 'http'
        ? { ...cm, kind: 'http', url: b.url ?? cur.url, headers: mergeSec(b.headers, cur.headers) }
        : { ...cm, kind: 'generated', baseUrl: b.baseUrl ?? cur.baseUrl, headers: mergeSec(b.headers, cur.headers) };
  const tok = typeof row.config.mcpToken === 'string' ? row.config.mcpToken : undefined;
  const split = await splitInput(next, key, tok);
  const sameSec = Bun.deepEquals(
    next.kind === 'stdio' ? next.env : next.headers,
    cur.kind === 'stdio' ? cur.env : cur.headers,
    true,
  );
  const cfg: Record<string, unknown> = { ...row.config, ...split.config };
  if (cur.kind === 'http' && next.kind === 'http' && (next.url !== cur.url || !sameSec)) delete cfg.toolCatalog;
  const secEnc = sameSec ? row.secretsEncrypted : split.secretsEncrypted;
  const saved = await sr.updateServer(
    tx,
    id,
    { name: next.name, description: next.description, config: cfg, secretsEncrypted: secEnc },
    expAt,
  );
  return saved ?? notFound('server');
}
async function runToolTestInvoke(c: Ctx, id: string, toolId: string, args: Record<string, unknown>) {
  const srv = await toApiServer(await authGen(c, id, 'servers.tools.manage', 'test'), c.config.APP_SECRET_KEY);
  if (srv.kind !== 'generated') return C.fail('INVALID_INPUT', GEN_ERR.test);
  const toolRow = await sr.getApiTool(c.db, toolId);
  if (!toolRow || toolRow.serverId !== id) return notFound('tool');
  const tool = toApiTool(toolRow);
  const t0 = Date.now();
  const cfg = {
    serverId: id,
    name: srv.name,
    baseUrl: srv.baseUrl,
    headers: srv.headers,
    tools: [
      { ...tool, enabled: true, approvalMode: tool.approvalMode === 'deny' ? ('deny' as const) : ('allow' as const) },
    ],
    nodeEnv: c.config.NODE_ENV,
    privateHostAllowlist: c.config.GENERATED_PRIVATE_HOST_ALLOWLIST,
    checkOutbound: (n: string, a: Record<string, unknown>) =>
      checkOutboundToolArgs({ db: c.db, agentId: null, runId: null, sourceId: `${id}/${n}`, args: a }),
  };
  let ok = false;
  try {
    const r = await invokeGeneratedInMemory(cfg, 'agentport-tools-test', tool.name, args);
    const text = r.content?.filter((x) => x.type === 'text').map((x) => x.text ?? '')[0];
    ok = r.isError !== true;
    return { ok, ...(text !== undefined && { text }), isError: r.isError === true, durationMs: Date.now() - t0 };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '工具调用失败', durationMs: Date.now() - t0 };
  } finally {
    const durationMs = Date.now() - t0;
    await audit(c, 'server.tools.test-invoked', {
      target: `${id}/${toolId}`,
      input: { ok, durationMs },
      status: ok ? 'ok' : 'error',
    });
  }
}

export const serversRouter = os.router({
  list: os.list.handler(async ({ input: i, context: c }) => {
    const access = await resourceAccessFilter(c, 'servers.read', 'server', 'read');
    const page = requireCursorPage(
      await sr.listServerPage(c.db, { access, ...cursorOption(i.query.cursor), limit: i.query.limit }),
    );
    return { items: await Promise.all(page.items.map((r) => toMasked(c, r))), nextCursor: page.nextCursor };
  }),
  catalog: os.catalog.handler(() => connectorCatalog),
  create: os.create.handler(async ({ input: { body: b }, context: c }) => {
    await assertEndpoint(
      c,
      b.kind,
      b.kind === 'http' ? b.url : undefined,
      b.kind === 'generated' ? b.baseUrl : undefined,
    );
    const write = await toServerWrite(b, c.config.APP_SECRET_KEY);
    const owner = requireUser(c).businessId;
    const row = await mut(
      c,
      'created',
      (s: { id: string }) => s.id,
      (tx) => sr.createServer(tx, write, owner),
      {
        input: b,
        conflict: NAME_CONFLICT,
      },
    );
    return toMasked(c, row);
  }),
  importFile: os.importFile.handler(async ({ input: i, context: c }) => {
    let inputs: ReturnType<typeof C.parseMcpJson>;
    try {
      inputs = C.parseMcpJson(i.body.mcpJson);
    } catch (err) {
      if (!C.isAppError(err)) throw err;
      C.fail('INVALID_INPUT', err.message, { path: '/mcpJson' });
    }
    for (const x of inputs) if (x.kind === 'http') await assertSafeUrl(x.url, c.config.NODE_ENV);
    const prep = await Promise.all(
      inputs.map(async (x) => ({
        write: await toServerWrite(x, c.config.APP_SECRET_KEY),
        secretKeys: Object.keys(x.kind === 'stdio' ? x.env : x.headers),
      })),
    );
    const byName = new Map(prep.map((e) => [e.write.name, e]));
    const owner = requireUser(c).businessId;
    try {
      const servers = await c.db.transaction(async (tx) => {
        const rows = prep.length
          ? await sr.createServers(
              tx,
              prep.map((e) => e.write),
              owner,
            )
          : [];
        const items = rows.map((r) => {
          const e = byName.get(r.name);
          return {
            id: r.id,
            name: r.name,
            kind: e?.write.kind ?? (r.kind as S.ServerInput['kind']),
            secretKeys: e?.secretKeys ?? [],
          };
        });
        await dbRepo.audit.writeAuditInTx(tx, {
          actor: actorOf(c),
          action: 'server.imported',
          input: { count: items.length, names: items.map((s) => s.name) },
          status: 'ok',
          requestId: c.requestId,
        });
        return items;
      });
      return { servers, warnings: IMPORT_WARNINGS };
    } catch (err) {
      rethrowConflict(err, NAME_CONFLICT);
    }
  }),
  get: os.get.handler(async ({ input: i, context: c }) =>
    toMasked(c, await authSrv(c, i.params.id, 'servers.read', 'read')),
  ),
  token: os.token.handler(async ({ input: i, context: c }) => {
    const r = await authGen(c, i.params.id, 'servers.tokens.read', 'tok');
    const tok = typeof r.config.mcpToken === 'string' ? r.config.mcpToken : null;
    return { maskedToken: S.maskSecret(tok), endpoint: `${c.config.SELF_URL}${S.mcpEndpointPath(r.id)}` };
  }),
  rotateToken: os.rotateToken.handler(async ({ input: i, context: c }) => {
    const r = await authGen(c, i.params.id, 'servers.tokens.rotate', 'rot');
    return mut(c, 'token.rotated', r.id, async (tx) => {
      const locked = await sr.lockServer(tx, r.id);
      if (locked?.kind !== 'generated') return notFound('server');
      const next = randomToken();
      if (!(await sr.updateServer(tx, r.id, { config: { ...locked.config, mcpToken: next } })))
        return notFound('server');
      return { token: next, endpoint: `${c.config.SELF_URL}${S.mcpEndpointPath(r.id)}` };
    });
  }),
  update: os.update.handler(async ({ input: i, context: c }) => {
    const authRow = await authSrv(c, i.params.id, 'servers.update', 'manage');
    assertNotManaged(authRow.kind);
    await assertEndpoint(c, authRow.kind, i.body.url, i.body.baseUrl);
    const saved = await mut(
      c,
      'updated',
      (s: { id: string }) => s.id,
      (tx) => updateServerRow(tx, c, i.params.id, i.body),
      {
        input: i.body,
        conflict: NAME_CONFLICT,
      },
    );
    return toMasked(c, saved);
  }),
  delete: os.delete.handler(async ({ input: i, context: c }) => {
    assertNotManaged((await authSrv(c, i.params.id, 'servers.delete', 'manage')).kind);
    await mut(c, 'deleted', i.params.id, async (tx) => {
      if (!(await sr.deleteServer(tx, i.params.id))) return notFound('server');
    });
    invalidateGeneratedToolsCache(i.params.id);
  }),
  impact: os.impact.handler(async ({ input: i, context: c }) => {
    const row = await authSrv(c, i.params.id, 'servers.delete', 'manage');
    const { businessId, grants } = requireUser(c);
    const scopes = grants.filter((g) => g.permissionId === 'agents.read').map((g) => g.scope);
    const [bound, toolCount] = await Promise.all([
      dbRepo.agents.listServerBoundAgents(c.db, row.id, { businessId, scopes }),
      sr.countApiTools(c.db, row.id),
    ]);
    return { ...bound, toolCount };
  }),
  test: os.test.handler(async ({ input: i, context: c }) => {
    const row = await authSrv(c, i.params.id, 'servers.test', 'read');
    const srv = await toApiServer(row, c.config.APP_SECRET_KEY);
    if (srv.kind === 'data_domain') return C.fail('FORBIDDEN', '数据域连接由数据域设置管理，不能直接测试连接');
    const envId = i.body?.runtimeEnvironmentId;
    if (envId != null && srv.kind !== 'stdio')
      return C.fail('INVALID_INPUT', '从平台侧发起的连接不使用运行环境；运行环境仅用于 stdio 连接测试');
    if (envId != null) {
      const envRow = await dbRepo.platform.getRuntimeEnvironmentRow(c.db, envId);
      await requireResource(
        c,
        envRow,
        'runtime_environments.read',
        'runtime_environment',
        'read',
        C.NOT_FOUND_MESSAGES.runtimeEnvironment,
      );
    }
    const tok = typeof row.config.mcpToken === 'string' ? row.config.mcpToken : '';
    const self = srv.kind === 'generated' ? { baseUrl: c.config.SELF_URL, token: tok } : undefined;
    const res: S.ServerTestResult & { stderr?: string } =
      srv.kind === 'stdio'
        ? await testStdioInSandbox(srv.id, c.log, {
            redisUrl: c.config.REDIS_URL,
            ...(envId != null && { runtimeEnvironmentId: envId }),
          })
        : await testConnection(srv, c.config.NODE_ENV, self, c.log, c.config.GENERATED_PRIVATE_HOST_ALLOWLIST);
    const errIn = {
      error: res.error ?? 'connection failed',
      ...('stderr' in res && res.stderr ? { stderr: res.stderr } : {}),
    };
    const input = { kind: srv.kind, name: srv.name, ...(res.ok ? { tools: res.tools.length } : errIn) };
    await audit(c, 'mcp.server.tested', {
      target: srv.id,
      input,
      status: res.ok ? 'ok' : 'error',
      durationMs: res.durationMs,
    });
    await sr.recordTestResult(c.db, srv.id, res.ok, res.ok ? res.tools.length : null, res.runtimeEnvironment ?? null);
    if (res.ok && srv.kind === 'http') await dbRepo.chat.cacheServerToolCatalog(c.db, srv.id, res.tools);
    return res;
  }),
  tools: {
    list: os.tools.list.handler(async ({ input: i, context: c }) => {
      const row = await sr.getServerAccessRow(c.db, i.params.id);
      await requireResource(c, row, 'servers.read', 'server', 'read', C.NOT_FOUND_MESSAGES.server);
      return (await sr.listApiTools(c.db, i.params.id)).map(toApiTool);
    }),
    create: os.tools.create.handler(async ({ input: i, context: c }) => {
      await authGen(c, i.params.id, 'servers.tools.manage', 'tool');
      const row = await mut(
        c,
        'tool.created',
        i.params.id,
        (tx) => sr.createApiTool(tx, { ...i.body, serverId: i.params.id, outputSchema: i.body.outputSchema ?? null }),
        { input: { name: i.body.name, method: i.body.method }, conflict: NAME_CONFLICT },
      );
      invalidateGeneratedToolsCache(i.params.id);
      return toApiTool(row);
    }),
    previewOpenApi: os.tools.previewOpenApi.handler(async ({ input: i, context: c }) => {
      await authGen(c, i.params.id, 'servers.tools.manage', 'oa');
      const { tools, warnings } = C.parseOpenApiDocument(i.body.spec);
      return { tools, warnings, total: tools.length };
    }),
    importOpenApi: os.tools.importOpenApi.handler(async ({ input: i, context: c }) => {
      await authGen(c, i.params.id, 'servers.tools.manage', 'oa');
      const { tools, warnings } = C.parseOpenApiDocument(i.body.spec);
      const sel = i.body.selectedNames ? new Set(i.body.selectedNames) : undefined;
      const inputs: S.ApiToolInput[] = [];
      for (const t of tools) {
        if (sel && !sel.has(t.name)) continue;
        const p = S.apiToolInputSchema.safeParse(t);
        if (!p.success)
          return C.fail(
            'INVALID_INPUT',
            `工具「${t.name}」的 OpenAPI 定义无效：${p.error.issues[0]?.message ?? '校验失败'}`,
          );
        inputs.push(p.data);
      }
      const rows = await mut(c, 'tools.imported', i.params.id, (tx) => sr.createApiTools(tx, i.params.id, inputs), {
        input: (rs: unknown[]) => ({ count: rs.length }),
        conflict: '工具名已被同一连接器占用，请先删除同名工具再导入',
      });
      invalidateGeneratedToolsCache(i.params.id);
      return { created: rows.map(toApiTool), warnings };
    }),
    batchSetEnabled: os.tools.batchSetEnabled.handler(async ({ input: i, context: c }) => {
      await authGen(c, i.params.id, 'servers.tools.manage', 'mg');
      const result = await c.db.transaction(async (tx) => {
        let updated = 0;
        for (const tid of i.body.toolIds)
          if (await sr.updateApiTool(tx, i.params.id, tid, { enabled: i.body.enabled })) updated += 1;
        await dbRepo.audit.writeAuditInTx(tx, {
          actor: actorOf(c),
          action: 'server.tools.batch-enabled',
          target: i.params.id,
          input: { updated, enabled: i.body.enabled },
          status: 'ok',
          requestId: c.requestId,
        });
        return { updated };
      });
      invalidateGeneratedToolsCache(i.params.id);
      return result;
    }),
    testInvoke: os.tools.testInvoke.handler(({ input: i, context: c }) =>
      runToolTestInvoke(c, i.params.id, i.params.toolId, i.body.args),
    ),
    update: os.tools.update.handler(async ({ input: i, context: c }) => {
      const { id, toolId } = i.params;
      await authToolMgmt(c, id);
      const patch: dbRepo.servers.ApiToolPatch = {
        ...i.body,
        ...('outputSchema' in i.body ? { outputSchema: i.body.outputSchema ?? null } : {}),
      };
      const updated = await c.db.transaction(async (tx) => {
        const before = await sr.getApiTool(tx, toolId);
        const row = await sr
          .updateApiTool(tx, id, toolId, patch)
          .catch((err) => rethrowConflict(err, '该工具名已被同一连接器下的其他工具占用，请换一个'));
        if (!row) return null;
        const tool = toApiTool(row);
        const actor = actorOf(c);
        await dbRepo.audit.writeAuditInTx(tx, {
          actor,
          action: 'server.tool.updated',
          target: id,
          input: { toolId, name: tool.name, ...patch },
          status: 'ok',
          requestId: c.requestId,
        });
        if (i.body.approvalMode !== undefined && before?.serverId === id && before.approvalMode !== tool.approvalMode) {
          await dbRepo.audit.writeAuditInTx(tx, {
            actor,
            action: 'server.tool.approval_mode.changed',
            target: id,
            input: { toolId, toolName: tool.name },
            detail: { toolId, toolName: tool.name, from: before.approvalMode, to: tool.approvalMode },
            status: 'ok',
            requestId: c.requestId,
          });
        }
        return tool;
      });
      if (updated) invalidateGeneratedToolsCache(id);
      return updated ?? notFound('tool');
    }),
    delete: os.tools.delete.handler(async ({ input: i, context: c }) => {
      const { id, toolId } = i.params;
      const srv = await authToolMgmt(c, id);
      const deleted = await c.db.transaction(async (tx) => {
        const cap = await sr.deleteApiTool(tx, id, toolId);
        if (!cap) return null;
        const { tool, policies } = cap;
        const actor = actorOf(c);
        const voided = await dbRepo.runs.voidPendingToolApprovals(
          tx,
          id,
          [tool.name, `mcp__${srv.name}__${tool.name}`],
          actor,
        );
        const clean = policies.map(({ createdBy: _a, updatedBy: _b, createdAt: _c, updatedAt: _d, ...p }) => p);
        const detail = {
          toolId,
          toolName: tool.name,
          deletedPoliciesCount: String(policies.length),
          deletedPolicies: JSON.stringify(clean),
          voidedApprovalsCount: String(voided.length),
          voidedApprovalIds: JSON.stringify(voided),
        };
        await dbRepo.audit.writeAuditInTx(tx, {
          actor,
          action: 'server.tool.deleted',
          target: id,
          input: { toolId, toolName: tool.name },
          status: 'ok',
          requestId: c.requestId,
          detail,
        });
        return tool;
      });
      if (!deleted) return notFound('tool');
      invalidateGeneratedToolsCache(id);
    }),
  },
});
