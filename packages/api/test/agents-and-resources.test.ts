import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { hashMcpToken } from '@agentport/core';
import { newId, repo, schema } from '@agentport/db';
import {
  type Agent,
  DEFAULT_RUNTIME_DOCKERFILE,
  type RuntimeEnvironment,
  SECRET_MASK,
  type Server,
  type Skill,
  type WorkspaceFiles,
} from '@agentport/shared';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { unzipSync } from 'fflate';
import {
  ADMIN_BUSINESS_ID,
  cleanup,
  createAgent,
  expectProblem,
  infraReady,
  loginCookie,
  request,
  requestZip,
  seedRun,
  startApp,
  type TestApp,
  unique,
} from './helpers.js';
import { listen, type TestServer } from './server.js';

const ready = await infraReady;

describe.skipIf(!ready)('agents and resources', () => {
  let app: TestApp;
  let listener: TestServer;
  let cookie: string;
  const createdAgents: string[] = [];
  const createdServers: string[] = [];
  const createdSkills: string[] = [];
  const createdPlugins: string[] = [];
  const createdEnvs: string[] = [];
  const createdDomains: string[] = [];
  const createdRuns: string[] = [];

  beforeAll(async () => {
    app = await startApp();
    cookie = await loginCookie(app);
    listener = await listen(app);
  });

  afterAll(async () => {
    await listener.close();
    await cleanup(app, {
      agentSlugs: createdAgents,
      serverNames: createdServers,
      skillSlugs: createdSkills,
      runIds: createdRuns,
    });
    if (createdPlugins.length > 0) {
      await app.client.unsafe('delete from plugins where id = any($1::text[])', [
        app.client.array(createdPlugins, 'TEXT'),
      ]);
    }
    for (const envId of createdEnvs) {
      await app.client.unsafe(
        'update runtime_environments set online_version_id = null where id = $1',
        [envId],
      );
      await app.client.unsafe(
        'delete from runtime_environment_versions where environment_id = $1',
        [envId],
      );
      await app.client.unsafe('delete from runtime_environments where id = $1', [envId]);
    }
    if (createdDomains.length > 0) {
      const ids = app.client.array(createdDomains, 'TEXT');
      await app.client.unsafe(
        'update data_domains set online_version_id = null where id = any($1::text[])',
        [ids],
      );
      await app.client.unsafe(
        'delete from data_domain_versions where data_domain_id = any($1::text[])',
        [ids],
      );
      await app.client.unsafe('delete from data_domains where id = any($1::text[])', [ids]);
    }
    await app.close();
  });

  const auth = () => ({ cookie });

  it('1. 专家 CRUD、版本发布/切换与工作区 .claude/ 文件树实时预览', async () => {
    const slug = unique('agent-crud');
    createdAgents.push(slug);
    const created = await request(app, {
      method: 'POST',
      url: '/api/agents',
      headers: auth(),
      payload: {
        slug,
        name: '初版专家',
        role: '前端工程师',
        systemPrompt: 'V1 system instructions',
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const agent = created.json<Agent>();
    expect(agent.id.startsWith('agt_')).toBe(true);
    expect(agent.role).toBe('前端工程师');

    const publishedV1 = await request(app, {
      method: 'POST',
      url: `/api/agents/${agent.id}/publish`,
      headers: auth(),
      payload: { note: 'release v1' },
    });
    expect(publishedV1.statusCode, publishedV1.body).toBe(200);
    expect(publishedV1.json<{ agent: Agent }>().agent.publishedVersion).toBeGreaterThanOrEqual(1);

    const updated = await request(app, {
      method: 'PATCH',
      url: `/api/agents/${agent.id}`,
      headers: auth(),
      payload: { name: '二版专家', role: '数据分析师', systemPrompt: 'V2 system instructions' },
    });
    expect(updated.statusCode, updated.body).toBe(200);
    expect(updated.json<{ agent: Agent }>().agent).toMatchObject({
      name: '二版专家',
      role: '数据分析师',
    });

    const previewV2 = await request(app, {
      method: 'GET',
      url: `/api/agents/${agent.id}/files`,
      headers: auth(),
    });
    expect(previewV2.statusCode, previewV2.body).toBe(200);
    const filesV2 = previewV2.json<WorkspaceFiles>();
    expect(filesV2.claudeMd).toContain('# 二版专家');
    expect(filesV2.claudeMd).toContain('V2 system instructions');
    expect(JSON.parse(filesV2.mcpJson)).toEqual({ mcpServers: {} });

    const rolledBack = await request(app, {
      method: 'POST',
      url: `/api/agents/${agent.id}/rollback`,
      headers: auth(),
      payload: { version: 1 },
    });
    expect(rolledBack.statusCode, rolledBack.body).toBe(200);
    expect(rolledBack.json<{ agent: Agent }>().agent).toMatchObject({
      name: '初版专家',
      role: '前端工程师',
    });

    const previewRestored = await request(app, {
      method: 'GET',
      url: `/api/agents/${agent.id}/files`,
      headers: auth(),
    });
    expect(previewRestored.json<WorkspaceFiles>().claudeMd).toContain('V1 system instructions');

    const deleted = await request(app, {
      method: 'DELETE',
      url: `/api/agents/${agent.id}`,
      headers: auth(),
    });
    expect(deleted.statusCode, deleted.body).toBe(204);
    const afterDelete = await request(app, {
      method: 'GET',
      url: `/api/agents/${agent.id}`,
      headers: auth(),
    });
    expect(afterDelete.statusCode, afterDelete.body).toBe(200);
    expect(afterDelete.json<Agent>().deletedAt).not.toBeNull();
    const activeList = await request(app, { method: 'GET', url: '/api/agents', headers: auth() });
    expect(
      activeList.json<{ items: Array<{ id: string }> }>().items.some((a) => a.id === agent.id),
    ).toBe(false);
  });

  it('2. 专家包 ZIP 导出并真实导回（核对正文字节完整还原）', async () => {
    const slug = unique('pkg-roundtrip');
    const reimportSlug = unique('pkg-reimported');
    const skillSlug = unique('pkg-skill');
    createdAgents.push(slug, reimportSlug);
    createdSkills.push(skillSlug);

    const skillBody = '# 操作手册\n\n含引号 "quoted" 与符号 \\ 和 🚀\n第二行';
    const skillRes = await request(app, {
      method: 'POST',
      url: '/api/skills',
      headers: auth(),
      payload: {
        slug: skillSlug,
        name: '打包技能',
        description: '验证导回字节一致',
        body: skillBody,
      },
    });
    expect(skillRes.statusCode, skillRes.body).toBe(201);
    const skill = skillRes.json<Skill>();

    const resourceText = 'line1\n中文资源字节\nline3\n';
    const putResource = await request(app, {
      method: 'PUT',
      url: `/api/skills/${skill.id}/files/references/guide.md`,
      headers: auth(),
      payload: { content: resourceText },
    });
    expect(putResource.statusCode, putResource.body).toBe(200);

    const prompt = '你是资深专家。\n包含 "引号"、\\反斜杠 与 🚀\n完整保留换行';
    const created = await request(app, {
      method: 'POST',
      url: '/api/agents',
      headers: auth(),
      payload: {
        slug,
        name: '导出测试专家',
        systemPrompt: prompt,
        skillIds: [skill.id],
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const original = created.json<Agent>();

    const exported = await requestZip(app, 'GET', `/api/export/agents/${original.id}`, cookie);
    expect(exported.statusCode, exported.body).toBe(200);
    const entries = unzipSync(exported.rawPayload);
    const decoder = new TextDecoder('utf-8', { fatal: true });
    expect(decoder.decode(entries['CLAUDE.md'])).toContain(prompt);
    expect(decoder.decode(entries[`.claude/skills/${skillSlug}/references/guide.md`])).toBe(
      resourceText,
    );

    const imported = await requestZip(
      app,
      'POST',
      `/api/import/agents?slug=${encodeURIComponent(reimportSlug)}`,
      cookie,
      exported.rawPayload,
    );
    expect(imported.statusCode, imported.body).toBe(201);
    const importedAgent = imported.json<{ agent: Agent }>().agent;
    expect(importedAgent.slug).toBe(reimportSlug);
    expect(importedAgent.systemPrompt).toBe(prompt);
    expect(importedAgent.skillIds).toHaveLength(1);

    const reimportedFiles = await request(app, {
      method: 'GET',
      url: `/api/agents/${importedAgent.id}/files`,
      headers: auth(),
    });
    expect(reimportedFiles.statusCode, reimportedFiles.body).toBe(200);
    const workspace = reimportedFiles.json<WorkspaceFiles>();
    expect(workspace.claudeMd).toContain(prompt);
    expect(
      workspace.skills.some((s) => s.slug === skillSlug && s.content.includes(skillBody)),
    ).toBe(true);
  });

  it('3. MCP Server 三类来源（stdio / 远程 HTTP / HTTP API 生成式 MCP）CRUD 与工具目录', async () => {
    const stdioName = unique('srv-stdio');
    const httpName = unique('srv-http');
    const genName = unique('srv-gen');
    createdServers.push(stdioName, httpName, genName);

    const stdioRes = await request(app, {
      method: 'POST',
      url: '/api/servers',
      headers: auth(),
      payload: {
        name: stdioName,
        kind: 'stdio',
        command: 'npx',
        args: ['-y', 'demo-mcp'],
        env: { API_KEY: 'super-secret-env' },
      },
    });
    expect(stdioRes.statusCode, stdioRes.body).toBe(201);
    const stdio = stdioRes.json<Server>();
    expect(stdio.kind).toBe('stdio');
    if (stdio.kind === 'stdio') expect(stdio.env).toEqual({ API_KEY: SECRET_MASK });
    expect(stdioRes.body).not.toContain('super-secret-env');

    const httpRes = await request(app, {
      method: 'POST',
      url: '/api/servers',
      headers: auth(),
      payload: {
        name: httpName,
        kind: 'http',
        url: 'https://example.com/mcp',
        headers: { Authorization: 'Bearer remote-secret' },
      },
    });
    expect(httpRes.statusCode, httpRes.body).toBe(201);
    const httpSrv = httpRes.json<Server>();
    expect(httpSrv.kind).toBe('http');
    if (httpSrv.kind === 'http') expect(httpSrv.headers).toEqual({ Authorization: SECRET_MASK });

    const genRes = await request(app, {
      method: 'POST',
      url: '/api/servers',
      headers: auth(),
      payload: { name: genName, kind: 'generated', baseUrl: 'https://api.example.com' },
    });
    expect(genRes.statusCode, genRes.body).toBe(201);
    const genSrv = genRes.json<Server>();
    expect(genSrv.kind).toBe('generated');

    const toolRes = await request(app, {
      method: 'POST',
      url: `/api/servers/${genSrv.id}/tools`,
      headers: auth(),
      payload: {
        name: 'get-order',
        description: '查询订单',
        method: 'GET',
        pathTemplate: '/orders/{id}',
        inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
        paramsIn: 'query',
      },
    });
    expect(toolRes.statusCode, toolRes.body).toBe(201);
    const tool = toolRes.json<{ id: string; name: string }>();

    const toolsList = await request(app, {
      method: 'GET',
      url: `/api/servers/${genSrv.id}/tools`,
      headers: auth(),
    });
    expect(toolsList.statusCode, toolsList.body).toBe(200);
    expect(toolsList.json<Array<{ id: string; name: string }>>()).toMatchObject([
      { id: tool.id, name: 'get-order' },
    ]);

    const catalog = await request(app, {
      method: 'GET',
      url: '/api/connector-catalog',
      headers: auth(),
    });
    expect(catalog.statusCode, catalog.body).toBe(200);
    expect(Array.isArray(catalog.json())).toBe(true);

    const patched = await request(app, {
      method: 'PATCH',
      url: `/api/servers/${httpSrv.id}`,
      headers: auth(),
      payload: { description: '已更新描述' },
    });
    expect(patched.statusCode, patched.body).toBe(200);
    expect(patched.json<Server>().description).toBe('已更新描述');

    const del = await request(app, {
      method: 'DELETE',
      url: `/api/servers/${stdio.id}`,
      headers: auth(),
    });
    expect(del.statusCode, del.body).toBe(204);
  });

  it('4. 生成式 MCP 端点 /mcp/:serverId 真实工具列表与调用（service token 边界，拒绝用户会话）', async () => {
    const upstream = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/items/42') {
          return Response.json({ id: 42, title: '真实生成式调用结果' });
        }
        return new Response('not found', { status: 404 });
      },
    });
    try {
      const serverName = unique('gen-mcp-live');
      createdServers.push(serverName);
      const created = await request(app, {
        method: 'POST',
        url: '/api/servers',
        headers: auth(),
        payload: {
          name: serverName,
          kind: 'generated',
          baseUrl: `http://127.0.0.1:${upstream.port}`,
        },
      });
      expect(created.statusCode, created.body).toBe(201);
      const server = created.json<Server>();

      const addTool = await request(app, {
        method: 'POST',
        url: `/api/servers/${server.id}/tools`,
        headers: auth(),
        payload: {
          name: 'get-item',
          description: '按 ID 查条目标题',
          method: 'GET',
          pathTemplate: '/items/{id}',
          inputSchema: { type: 'object', properties: { id: { type: 'integer' } } },
          paramsIn: 'query',
        },
      });
      expect(addTool.statusCode, addTool.body).toBe(201);

      const rotated = await request(app, {
        method: 'POST',
        url: `/api/servers/${server.id}/rotate-token`,
        headers: auth(),
      });
      expect(rotated.statusCode, rotated.body).toBe(200);
      const { token } = rotated.json<{ token: string }>();

      const cookieOnly = await fetch(`${listener.url}/mcp/${server.id}`, {
        method: 'POST',
        headers: {
          cookie,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      });
      expect(cookieOnly.status).toBe(401);

      const client = new Client({ name: 'agentport-api-test', version: '1.0.0' });
      const transport = new StreamableHTTPClientTransport(
        new URL(`${listener.url}/mcp/${server.id}`),
        { requestInit: { headers: { authorization: `Bearer ${token}` } } },
      );
      try {
        await client.connect(transport);
        const listed = await client.listTools();
        expect(listed.tools.map((t) => t.name)).toContain('get-item');

        const callResult = await client.callTool({ name: 'get-item', arguments: { id: 42 } });
        expect(callResult.isError).not.toBe(true);
        const firstBlock = callResult.content[0];
        expect(firstBlock && firstBlock.type === 'text' ? firstBlock.text : '').toContain(
          '真实生成式调用结果',
        );
      } finally {
        await client.close();
      }
    } finally {
      await upstream.stop(true);
    }
  });

  it('5. Skill / Plugin / 子智能体绑定到专家并在渲染文件中生效', async () => {
    const skillSlug = unique('bind-skill');
    const pluginSlug = unique('bind-plugin');
    const childSlug = unique('bind-child');
    const parentSlug = unique('bind-parent');
    createdSkills.push(skillSlug);
    createdAgents.push(childSlug, parentSlug);

    const skillRes = await request(app, {
      method: 'POST',
      url: '/api/skills',
      headers: auth(),
      payload: {
        slug: skillSlug,
        name: '审查技能',
        description: '代码审查步骤',
        body: '## 检查清单\n- 检查边界',
      },
    });
    expect(skillRes.statusCode, skillRes.body).toBe(201);
    const skill = skillRes.json<Skill>();

    const plugin = await repo.plugins.createPluginWithFiles(
      app.db,
      {
        slug: pluginSlug,
        runtimeName: pluginSlug,
        name: '审查插件',
        description: '测试插件',
        version: '1.0.0',
        manifest: { skills: ['lint'], agents: [], hasHooks: false, mcpServers: [] },
      },
      [
        { path: '.claude-plugin/plugin.json', content: JSON.stringify({ name: pluginSlug }) },
        { path: 'skills/lint/SKILL.md', content: '# lint skill', executable: false },
      ],
    );
    createdPlugins.push(plugin.id);

    const childRes = await createAgent(app, cookie, { slug: childSlug, track: createdAgents });
    const child = childRes.json<Agent>();

    const parentRes = await request(app, {
      method: 'POST',
      url: '/api/agents',
      headers: auth(),
      payload: {
        slug: parentSlug,
        name: '主专家',
        systemPrompt: 'Coordinate sub-agents and skills.',
        skillIds: [skill.id],
        subAgentIds: [child.id],
        pluginBindings: [{ pluginId: plugin.id, allowHooks: false, allowMcp: false }],
      },
    });
    expect(parentRes.statusCode, parentRes.body).toBe(201);
    const parent = parentRes.json<Agent>();
    expect(parent.pluginBindings).toEqual([
      { pluginId: plugin.id, allowHooks: false, allowMcp: false },
    ]);

    const filesRes = await request(app, {
      method: 'GET',
      url: `/api/agents/${parent.id}/files`,
      headers: auth(),
    });
    expect(filesRes.statusCode, filesRes.body).toBe(200);
    const files = filesRes.json<WorkspaceFiles>();
    expect(files.skills.some((entry) => entry.slug === skillSlug)).toBe(true);
    expect(files.subAgents.some((entry) => entry.slug === childSlug)).toBe(true);
    expect(files.claudeMd).toContain(skillSlug);
    expect(files.claudeMd).toContain(childSlug);

    const detail = await request(app, {
      method: 'GET',
      url: `/api/agents/${parent.id}`,
      headers: auth(),
    });
    expect(detail.json<Agent>().pluginBindings).toEqual([
      { pluginId: plugin.id, allowHooks: false, allowMcp: false },
    ]);
  });

  it('6. 运行环境 CRUD 与默认环境解析', async () => {
    const envName = unique('rtenv');
    const created = await request(app, {
      method: 'POST',
      url: '/api/runtime-environments',
      headers: auth(),
      payload: { name: envName },
    });
    expect(created.statusCode, created.body).toBe(201);
    const env = created.json<RuntimeEnvironment>();
    createdEnvs.push(env.id);
    expect(env).toMatchObject({
      name: envName,
      isDefault: false,
      onlineVersionId: null,
      dockerfile: DEFAULT_RUNTIME_DOCKERFILE,
    });

    const patched = await request(app, {
      method: 'PATCH',
      url: `/api/runtime-environments/${env.id}`,
      headers: auth(),
      payload: { name: `${envName}-v2`, dockerfile: 'FROM base:latest\nRUN echo ok\n' },
    });
    expect(patched.statusCode, patched.body).toBe(200);
    expect(patched.json<RuntimeEnvironment>().dockerfile).toBe('FROM base:latest\nRUN echo ok\n');

    const queued = await request(app, {
      method: 'POST',
      url: `/api/runtime-environments/${env.id}/versions`,
      headers: auth(),
    });
    expect(queued.statusCode, queued.body).toBe(202);
    const version = queued.json<{ id: string }>();

    await app.client.unsafe(
      `update runtime_environment_versions
          set status = 'ready', image_tag = $2, image_id = $3, finished_at = now()
        where id = $1`,
      [version.id, `rt-${version.id}`, `sha256:${'b'.repeat(64)}`],
    );
    const published = await request(app, {
      method: 'PUT',
      url: `/api/runtime-environments/${env.id}/online-version`,
      headers: auth(),
      payload: { versionId: version.id },
    });
    expect(published.statusCode, published.body).toBe(200);
    expect(published.json<RuntimeEnvironment>().onlineVersionId).toBe(version.id);

    const agentSlug = unique('rtenv-bound');
    createdAgents.push(agentSlug);
    const agentRes = await request(app, {
      method: 'POST',
      url: '/api/agents',
      headers: auth(),
      payload: { slug: agentSlug, name: '绑定环境专家', runtimeEnvironmentId: env.id },
    });
    expect(agentRes.statusCode, agentRes.body).toBe(201);
    const agent = agentRes.json<Agent>();
    expect(agent.runtimeEnvironmentId).toBe(env.id);

    // 绑定中不可删，解绑回默认环境（null）后可删除
    expectProblem(
      await request(app, {
        method: 'DELETE',
        url: `/api/runtime-environments/${env.id}`,
        headers: auth(),
      }),
      'CONFLICT',
    );
    const unbound = await request(app, {
      method: 'PATCH',
      url: `/api/agents/${agent.id}`,
      headers: auth(),
      payload: { runtimeEnvironmentId: null },
    });
    expect(unbound.statusCode, unbound.body).toBe(200);
    expect(unbound.json<{ agent: Agent }>().agent.runtimeEnvironmentId).toBeNull();
    const republished = await request(app, {
      method: 'POST',
      url: `/api/agents/${agent.id}/publish`,
      headers: auth(),
      payload: { note: 'switch to default env' },
    });
    expect(republished.statusCode, republished.body).toBe(200);

    const deleted = await request(app, {
      method: 'DELETE',
      url: `/api/runtime-environments/${env.id}`,
      headers: auth(),
    });
    expect(deleted.statusCode, deleted.body).toBe(204);
  });

  it('7. 数据域（Data Domain）配置与查询身份隔离', async () => {
    const receivedProperties: Array<Record<string, string>> = [];
    const fakeWren = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname !== '/query') return new Response('not found', { status: 404 });
        const payload = (await req.json()) as { properties?: Record<string, string> };
        const props = payload.properties ?? {};
        receivedProperties.push(props);
        if (props.department === "'HR'") {
          return Response.json({
            ok: true,
            columns: ['name', 'department'],
            rows: [['Alice', 'HR']],
            rowCount: 1,
            truncated: false,
          });
        }
        return Response.json({
          ok: true,
          columns: ['name', 'department'],
          rows: [['Carol', 'Sales']],
          rowCount: 1,
          truncated: false,
        });
      },
    });
    const ddApp = await startApp({ WREN_RUNTIME_URL: `http://127.0.0.1:${fakeWren.port}` });
    const ddListener = await listen(ddApp);
    try {
      const ddCookie = await loginCookie(ddApp);
      const slug = unique('dd-iso');
      const createRes = await request(ddApp, {
        method: 'POST',
        url: '/api/data-domains',
        headers: { cookie: ddCookie },
        payload: {
          name: '隔离数据域',
          slug,
          description: '身份隔离测试',
          datasource: 'duckdb',
          connection: { url: '/tmp/warehouse.duckdb' },
          queryApprovalMode: 'off',
        },
      });
      expect(createRes.statusCode, createRes.body).toBe(201);
      const domain = createRes.json<{ id: string }>();
      createdDomains.push(domain.id);
      createdServers.push(`dd-${slug}`);

      const versionId = newId('dataDomainVersion');
      await ddApp.client.unsafe(
        `insert into data_domain_versions (id, data_domain_id, status, project_files, mdl_manifest, log_tail)
         values ($1, $2, 'ready', '{}'::jsonb, $3, '')`,
        [versionId, domain.id, JSON.stringify({ catalog: 'wren', schema: 'public', models: [] })],
      );
      const publishRes = await request(ddApp, {
        method: 'PUT',
        url: `/api/data-domains/${domain.id}/online-version`,
        headers: { cookie: ddCookie },
        payload: { versionId },
      });
      expect(publishRes.statusCode, publishRes.body).toBe(200);

      const bizHR = unique('biz-hr');
      const bizSales = unique('biz-sales');
      for (const [bizId, dept] of [
        [bizHR, "'HR'"],
        [bizSales, "'Sales'"],
      ] as const) {
        const up = await request(ddApp, {
          method: 'PUT',
          url: `/api/data-domains/${domain.id}/identities/${encodeURIComponent(bizId)}`,
          headers: { cookie: ddCookie },
          payload: { properties: { department: dept } },
        });
        expect(up.statusCode, up.body).toBe(200);
      }

      const [srvRow] = await ddApp.client.unsafe<Array<{ id: string }>>(
        "select id from servers where kind = 'data_domain' and config->>'dataDomainId' = $1",
        [domain.id],
      );
      const serverId = srvRow?.id ?? '';
      expect(serverId).toBeTruthy();

      const agentSlug = unique('dd-agent');
      createdAgents.push(agentSlug);
      const agentId = newId('agent');
      await ddApp.db.insert(schema.agents).values({
        id: agentId,
        slug: agentSlug,
        name: agentSlug,
        model: 'claude-sonnet-5-5',
        createdBy: ADMIN_BUSINESS_ID,
        ownerBusinessId: ADMIN_BUSINESS_ID,
      });
      await ddApp.db.insert(schema.agentServers).values({ agentId, serverId });

      const tokenHR = crypto
        .getRandomValues(new Uint8Array(24))
        .toBase64({ alphabet: 'base64url', omitPadding: true });
      const tokenSales = crypto
        .getRandomValues(new Uint8Array(24))
        .toBase64({ alphabet: 'base64url', omitPadding: true });

      const runHR = await seedRun(ddApp, agentId, {
        runId: unique('dd-run-hr'),
        mcpTokenHash: hashMcpToken(tokenHR),
        subject: { kind: 'user', businessId: bizHR },
      });
      const runSales = await seedRun(ddApp, agentId, {
        runId: unique('dd-run-sales'),
        mcpTokenHash: hashMcpToken(tokenSales),
        subject: { kind: 'user', businessId: bizSales },
      });
      createdRuns.push(runHR.runId, runSales.runId);

      const queryAs = async (runId: string, token: string): Promise<string> => {
        const client = new Client({ name: 'dd-test', version: '1.0.0' });
        const transport = new StreamableHTTPClientTransport(
          new URL(`${ddListener.url}/mcp/${serverId}`),
          {
            requestInit: {
              headers: { authorization: `Bearer ${token}`, 'x-agentport-run-id': runId },
            },
          },
        );
        await client.connect(transport);
        try {
          const result = await client.callTool({
            name: 'run_sql',
            arguments: { sql: 'SELECT name, department FROM employees' },
          });
          expect(result.isError).not.toBe(true);
          const block = result.content[0];
          return block && block.type === 'text' ? block.text : '';
        } finally {
          await client.close();
        }
      };

      expect(await queryAs(runHR.runId, tokenHR)).toContain('"HR"');
      expect(await queryAs(runSales.runId, tokenSales)).toContain('"Sales"');
      expect(receivedProperties).toEqual([{ department: "'HR'" }, { department: "'Sales'" }]);

      // 验证非 run token / 加密配置未泄露
      const logs = await request(ddApp, {
        method: 'GET',
        url: `/api/data-domains/${domain.id}/query-logs`,
        headers: { cookie: ddCookie },
      });
      expect(logs.statusCode, logs.body).toBe(200);
      expect(
        logs
          .json<{ items: Array<{ actorBusinessId: string }> }>()
          .items.map((r) => r.actorBusinessId)
          .sort(),
      ).toEqual([bizHR, bizSales].sort());
    } finally {
      await ddListener.close();
      await ddApp.close();
      await fakeWren.stop(true);
    }
  });
});
