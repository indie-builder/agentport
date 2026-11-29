import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Agent } from '@agentport/shared';
import { AGENT_PACKAGE_SIDECAR } from '@agentport/shared';
import {
  cleanup,
  createAgent,
  expectProblem,
  infraReady,
  loginCookie,
  request,
  requestZip,
  startApp,
  type TestApp,
  unique,
} from './helpers.js';
import type { AgentSpec, ChildSpec, PackageSpec, SkillSpec } from './package-fixtures.js';
import { packageFiles, packageZip, rawZip, sidecarOf, unzipPackage } from './package-fixtures.js';

const ready = await infraReady;

interface ImportResult {
  agent: Agent;
  createdServers: string[];
  reusedServers: string[];
  createdSkills: string[];
  createdSubAgents: string[];
  warnings: string[];
}

interface PortableTool {
  name: string;
  description: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  pathTemplate: string;
  inputSchema: Record<string, unknown>;
  paramsIn: 'body' | 'query';
  enabled: boolean;
  approvalMode: 'allow' | 'ask' | 'deny';
}

describe.skipIf(!ready)('sub-agent packages (official files)', () => {
  let app: TestApp;
  let cookie: string;
  const createdAgents: string[] = [];
  const createdServers: string[] = [];
  const createdSkills: string[] = [];

  beforeAll(async () => {
    app = await startApp();
    cookie = await loginCookie(app);
  });

  afterAll(async () => {
    await cleanup(app, {
      agentSlugs: createdAgents,
      serverNames: createdServers,
      skillSlugs: createdSkills,
    });
    await app.close();
  });

  const auth = () => ({ cookie });
  const importPackage = (spec: PackageSpec) =>
    requestZip(app, 'POST', '/api/import/agents', cookie, packageZip(spec));
  const exportFiles = async (id: string) => {
    const res = await requestZip(app, 'GET', `/api/export/agents/${id}`, cookie);
    expect(res.statusCode, res.body).toBe(200);
    return unzipPackage(res.rawPayload);
  };

  const child = (slug: string, overrides: Partial<ChildSpec> = {}): ChildSpec => ({
    slug,
    name: `Child ${slug}`,
    systemPrompt: `prompt for ${slug}`,
    ...overrides,
  });
  const skill = (slug: string): SkillSpec => ({
    slug,
    name: `Skill ${slug}`,
    description: `skill ${slug}`,
    body: '# steps',
  });
  const agent = (slug: string, overrides: Partial<AgentSpec> = {}): AgentSpec => ({
    slug,
    name: `Parent ${slug}`,
    systemPrompt: 'parent prompt',
    ...overrides,
  });

  const agentRow = async (
    slug: string,
  ): Promise<{ id: string; parent_id: string | null } | undefined> => {
    const res = await app.client.unsafe<{ id: string; parent_id: string | null }[]>(
      'select id, parent_id from agents where slug = $1',
      [slug],
    );
    return res[0];
  };
  const versionsOf = async (agentId: string) => {
    const res = await app.client.unsafe<{ version: number; snapshot: Agent }[]>(
      'select version, snapshot from agent_versions where agent_id = $1 order by version',
      [agentId],
    );
    return res;
  };
  const boundSkillSlugs = async (agentId: string): Promise<string[]> => {
    const res = await app.client.unsafe<{ slug: string }[]>(
      'select s.slug from agent_skills a join skills s on s.id = a.skill_id where a.agent_id = $1 order by s.slug',
      [agentId],
    );
    return res.map((row) => row.slug);
  };
  const boundServerNames = async (agentId: string): Promise<string[]> => {
    const res = await app.client.unsafe<{ name: string }[]>(
      'select s.name from agent_servers a join servers s on s.id = a.server_id where a.agent_id = $1 order by s.name',
      [agentId],
    );
    return res.map((row) => row.name);
  };
  const sorted = (values: string[]) => [...values].sort((a, b) => a.localeCompare(b));

  it('creates a parent and two fresh children with exact bindings', async () => {
    const parentSlug = unique('bundle-parent');
    const firstSlug = unique('bundle-child-a');
    const secondSlug = unique('bundle-child-b');
    const sharedServer = unique('bundle-srv-shared');
    const firstServer = unique('bundle-srv-a');
    const rootSkill = unique('bundle-skill-root');
    const firstSkill = unique('bundle-skill-a');
    const secondSkill = unique('bundle-skill-b');
    createdAgents.push(parentSlug, firstSlug, secondSlug);
    createdServers.push(sharedServer, firstServer);
    createdSkills.push(rootSkill, firstSkill, secondSkill);

    const res = await importPackage({
      agent: agent(parentSlug, {
        serverNames: [sharedServer],
        skillSlugs: [rootSkill],
      }),
      servers: [
        {
          name: sharedServer,
          description: '',
          kind: 'generated',
          baseUrl: 'https://jsonplaceholder.typicode.com',
          secretKeys: [],
        },
        {
          name: firstServer,
          description: '',
          kind: 'generated',
          baseUrl: 'https://jsonplaceholder.typicode.com',
          secretKeys: [],
          tools: [
            {
              name: 'list-a',
              description: '',
              method: 'GET',
              pathTemplate: '/list-a',
              inputSchema: { type: 'object', properties: {} },
              paramsIn: 'query',
              approvalMode: 'allow',
              enabled: true,
            },
          ],
        },
      ],
      skills: [skill(rootSkill), skill(firstSkill), skill(secondSkill)],
      subAgents: [
        child(firstSlug, {
          serverNames: [firstServer],
          skills: [firstSkill],
          permissionMode: 'plan',
        }),
        child(secondSlug, { skills: [secondSkill] }),
      ],
    });

    expect(res.statusCode, res.body).toBe(201);
    const body = res.json<ImportResult>();
    expect(body.createdSubAgents).toEqual([firstSlug, secondSlug]);
    expect(body.agent.subAgentIds).toHaveLength(2);
    expect(body.warnings).toEqual([]);

    const parent = await agentRow(parentSlug);
    const first = await agentRow(firstSlug);
    const second = await agentRow(secondSlug);
    if (!parent) throw new Error('expected imported parent agent');
    expect(first?.parent_id).toBe(parent.id);
    expect(second?.parent_id).toBe(parent.id);
    expect(body.agent.id).toBe(parent.id);

    expect(await boundSkillSlugs(parent?.id ?? '')).toEqual([rootSkill]);
    expect(await boundSkillSlugs(first?.id ?? '')).toEqual([firstSkill]);
    expect(await boundSkillSlugs(second?.id ?? '')).toEqual([secondSkill]);
    expect(await boundServerNames(parent?.id ?? '')).toEqual([sharedServer]);
    expect(await boundServerNames(first?.id ?? '')).toEqual([firstServer]);
    expect(await boundServerNames(second?.id ?? '')).toEqual([]);

    for (const row of [parent, first, second]) {
      const versions = await versionsOf(row?.id ?? '');
      expect(versions).toHaveLength(1);
      expect(versions[0]?.version).toBe(1);
    }
    expect((await versionsOf(first?.id ?? ''))[0]?.snapshot.parentId).toBe(parent?.id);
    expect((await versionsOf(parent?.id ?? ''))[0]?.snapshot.subAgentIds).toHaveLength(2);

    const tools = await app.client.unsafe<{ server_id: string; name: string }[]>(
      'select server_id, name from api_tools where name = $1',
      ['list-a'],
    );
    expect(tools).toHaveLength(1);
    expect(tools[0]?.server_id).toBe(
      (
        await app.client.unsafe<{ id: string }[]>('select id from servers where name = $1', [
          firstServer,
        ])
      )[0]?.id,
    );
  });

  it('warns when a reused skill differs and preserves the existing body', async () => {
    const skillSlug = unique('bundle-skill-drift');
    const parentSlug = unique('bundle-skill-drift-parent');
    const childSlug = unique('bundle-skill-drift-child');
    createdSkills.push(skillSlug);
    createdAgents.push(parentSlug, childSlug);
    const seeded = await request(app, {
      method: 'POST',
      url: '/api/skills',
      headers: auth(),
      payload: { ...skill(skillSlug), body: 'existing instructions' },
    });
    expect(seeded.statusCode).toBe(201);

    const res = await importPackage({
      agent: agent(parentSlug),
      skills: [{ ...skill(skillSlug), body: 'incoming instructions' }],
      subAgents: [child(childSlug, { skills: [skillSlug] })],
    });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json<ImportResult>().warnings).toEqual([
      `已存在同名技能「${skillSlug}」，其内容与导入包不同，已保留原配置`,
    ]);
    const stored = await app.client.unsafe<{ body: string }[]>(
      'select body from skills where slug = $1',
      [skillSlug],
    );
    expect(stored[0]?.body).toBe('existing instructions');
    expect(await boundSkillSlugs(res.json<ImportResult>().agent.id)).toEqual([]);
  });

  it('suffixes a child slug that already belongs to another parent, without touching it', async () => {
    const oldParentSlug = unique('bundle-old-parent');
    const oldChildSlug = unique('bundle-old-child');
    const oldParent = (
      await createAgent(app, cookie, { slug: oldParentSlug, track: createdAgents })
    ).json<Agent>();
    const oldChild = (
      await createAgent(app, cookie, { slug: oldChildSlug, track: createdAgents })
    ).json<Agent>();
    const bound = await request(app, {
      method: 'PATCH',
      url: `/api/agents/${oldParent.id}`,
      headers: auth(),
      payload: { subAgentIds: [oldChild.id] },
    });
    expect(bound.statusCode, bound.body).toBe(200);

    const parentSlug = unique('bundle-new-parent');
    createdAgents.push(parentSlug, `${oldChildSlug}-2`);
    const res = await importPackage({
      agent: agent(parentSlug),
      subAgents: [child(oldChildSlug, { systemPrompt: 'imported copy' })],
    });
    expect(res.statusCode, res.body).toBe(201);
    const body = res.json<ImportResult>();
    expect(body.createdSubAgents).toEqual([`${oldChildSlug}-2`]);
    expect(body.warnings.some((warning) => warning.includes(`${oldChildSlug}-2`))).toBe(true);

    const newParent = await agentRow(parentSlug);
    const newChild = await agentRow(`${oldChildSlug}-2`);
    expect(newChild?.parent_id).toBe(newParent?.id);
    expect(newChild?.id).not.toBe(oldChild.id);
    const untouched = await agentRow(oldChildSlug);
    expect(untouched?.id).toBe(oldChild.id);
    expect(untouched?.parent_id).toBe(oldParent.id);
    expect(await versionsOf(oldChild.id)).toHaveLength(1);
  });

  it('rejects unresolvable references, forbidden tools and unknown fields', async () => {
    const cases: Array<{ label: string; spec: PackageSpec }> = [
      {
        label: 'unknown server reference',
        spec: {
          agent: agent(unique('bundle-bad-srv'), { serverNames: [unique('missing-srv')] }),
        },
      },
      {
        label: 'unknown skill reference',
        spec: {
          agent: agent(unique('bundle-bad-skill'), { skillSlugs: [unique('missing-skill')] }),
        },
      },
      {
        label: 'blocked allowed tool',
        spec: { agent: agent(unique('bundle-bad-tool'), { allowedTools: ['Monitor'] }) },
      },
      {
        label: 'unsupported permission mode',
        spec: {
          agent: {
            ...agent(unique('bundle-bad-mode')),
            permissionMode: 'auto' as 'dontAsk',
          },
        },
      },
      {
        label: 'child referencing a missing server',
        spec: (() => {
          const rootSlug = unique('bundle-bad-child-srv');
          const childSlug = unique('bundle-bad-child');
          const files = packageFiles({
            agent: agent(rootSlug),
            subAgents: [child(childSlug)],
          });
          const path = `.claude/agents/${childSlug}.md`;
          const md = (files[path] ?? '').replace(
            /^---\n/,
            `---\nmcpServers: ["${unique('nope')}"]\n`,
          );
          return {
            agent: agent(rootSlug),
            subAgents: [child(childSlug)],
            extraFiles: { [path]: md },
          } satisfies PackageSpec;
        })(),
      },
    ];
    for (const { label, spec } of cases) {
      const res = await importPackage(spec);
      expect(res.statusCode, `${label}: ${res.body}`).toBe(400);
      expectProblem(res, 'INVALID_INPUT');
      expect((await agentRow(spec.agent.slug))?.id, label).toBeUndefined();
    }

    const slug = unique('bundle-unknown');
    const files = packageFiles({ agent: agent(slug) });
    const sidecar = sidecarOf(new Map(Object.entries(files)));
    const tampered = rawZip(
      Object.entries({
        ...files,
        [AGENT_PACKAGE_SIDECAR]: `${JSON.stringify({ ...sidecar, format: 'agentport/agent@2' })}\n`,
      }).map(([name, content]) => ({ name, content })),
    );
    expectProblem(
      await requestZip(app, 'POST', '/api/import/agents', cookie, tampered),
      'INVALID_INPUT',
    );
    expect(await agentRow(slug)).toBeUndefined();
  });

  it('rejects duplicate names, duplicate refs and duplicate child files', async () => {
    const parentSlug = unique('bundle-dup-parent');
    const skillSlug = unique('bundle-dup-skill');
    const serverName = unique('bundle-dup-srv');
    createdAgents.push(parentSlug);
    createdServers.push(serverName);
    createdSkills.push(skillSlug);

    const duplicateServer = await importPackage({
      agent: agent(parentSlug, { serverNames: [serverName] }),
      servers: [
        {
          name: serverName,
          description: '',
          kind: 'stdio',
          command: 'node',
          args: [],
          secretKeys: [],
        },
        {
          name: serverName,
          description: '',
          kind: 'stdio',
          command: 'deno',
          args: [],
          secretKeys: [],
        },
      ],
    });
    expectProblem(duplicateServer, 'INVALID_INPUT');

    const duplicateRef = await importPackage({
      agent: agent(parentSlug, { serverNames: [serverName, serverName] }),
      servers: [
        {
          name: serverName,
          description: '',
          kind: 'stdio',
          command: 'node',
          args: [],
          secretKeys: [],
        },
      ],
      skills: [{ ...skill(skillSlug), body: 'kept' }],
    });
    expectProblem(duplicateRef, 'INVALID_INPUT');

    const childSlug = unique('bundle-dup-child');
    const files = packageFiles({ agent: agent(parentSlug), subAgents: [child(childSlug)] });
    const raw = rawZip([
      ...Object.entries(files).map(([name, content]) => ({ name, content })),
      { name: `.claude/agents/${childSlug}.md`, content: 'duplicate' },
    ]);
    expectProblem(
      await requestZip(app, 'POST', '/api/import/agents', cookie, raw),
      'INVALID_INPUT',
    );

    expect(await agentRow(parentSlug)).toBeUndefined();
    const createdSkill = await app.client.unsafe('select body from skills where slug = $1', [
      skillSlug,
    ]);
    expect(createdSkill).toHaveLength(0);
    expect(await agentRow(childSlug)).toBeUndefined();
  });

  it('rolls back every row when a reused server has a conflicting kind', async () => {
    const existingName = unique('bundle-conflict-existing');
    const freshName = unique('bundle-conflict-fresh');
    const parentSlug = unique('bundle-conflict-parent');
    const childSlug = unique('bundle-conflict-child');
    createdServers.push(existingName);
    createdAgents.push(parentSlug);
    const existing = await request(app, {
      method: 'POST',
      url: '/api/servers',
      headers: auth(),
      payload: { name: existingName, kind: 'stdio', command: 'node', args: [] },
    });
    expect(existing.statusCode, existing.body).toBe(201);

    const res = await importPackage({
      agent: agent(parentSlug),
      servers: [
        {
          name: freshName,
          description: '',
          kind: 'generated',
          baseUrl: 'https://jsonplaceholder.typicode.com',
          secretKeys: [],
        },
        {
          name: existingName,
          description: '',
          kind: 'http',
          url: 'https://example.com/mcp',
          secretKeys: [],
        },
      ],
      subAgents: [child(childSlug)],
    });
    expect(res.statusCode, res.body).toBe(400);
    expect(res.body).toContain(existingName);

    expect(await agentRow(parentSlug)).toBeUndefined();
    const fresh = await app.client.unsafe('select id from servers where name = $1', [freshName]);
    expect(fresh).toHaveLength(0);
    expect(await agentRow(childSlug)).toBeUndefined();
  });

  it('re-imports an exported package as a new parent with fresh child ids', async () => {
    const rootSlug = unique('bundle-export-root');
    const childSlug = unique('bundle-export-child');
    const serverName = unique('bundle-export-srv');
    const skillSlug = unique('bundle-export-skill');
    createdAgents.push(rootSlug, childSlug);
    createdServers.push(serverName);
    createdSkills.push(skillSlug);

    const source = await importPackage({
      agent: agent(rootSlug, { serverNames: [serverName], skillSlugs: [skillSlug] }),
      servers: [
        {
          name: serverName,
          description: '',
          kind: 'generated',
          baseUrl: 'https://jsonplaceholder.typicode.com',
          secretKeys: [],
          tools: [
            {
              name: 'root-tool',
              description: '',
              method: 'GET',
              pathTemplate: '/root-tool',
              inputSchema: { type: 'object', properties: {} },
              paramsIn: 'query',
              approvalMode: 'ask',
              enabled: false,
            },
          ],
        },
      ],
      skills: [skill(skillSlug)],
      subAgents: [child(childSlug, { skills: [skillSlug], enabled: false })],
    });
    expect(source.statusCode, source.body).toBe(201);
    const seeded = source.json<ImportResult>();
    const sourceRoot = await agentRow(rootSlug);
    const sourceChild = await agentRow(childSlug);

    const files = await exportFiles(seeded.agent.id);
    expect(files.get(`.claude/agents/${childSlug}.md`)).toContain(`prompt for ${childSlug}`);
    const sidecar = sidecarOf(files);
    expect(sidecar.subAgents[0]).toMatchObject({ slug: childSlug, enabled: false });
    expect(sidecar.servers[0]).toMatchObject({
      name: serverName,
      kind: 'generated',
      tools: [
        {
          name: 'root-tool',
          description: '',
          method: 'GET',
          pathTemplate: '/root-tool',
          inputSchema: { type: 'object', properties: {} },
          paramsIn: 'query',
          approvalMode: 'ask',
          enabled: false,
        },
      ],
    });
    expect(sidecar.agent).toMatchObject({
      slug: rootSlug,
      serverNames: [serverName],
      skillSlugs: [skillSlug],
    });

    const copy = await requestZip(
      app,
      'POST',
      '/api/import/agents',
      cookie,
      rawZip([...files].map(([name, content]) => ({ name, content }))),
    );
    expect(copy.statusCode, copy.body).toBe(201);
    const imported = copy.json<ImportResult>();
    createdAgents.push(imported.agent.slug, ...imported.createdSubAgents);
    createdServers.push(...imported.createdServers);
    createdSkills.push(...imported.createdSkills);
    expect(imported.agent.slug).toBe(`${rootSlug}-2`);
    expect(imported.createdSubAgents).toEqual([`${childSlug}-2`]);
    expect(imported.createdServers).toEqual([]);
    expect(imported.createdSkills).toEqual([]);

    const newRoot = await agentRow(`${rootSlug}-2`);
    const newChild = await agentRow(`${childSlug}-2`);
    expect(newRoot?.id).toBe(imported.agent.id);
    expect(newRoot?.id).not.toBe(sourceRoot?.id);
    expect(newRoot?.parent_id).toBeNull();
    expect(newChild?.parent_id).toBe(newRoot?.id);
    expect(newChild?.id).not.toBe(sourceChild?.id);

    const disabled = await app.client.unsafe<{ enabled: boolean }[]>(
      'select enabled from agents where id = $1',
      [newChild?.id],
    );
    expect(disabled[0]?.enabled).toBe(false);

    expect(sorted(await boundServerNames(newRoot?.id ?? ''))).toEqual([serverName]);
    expect(sorted(await boundSkillSlugs(newRoot?.id ?? ''))).toEqual([skillSlug]);
    expect(sorted(await boundSkillSlugs(newChild?.id ?? ''))).toEqual([skillSlug]);

    expect((await agentRow(rootSlug))?.id).toBe(sourceRoot?.id);
    expect((await agentRow(childSlug))?.parent_id).toBe(sourceRoot?.id);
    expect(await versionsOf(sourceChild?.id ?? '')).toHaveLength(1);
    if (!newChild) throw new Error('expected re-imported child');
    expect((await versionsOf(newRoot?.id ?? ''))[0]?.snapshot.subAgentIds).toEqual([newChild.id]);
  });

  it('records the import in the audit log without raw prompts', async () => {
    const parentSlug = unique('bundle-audit');
    const prompt = `secret-prompt-${parentSlug}`;
    createdAgents.push(parentSlug);

    const res = await importPackage({
      agent: agent(parentSlug, { systemPrompt: prompt }),
      subAgents: [child(`${parentSlug}-kid`, { systemPrompt: `${prompt}-kid` })],
    });
    expect(res.statusCode, res.body).toBe(201);
    const body = res.json<ImportResult>();
    createdAgents.push(`${parentSlug}-kid`);

    const audit = await app.client.unsafe<{ input_digest: string | null }[]>(
      "select input_digest from audit_log where action = 'agent.imported' and target = $1",
      [body.agent.id],
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]?.input_digest).not.toContain(prompt);
    expect(audit[0]?.input_digest).toMatch(/^[0-9a-f]{32}$/);
  });

  it('rejects more than 20 sub-agents per package', async () => {
    const parentSlug = unique('bundle-many');
    createdAgents.push(parentSlug);
    const res = await importPackage({
      agent: agent(parentSlug),
      subAgents: Array.from({ length: 21 }, (_, index) =>
        child(`${parentSlug}-${index.toString(36)}`),
      ),
    });
    expectProblem(res, 'INVALID_INPUT');
    expect(await agentRow(parentSlug)).toBeUndefined();
    for (let index = 0; index < 21; index += 1) {
      expect(await agentRow(`${parentSlug}-${index.toString(36)}`)).toBeUndefined();
    }
  });

  it('preserves child-only generated tools and bindings in the exported tree', async () => {
    const rootSlug = unique('bundle-tree-root');
    const childSlug = unique('bundle-tree-child');
    const childServer = unique('bundle-tree-srv-child');
    const sharedServer = unique('bundle-tree-srv-shared');
    createdAgents.push(rootSlug, childSlug);
    createdServers.push(childServer, sharedServer);

    const imported = await importPackage({
      agent: agent(rootSlug, { serverNames: [sharedServer] }),
      servers: [
        {
          name: sharedServer,
          description: '',
          kind: 'generated',
          baseUrl: 'https://jsonplaceholder.typicode.com',
          secretKeys: [],
        },
        {
          name: childServer,
          description: '',
          kind: 'generated',
          baseUrl: 'https://jsonplaceholder.typicode.com',
          secretKeys: [],
          tools: [
            {
              name: 'child-tool',
              description: '',
              method: 'POST',
              pathTemplate: '/child-tool',
              inputSchema: { type: 'object', properties: {} },
              paramsIn: 'body',
              approvalMode: 'ask',
              enabled: true,
            },
          ],
        },
      ],
      subAgents: [child(childSlug, { serverNames: [childServer, sharedServer] })],
    });
    expect(imported.statusCode, imported.body).toBe(201);

    const files = await exportFiles(imported.json<ImportResult>().agent.id);
    const sidecar = sidecarOf(files);
    expect(sorted(sidecar.agent.serverNames)).toEqual([sharedServer]);
    const childMd = files.get(`.claude/agents/${childSlug}.md`) ?? '';
    const mcpList = /mcpServers:\n((?: {2}- .*\n)*)/.exec(childMd)?.[1] ?? '';
    expect(
      sorted(
        mcpList
          .split('\n')
          .filter(Boolean)
          .map((line) => line.replace(/^ {2}- "?|"$/g, '')),
      ),
    ).toEqual(sorted([childServer, sharedServer]));
    const exportedChildTools = sidecar.servers.find((entry) => entry.name === childServer);
    expect(exportedChildTools?.kind === 'generated' ? exportedChildTools.tools : undefined).toEqual(
      [
        {
          name: 'child-tool',
          description: '',
          method: 'POST',
          pathTemplate: '/child-tool',
          inputSchema: { type: 'object', properties: {} },
          paramsIn: 'body',
          approvalMode: 'ask',
          enabled: true,
        },
      ] satisfies PortableTool[],
    );
    const mcp = JSON.parse(files.get('.mcp.json') ?? '{}') as {
      mcpServers: Record<string, unknown>;
    };
    expect(Object.keys(mcp.mcpServers).sort()).toEqual([childServer, sharedServer].sort());
  });
});
