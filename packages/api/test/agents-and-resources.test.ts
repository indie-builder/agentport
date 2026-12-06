import { afterAll, beforeAll, describe, expect, it } from 'bun:test';

import { hashMcpToken } from '@agentport/core';
import { newId, repo, schema } from '@agentport/db';
import { type Agent, DEFAULT_RUNTIME_DOCKERFILE, SECRET_MASK, type WorkspaceFiles } from '@agentport/shared';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { unzipSync } from 'fflate';

import { type IdObj, type Items, startSuite, T, type TestSuite } from './helpers.js';

const ready = await T.ready;
type AgWrap = { agent: Agent };
type Hdrs = Record<string, string>;

async function withMcp<T>(url: string, headers: Hdrs, fn: (c: Client) => Promise<T>) {
  const c = new Client({ name: 'agentport-api-test', version: '1.0.0' });
  await c.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
  try {
    return await fn(c);
  } finally {
    await c.close();
  }
}

const apiTool = (name: string, pathTemplate: string, type: string) => {
  const inputSchema = { type: 'object', properties: { id: { type } } };
  return { name, description: name, method: 'GET', pathTemplate, paramsIn: 'query', inputSchema };
};

describe.skipIf(!ready)('agents and resources', () => {
  let s: TestSuite;
  let baseUrl: string;
  beforeAll(async () => {
    s = await startSuite();
    baseUrl = s.listen();
  });
  afterAll(() => s.close());

  it('1. 专家 CRUD、版本发布/切换与工作区 .claude/ 文件树实时预览', async () => {
    const v1 = { name: '初版专家', role: '前端工程师', systemPrompt: 'V1 system instructions' };
    const a = await s.agent(v1);
    const au = `agents/${a.id}`;
    expect(a).toMatchObject({ id: expect.stringMatching(/^agt_/), role: '前端工程师' });
    const pub = await s.post<AgWrap>(`${au}/publish`, { note: 'release v1' }, 200);
    expect(pub.agent.publishedVersion).toBeGreaterThanOrEqual(1);
    const v2 = { name: '二版专家', role: '数据分析师', systemPrompt: 'V2 system instructions' };
    await T.has(s.patch(au, v2), { agent: { name: '二版专家', role: '数据分析师' } });
    const f2 = await s.get<WorkspaceFiles>(`${au}/files`);
    expect(f2.claudeMd).toContain('# 二版专家');
    expect(f2.claudeMd).toContain('V2 system instructions');
    expect(JSON.parse(f2.mcpJson)).toEqual({ mcpServers: {} });
    const rbWant = { agent: { name: '初版专家', role: '前端工程师' } };
    await T.has(s.post(`${au}/rollback`, { version: 1 }, 200), rbWant);
    const f1 = await s.get<WorkspaceFiles>(`${au}/files`);
    expect(f1.claudeMd).toContain('V1 system instructions');
    await s.del(au);
    await T.has(s.get(au), { deletedAt: T.s });
    expect((await s.get<Items>('agents')).items.some((x) => x.id === a.id)).toBe(false);
  });

  it('2. 专家包 ZIP 导出并真实导回（核对正文字节完整还原）', async () => {
    const [reSlug, skSlug] = [T.u('pkg-reimported'), T.u('pkg-skill')];
    s.tr.agents.push(reSlug);
    const skBody = '# 操作手册\n\n含引号 "quoted" 与符号 \\ 和 🚀\n第二行';
    const sk = await s.skill({ slug: skSlug, name: '打包技能', body: skBody });
    const resTxt = 'line1\n中文资源字节\nline3\n';
    await s.put(`skills/${sk.id}/files/references/guide.md`, { content: resTxt });
    const prompt = '你是资深专家。\n包含 "引号"、\\反斜杠 与 🚀\n完整保留换行';
    const orig = await s.agent({ name: '导出测试专家', systemPrompt: prompt, skillIds: [sk.id] });
    const exp = await s.raw('GET', `export/agents/${orig.id}`, undefined, 200);
    const entries = unzipSync(exp.rawPayload);
    const dec = new TextDecoder('utf-8', { fatal: true });
    expect(dec.decode(entries['CLAUDE.md'])).toContain(prompt);
    expect(dec.decode(entries[`.claude/skills/${skSlug}/references/guide.md`])).toBe(resTxt);
    const imp = await s.raw('POST', `import/agents?slug=${T.enc(reSlug)}`, exp.rawPayload, 201);
    const impAgent = imp.json<AgWrap>().agent;
    expect(impAgent).toMatchObject({ slug: reSlug, systemPrompt: prompt });
    expect(impAgent.skillIds).toHaveLength(1);
    const ws = await s.get<WorkspaceFiles>(`agents/${impAgent.id}/files`);
    expect(ws.claudeMd).toContain(prompt);
    expect(ws.skills.some((x) => x.slug === skSlug && x.content.includes(skBody))).toBe(true);
  });

  it('3. MCP Server 三类来源（stdio / 远程 HTTP / HTTP API 生成式 MCP）CRUD 与工具目录', async () => {
    const n1 = T.u('srv-stdio');
    s.tr.servers.push(n1);
    const p1 = { name: n1, kind: 'stdio', command: 'npx', args: ['-y', 'demo-mcp'] };
    const stdioRes = await s.raw('POST', 'servers', { ...p1, env: { API_KEY: 'super-secret-env' } }, 201);
    const stdio = stdioRes.json<IdObj>();
    expect(stdio).toMatchObject({ kind: 'stdio', env: { API_KEY: SECRET_MASK } });
    expect(stdioRes.body).not.toContain('super-secret-env');
    const hdrs = { Authorization: 'Bearer remote-secret' };
    const hSrv = await s.server({ kind: 'http', url: 'https://example.com/mcp', headers: hdrs });
    expect(hSrv).toMatchObject({ kind: 'http', headers: { Authorization: SECRET_MASK } });
    const gSrv = await s.server({ baseUrl: 'https://api.example.com' });
    expect(gSrv).toMatchObject({ kind: 'generated' });
    const tu = `servers/${gSrv.id}/tools`;
    const tl = await s.post<IdObj>(tu, apiTool('get-order', '/orders/{id}', 'string'));
    expect(await s.get(tu)).toMatchObject([{ id: tl.id, name: 'get-order' }]);
    expect(Array.isArray(await s.get('connector-catalog'))).toBe(true);
    const d = { description: '已更新描述' };
    await T.has(s.patch(`servers/${hSrv.id}`, d), d);
    await s.del(`servers/${stdio.id}`);
  });

  it('4. 生成式 MCP 端点 /mcp/:serverId 真实工具列表与调用（service token 边界，拒绝用户会话）', async () => {
    const upUrl = s.mock('/items/42', () => Response.json({ id: 42, title: '真实生成式调用结果' }));
    const srv = await s.server({ baseUrl: upUrl });
    await s.post(`servers/${srv.id}/tools`, apiTool('get-item', '/items/{id}', 'integer'));
    const rot = await s.post<{ token: string }>(`servers/${srv.id}/rotate-token`, undefined, 200);
    const accept = 'application/json, text/event-stream';
    const headers = { cookie: s.cookie, 'content-type': 'application/json', accept };
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    const url = `${baseUrl}/mcp/${srv.id}`;
    expect((await fetch(url, { method: 'POST', headers, body })).status).toBe(401);
    await withMcp(url, { authorization: `Bearer ${rot.token}` }, async (mc) => {
      expect((await mc.listTools()).tools.map((t) => t.name)).toContain('get-item');
      const res = await mc.callTool({ name: 'get-item', arguments: { id: 42 } });
      expect(res.isError).not.toBe(true);
      const b = res.content[0];
      expect(b && b.type === 'text' ? b.text : '').toContain('真实生成式调用结果');
    });
  });

  it('5. Skill / Plugin / 子智能体绑定到专家并在渲染文件中生效', async () => {
    const [sk, pl, ch] = [T.u('bind-skill'), T.u('bind-plugin'), T.u('bind-child')];
    const skill = await s.skill({ slug: sk, name: '审查技能', body: '## 检查清单\n- 检查边界' });
    const manifest = { skills: ['lint'], agents: [], hasHooks: false, mcpServers: [] };
    const p0 = { slug: pl, runtimeName: pl, name: '审查插件', description: '测试插件' };
    const pFiles = [
      { path: '.claude-plugin/plugin.json', content: JSON.stringify({ name: pl }) },
      { path: 'skills/lint/SKILL.md', content: '# lint skill', executable: false },
    ];
    const meta = { ...p0, version: '1.0.0', manifest };
    const plugin = await repo.plugins.createPluginWithFiles(s.app.db, meta, pFiles);
    s.tr.plugins.push(plugin.id);
    const child = await s.agent({ slug: ch });
    const bindings = [{ pluginId: plugin.id, allowHooks: false, allowMcp: false }];
    const a0 = { name: '主专家', systemPrompt: 'Coordinate sub-agents and skills.' };
    const parent = await s.agent({
      ...a0,
      skillIds: [skill.id],
      subAgentIds: [child.id],
      pluginBindings: bindings,
    });
    expect(parent.pluginBindings).toEqual(bindings);
    const files = await s.get<WorkspaceFiles>(`agents/${parent.id}/files`);
    expect(files.skills.some((e) => e.slug === sk)).toBe(true);
    expect(files.subAgents.some((e) => e.slug === ch)).toBe(true);
    expect(files.claudeMd).toContain(sk);
    expect(files.claudeMd).toContain(ch);
    await T.has(s.get(`agents/${parent.id}`), { pluginBindings: bindings });
  });

  it('6. 运行环境 CRUD 与默认环境解析', async () => {
    const name = T.u('rtenv');
    const env = await s.post<IdObj>('runtime-environments', { name });
    const def = { name, isDefault: false, onlineVersionId: null };
    expect(env).toMatchObject({ ...def, dockerfile: DEFAULT_RUNTIME_DOCKERFILE });
    s.tr.envs.push(env.id);
    const eu = `runtime-environments/${env.id}`;
    const dockerfile = 'FROM base:latest\nRUN echo ok\n';
    await T.has(s.patch(eu, { name: `${name}-v2`, dockerfile }), { dockerfile });
    const v = await s.post<IdObj>(`${eu}/versions`, undefined, 202);
    await s.sql(
      "update runtime_environment_versions set status='ready', image_tag=$2, image_id=$3, finished_at=now() where id=$1",
      [v.id, `rt-${v.id}`, `sha256:${'b'.repeat(64)}`],
    );
    await T.has(s.put(`${eu}/online-version`, { versionId: v.id }), { onlineVersionId: v.id });
    const a = await s.agent({ name: '绑定环境专家', runtimeEnvironmentId: env.id });
    expect(a.runtimeEnvironmentId).toBe(env.id);
    await s.prob('DELETE', eu, 'CONFLICT');
    const nul = { agent: { runtimeEnvironmentId: null } };
    await T.has(s.patch(`agents/${a.id}`, { runtimeEnvironmentId: null }), nul);
    await s.post(`agents/${a.id}/publish`, { note: 'switch to default env' }, 200);
    await s.del(eu);
  });

  it('7. 数据域（Data Domain）配置与查询身份隔离', async () => {
    const received: Hdrs[] = [];
    const wrenUrl = s.mock('/query', async (req) => {
      const body = (await req.json()) as { properties?: Hdrs };
      const props = body.properties ?? {};
      received.push(props);
      const rows = [props.department === "'HR'" ? ['Alice', 'HR'] : ['Carol', 'Sales']];
      const cols = ['name', 'department'];
      return Response.json({ ok: true, columns: cols, rows, rowCount: 1, truncated: false });
    });
    const dd = await startSuite({ WREN_RUNTIME_URL: wrenUrl });
    const ddUrl = dd.listen();
    try {
      const slug = T.u('dd-iso');
      const d0 = { name: '隔离数据域', slug, description: '身份隔离测试', datasource: 'duckdb' };
      const d1 = { connection: { url: '/tmp/warehouse.duckdb' }, queryApprovalMode: 'off' };
      const dom = await dd.post<IdObj>('data-domains', { ...d0, ...d1 });
      const du = `data-domains/${dom.id}`;
      dd.tr.domains.push(dom.id);
      dd.tr.servers.push(`dd-${slug}`);
      const vid = newId('dataDomainVersion');
      const mdl = JSON.stringify({ catalog: 'wren', schema: 'public', models: [] });
      await dd.sql(
        "insert into data_domain_versions (id, data_domain_id, status, project_files, mdl_manifest, log_tail) values ($1, $2, 'ready', '{}'::jsonb, $3, '')",
        [vid, dom.id, mdl],
      );
      await dd.put(`${du}/online-version`, { versionId: vid });
      const [hr, sales] = [T.u('biz-hr'), T.u('biz-sales')];
      const idents = [
        [hr, "'HR'"],
        [sales, "'Sales'"],
      ] as const;
      for (const [biz, department] of idents)
        await dd.put(`${du}/identities/${T.enc(biz)}`, { properties: { department } });
      const qSrv = "select id from servers where kind='data_domain' and config->>'dataDomainId'=$1";
      const sid = await dd.val<string>(qSrv, [dom.id]);
      expect(sid).toBeTruthy();
      const [aSlug, aid] = [T.u('dd-agent'), newId('agent')];
      dd.tr.agents.push(aSlug);
      const ag = { id: aid, slug: aSlug, name: aSlug, model: 'claude-sonnet-5-5' };
      const agRow = { ...ag, createdBy: T.admin, ownerBusinessId: T.admin };
      await dd.app.db.insert(schema.agents).values(agRow);
      await dd.app.db.insert(schema.agentServers).values({ agentId: aid, serverId: sid ?? '' });
      const runQuery = async (biz: string) => {
        const bytes = crypto.getRandomValues(new Uint8Array(24));
        const tok = bytes.toBase64({ alphabet: 'base64url', omitPadding: true });
        const runOpts = { runId: T.u('dd-run'), mcpTokenHash: hashMcpToken(tok), biz };
        const { runId } = await dd.run(aid, runOpts);
        const hdrs = { authorization: `Bearer ${tok}`, 'x-agentport-run-id': runId };
        const sqlArg = { sql: 'SELECT name, department FROM employees' };
        return withMcp(`${ddUrl}/mcp/${sid}`, hdrs, async (mc) => {
          const r = await mc.callTool({ name: 'run_sql', arguments: sqlArg });
          expect(r.isError).not.toBe(true);
          const b = r.content[0];
          return b && b.type === 'text' ? b.text : '';
        });
      };
      expect(await runQuery(hr)).toContain('"HR"');
      expect(await runQuery(sales)).toContain('"Sales"');
      expect(received).toEqual([{ department: "'HR'" }, { department: "'Sales'" }]);
      const logs = await dd.get<Items<{ actorBusinessId: string }>>(`${du}/query-logs`);
      expect(logs.items.map((r) => r.actorBusinessId).sort()).toEqual([hr, sales].sort());
    } finally {
      await dd.close();
    }
  });

  it('8. listAgents sort=recent（LATERAL + keyset 游标分页）与 reference 列表一致', async () => {
    const tag = T.u('recent');
    const [aOld, aNew, aUnused] = await Promise.all([
      s.agent({ name: `${tag}-old` }),
      s.agent({ name: `${tag}-new` }),
      s.agent({ name: `${tag}-unused` }),
    ]);
    await s.run(aOld.id, { createdAt: new Date('2026-06-01T00:00:00.000Z') });
    await s.run(aNew.id, { createdAt: new Date('2026-06-02T00:00:00.000Z') });

    const p1 = await s.get<{ items: Array<{ id: string; lastUsedAt: string | null }>; nextCursor: string | null }>(
      `agents?q=${T.enc(tag)}&sort=recent&limit=2`,
    );
    expect(p1.items.map((x) => x.id)).toEqual([aNew.id, aOld.id]);
    expect(p1.items[0]?.lastUsedAt).toBe('2026-06-02T00:00:00.000Z');
    expect(p1.items[1]?.lastUsedAt).toBe('2026-06-01T00:00:00.000Z');
    expect(p1.nextCursor).not.toBeNull();

    const p2 = await s.get<{ items: Array<{ id: string; lastUsedAt: string | null }>; nextCursor: string | null }>(
      `agents?q=${T.enc(tag)}&sort=recent&limit=2&cursor=${T.enc(p1.nextCursor ?? '')}`,
    );
    expect(p2.items.map((x) => x.id)).toEqual([aUnused.id]);
    expect(p2.items[0]?.lastUsedAt).toBeNull();

    const ref = await s.get<{ items: Array<{ id: string }>; truncated: boolean }>('agents/reference');
    expect(ref.items.map((x) => x.id)).toEqual(expect.arrayContaining([aOld.id, aNew.id, aUnused.id]));
  });
});
