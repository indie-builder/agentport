import { isDeepStrictEqual } from 'node:util';
import { expect } from 'e2e';
import * as bs from './business-specs.js';
import {
  type AgentDetail,
  type AgentRef,
  type Ctx,
  enc,
  type FilesInfo,
  fillForm,
  must,
  pickOption,
  pickSel,
  pollUntil,
  sameIds,
  tapBtn,
  vis,
} from './lib.js';

export async function ensureBusinessExperts(
  ctx: Ctx,
  m: bs.BusinessManifest,
  deps: {
    actorBusinessId: string;
    onlineEnv: { id: string; name: string };
    skills: Array<{ id: string; slug: string; name: string }>;
    plugin: { id: string; slug: string; name: string } | undefined;
    readOnlyConnectorId: string | undefined;
    approvalConnectorId: string | undefined;
    knowledgeBase: { id: string; name: string; serverId: string } | null;
    gaps: Set<string>;
  },
) {
  const { app, screen, browser, client } = ctx;
  const {
    actorBusinessId,
    onlineEnv,
    skills,
    plugin,
    readOnlyConnectorId,
    approvalConnectorId,
    knowledgeBase,
    gaps,
  } = deps;
  const save = () => bs.saveBusinessManifest(m);

  const findByDef = async (key: bs.AgentKey): Promise<AgentDetail | null> => {
    const d = bs.AGENT_DEFS[key];
    const recId = m.entities.agents[key]?.id;
    if (recId) return bs.agentDetail(client, recId);
    const matched = (await bs.agentCandidates(client, d.name)).filter((x) => x.slug === d.slug);
    if (matched.length > 1) bs.conflict(`专家 ${d.slug} 存在多个同名候选`);
    return matched[0] ?? null;
  };

  let mainFound = await findByDef('main');
  const mainDef = bs.AGENT_DEFS.main;
  const mainCreatedNow = !mainFound;
  if (!mainFound) {
    await app.open('/agents');
    await tapBtn(screen, '新建专家', false);
    await fillForm(browser, {
      '#new-agent-name': mainDef.name,
      '#new-agent-prompt': mainDef.prompt,
    });
    await pickSel(browser, '#new-agent-role', mainDef.role);
    await tapBtn(screen, '高级设置');
    await fillForm(browser, { '#new-agent-model': mainDef.model, '#new-agent-slug': mainDef.slug });
    await tapBtn(screen, '创建');
    const path = await pollUntil(
      '主专家创建跳转',
      () => browser.evaluate<string>('new URL(location.href).pathname'),
      (v) => /^\/agents\/[^/]+$/.test(v),
      { intervalMs: 500 },
    );
    mainFound = await bs.agentDetail(
      client,
      decodeURIComponent(must(path.split('/').pop(), 'URL 缺少 ID')),
    );
  }
  const mainOk =
    mainFound.slug === mainDef.slug &&
    mainFound.name === mainDef.name &&
    mainFound.model === mainDef.model &&
    mainFound.systemPrompt === mainDef.prompt &&
    mainFound.enabled;
  if (!mainOk) bs.conflict('主专家身份或内容不符');
  const main: AgentRef = { id: mainFound.id, slug: mainFound.slug, name: mainFound.name };
  m.entities.agents.main = main;
  save();

  const ensureApiAgent = async (key: bs.AgentKey): Promise<AgentRef> => {
    const d = bs.AGENT_DEFS[key];
    const found = await findByDef(key);
    const serverIds = key === 'sub' && approvalConnectorId ? [approvalConnectorId] : [];
    const uiFormat = key === 'openui' ? 'openui' : 'markdown';
    if (found) {
      const ok =
        found.slug === d.slug &&
        found.name === d.name &&
        found.enabled === d.enabled &&
        found.model === d.model &&
        found.systemPrompt === d.prompt &&
        found.runtimeEnvironmentId === onlineEnv.id &&
        sameIds(found.serverIds, serverIds) &&
        found.uiFormat === uiFormat;
      if (!ok) bs.conflict(`专家 ${d.slug} 身份、内容或绑定已变化`);
      return { id: found.id, slug: found.slug, name: found.name };
    }
    const created = await client.post<AgentRef>('/api/agents', {
      slug: d.slug,
      name: d.name,
      role: d.role,
      description: '青禾演示数据集固定 fixture',
      runtimeEnvironmentId: onlineEnv.id,
      serverIds,
      uiFormat,
      model: d.model,
      systemPrompt: d.prompt,
      enabled: d.enabled,
      maxTurns: 8,
      maxBudgetUsd: 0.5,
      timeoutMs: 120_000,
    });
    m.entities.agents[key] = created;
    save();
    return created;
  };

  const [sub, openui, disabled, fault] = [
    await ensureApiAgent('sub'),
    await ensureApiAgent('openui'),
    await ensureApiAgent('disabled'),
    await ensureApiAgent('fault'),
  ];
  m.entities.agents = { main, sub, openui, disabled, fault };
  save();

  const pre = await bs.agentDetail(client, main.id);
  const exp = {
    serverIds: [
      ...new Set([
        ...(readOnlyConnectorId ? [readOnlyConnectorId] : []),
        ...(knowledgeBase ? [knowledgeBase.serverId] : []),
      ]),
    ],
    skillIds: skills.map((i) => i.id),
    subAgentIds: [sub.id],
    pluginIds: plugin ? [plugin.id] : [],
  };
  const needsBindings =
    !sameIds(pre.serverIds, exp.serverIds) ||
    !sameIds(pre.skillIds, exp.skillIds) ||
    !sameIds(pre.subAgentIds, exp.subAgentIds) ||
    !sameIds(
      pre.pluginBindings.map((i) => i.pluginId),
      exp.pluginIds,
    ) ||
    pre.runtimeEnvironmentId !== onlineEnv.id;

  if (needsBindings) {
    if (!mainCreatedNow && pre.serverIds.some((id) => !exp.serverIds.includes(id)))
      bs.conflict('主专家已有额外连接器绑定');
    await app.open(`/agents/${main.id}`);
    await screen.getByRole('heading', { level: 1, name: main.name }).waitFor();
    await tapBtn(screen, '能力', false);
    await screen.getByRole('combobox', '子智能体').waitFor();
    const picks: Array<[string, string]> = [
      ...skills
        .filter((s) => !pre.skillIds.includes(s.id))
        .map((s): [string, string] => ['技能', s.name]),
      ...(plugin && !pre.pluginBindings.some((i) => i.pluginId === plugin.id)
        ? [['插件', plugin.name] as [string, string]]
        : []),
      ...(!pre.subAgentIds.includes(sub.id) ? [['子智能体', sub.name] as [string, string]] : []),
      ...(readOnlyConnectorId &&
      !pre.serverIds.includes(readOnlyConnectorId) &&
      m.entities.readOnlyConnector?.name
        ? [['MCP Server', m.entities.readOnlyConnector.name] as [string, string]]
        : []),
      ...(knowledgeBase && !pre.serverIds.includes(knowledgeBase.serverId)
        ? [['知识库', knowledgeBase.name] as [string, string]]
        : []),
    ];
    for (const [label, opt] of picks) await pickOption(screen, browser, label, opt);
    if (pre.runtimeEnvironmentId !== onlineEnv.id) {
      await tapBtn(screen, '运行限制');
      await pickSel(browser, '#agent-runtime-environment', onlineEnv.name);
    }
    const saveBtn = screen.getByRole('button', { name: '保存更改', exact: true }).first();
    if (await saveBtn.isEnabled()) {
      await saveBtn.tap();
      await vis(screen.getByText('智能体已保存'));
    }
  }

  const baseUrl = `/api/agents/${main.id}`;
  const [rules, styles, memRes, wfs, hooks, members, accItems] = await Promise.all([
    client.get<Array<{ slug: string; content: string }>>(`${baseUrl}/rules`),
    client.get<Array<{ slug: string; body: string; isSelected: boolean }>>(
      `${baseUrl}/output-styles`,
    ),
    client.get<{ files: Array<{ name: string }> }>(`${baseUrl}/memory`),
    client.get<Array<{ id: string; agentId: string; slug: string; content: string }>>(
      `${baseUrl}/workflows`,
    ),
    client.get<bs.HooksInfo>(`${baseUrl}/hooks`),
    client.get<bs.MembersInfo>(`${baseUrl}/members`),
    client.items<{ businessId: string }>(
      `/api/accounts?q=${enc(bs.MEMBER_BUSINESS_ID)}&limit=100&offset=0`,
    ),
  ]);

  const rule = rules.find((i) => i.slug === 'procurement-guard');
  if (!rule)
    await client.put(`${baseUrl}/rules/procurement-guard`, {
      content: bs.RULE_CONTENT,
      globs: '**/*.md',
    });
  else if (rule.content !== bs.RULE_CONTENT) gaps.add('规则 procurement-guard 已被修改，未覆盖');

  const style = styles.find((i) => i.slug === 'procurement-brief');
  if (!style) {
    if (styles.some((i) => i.isSelected)) bs.conflict('已选择其他输出风格');
    await client.put(`${baseUrl}/output-styles/procurement-brief`, {
      description: '青禾采购简报',
      keepCodingInstructions: false,
      body: bs.STYLE_BODY,
    });
  } else if (style.body !== bs.STYLE_BODY) gaps.add('输出风格「采购简报」已被修改，未覆盖');
  else if (!style.isSelected) bs.conflict('采购简报风格不再选中');

  const memNames = new Set(memRes.files.map((i) => i.name));
  for (const [name, content] of [
    ['procurement-strategy.md', bs.MEMORY_THEME],
    ['MEMORY.md', bs.MEMORY_INDEX],
  ] as const) {
    if (!memNames.has(name)) await client.put(`${baseUrl}/memory/${enc(name)}`, { content });
    else {
      const cur = await client.get<{ content: string }>(`${baseUrl}/memory/${enc(name)}`);
      const expMem =
        name === 'procurement-strategy.md' ? (m.memoryReview?.appliedContent ?? content) : content;
      if (cur.content !== expMem) gaps.add(`专家记忆 ${name} 已被修改，未覆盖`);
    }
  }

  const exWf = wfs.find((i) => i.slug === bs.WORKFLOW_SLUG);
  if (exWf && exWf.content !== bs.WORKFLOW_CONTENT)
    gaps.add(`工作流 ${bs.WORKFLOW_SLUG} 已被修改，未覆盖`);
  const wf =
    exWf ??
    (await client.post<{ id: string; agentId: string; slug: string }>(`${baseUrl}/workflows`, {
      slug: bs.WORKFLOW_SLUG,
      content: bs.WORKFLOW_CONTENT,
    }));
  m.entities.workflow = { id: wf.id, slug: wf.slug, agentId: wf.agentId };

  if (!(hooks.enabled && isDeepStrictEqual(hooks.config, bs.HOOKS_CONFIG))) {
    if (hooks.enabled || hooks.config !== null || hooks.files.length > 0)
      bs.conflict('主专家 hooks 设置已被修改');
    await client.put(`${baseUrl}/hooks/settings`, { enabled: true, config: bs.HOOKS_CONFIG });
  }
  const exHf = hooks.files.find((i) => i.path === bs.HOOK_FILE_PATH);
  if (exHf && (exHf.content !== bs.HOOK_FILE_CONTENT || !exHf.executable))
    bs.conflict('主专家 hooks 脚本已被修改');
  const hf =
    exHf ??
    (await client.put<{ id: string; agentId: string; path: string }>(`${baseUrl}/hooks/files`, {
      path: bs.HOOK_FILE_PATH,
      content: bs.HOOK_FILE_CONTENT,
      executable: true,
    }));
  m.entities.hookFile = { id: hf.id, path: hf.path, agentId: hf.agentId };

  if (!accItems.some((i) => i.businessId === bs.MEMBER_BUSINESS_ID))
    bs.conflict(`缺少数据集账户 ${bs.MEMBER_BUSINESS_ID}`);
  if (members.ownerBusinessId !== actorBusinessId) bs.conflict('主专家负责人已变化');
  const exMem = members.members.find((i) => i.businessId === bs.MEMBER_BUSINESS_ID);
  if (!exMem)
    await client.put(`${baseUrl}/members/${enc(bs.MEMBER_BUSINESS_ID)}`, {
      canUse: true,
      canMaintain: false,
    });
  else if (!exMem.canUse || exMem.canMaintain) bs.conflict('主专家成员权限已被修改');
  m.entities.member = {
    businessId: bs.MEMBER_BUSINESS_ID,
    agentId: main.id,
    canUse: true,
    canMaintain: false,
  };
  save();

  await app.open(`/agents/${main.id}`);
  await screen.getByRole('tab', '文件与版本', { exact: true }).tap();
  const wsFiles = await client.get<FilesInfo>(`${baseUrl}/files`);
  await expect(screen.getByRole('navigation', { name: '工作区文件' })).toBeVisible();
  for (const name of [
    '.mcp.json',
    'agent md',
    ...(wsFiles.subAgents[0] ? [`agents/${wsFiles.subAgents[0].slug}.md`] : []),
    ...(wsFiles.skills[0] ? [`skills/${wsFiles.skills[0].slug}/SKILL.md`] : []),
  ])
    await expect(screen.getByRole('button', { name, exact: true })).toBeVisible();
  if (wsFiles.selectedOutputStyle)
    await expect(
      screen.getByRole('button', {
        name: `output-styles/${wsFiles.selectedOutputStyle}.md`,
        exact: false,
      }),
    ).toBeVisible();

  return { main, sub, openui, fault };
}
