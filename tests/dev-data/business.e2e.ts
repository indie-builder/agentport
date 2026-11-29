import { test } from '@e2e-dev/web';
import { runEvalSchedulesAndMemory } from './business-lifecycle.js';
import { runBusinessScenarios } from './business-scenarios.js';
import { ensureBusinessExperts } from './business-setup.js';
import * as bs from './business-specs.js';
import { verifyBusinessDataset } from './business-verify.js';
import {
  apiClient,
  type Ctx,
  DATASET_ID,
  datasetPath,
  must,
  originOf,
  readJsonSync,
  requireAdminSession,
  type ScheduleItem,
} from './lib.js';

test('business dataset build: five experts, chat/approval/stop/share, eval, schedules, memory review', {
  session: 'admin',
  timeout: 40 * 60_000,
}, async ({ app, screen, browser }) => {
  test.skip(process.env.E2E_DEV_DATA !== '1', '专用数据构建：设置 E2E_DEV_DATA=1 才运行');
  test.skip(process.env.E2E_DEV_DATA_VERIFY === '1', 'E2E_DEV_DATA_VERIFY=1 只做只读验收');

  const origin = originOf(app.baseUrl);
  const m = bs.readBusinessManifest() ?? bs.emptyBusinessManifest(origin);
  if (m.datasetId !== DATASET_ID || m.origin !== origin)
    throw new Error('business manifest 身份或 origin 不一致');
  const gaps = new Set<string>();
  const save = () => bs.saveBusinessManifest(m);

  await app.open('/agents');
  const client = apiClient(browser);
  const ctx: Ctx = { app, screen, browser, client };
  const me = await requireAdminSession(client);
  if (m.actor.businessId && m.actor.businessId !== me.businessId)
    throw new Error('business manifest 主体与当前账户不一致');
  m.actor = { businessId: me.businessId, username: me.username };

  for (const record of m.schedules) {
    const item = (await client.pages<ScheduleItem>('/api/schedules')).find(
      (s) => s.id === record.id,
    );
    if (!item?.enabled) continue;
    if (!item.prompt.includes(record.marker) || item.agentId !== m.entities.agents.main?.id)
      throw new Error('中断调度身份冲突，未修改');
    await client.patch(`/api/schedules/${item.id}`, { enabled: false });
    if (
      (await client.pages<ScheduleItem>('/api/schedules')).find((s) => s.id === item.id)
        ?.enabled !== false
    )
      throw new Error('中断调度暂停未确认');
  }

  const restoreTimeout = async () => {
    const ov = m.timeoutOverride;
    if (!ov?.dirty) return;
    const cur = await client.get<{ timeoutMs: number }>(`/api/agents/${ov.agentId}`);
    if (cur.timeoutMs === 1)
      await client.patch(`/api/agents/${ov.agentId}`, { timeoutMs: ov.original });
    else if (cur.timeoutMs !== ov.original)
      throw new Error('timeout 临时修改恢复冲突：开发者已修改原值');
    ov.dirty = false;
    save();
  };
  await restoreTimeout();

  const gw = await bs.fetchModels();
  const defs = bs.AGENT_DEFS;
  m.models.gatewayVerified =
    gw.ok &&
    [defs.main.model, defs.sub.model, defs.openui.model].every((x) => gw.ids.includes(x)) &&
    !gw.ids.includes(defs.fault.model);
  if (!m.models.gatewayVerified) {
    gaps.add(`模型网关核对失败：${gw.ok ? gw.ids.join(',') : '无法读取 /v1/models'}`);
    m.status = 'partial';
    m.gaps = [...gaps];
    save();
    throw new Error(`模型网关核对失败，未发起任何有成本运行：${[...gaps].join('；')}`);
  }
  save();

  const [allSkills, allPlugins, allServers, allBases, profiles, allEnvs] = await Promise.all([
    client.pages<{ id: string; slug: string; name: string }>('/api/skills'),
    client.pages<{ id: string; slug: string; name: string }>('/api/plugins'),
    client.pages<{ id: string; name: string; kind: string }>('/api/servers'),
    client.pages<{ id: string; slug: string; name: string; serverId: string }>(
      '/api/knowledge/bases',
    ),
    client.get<Array<{ id: string; kind: string; enabled: boolean }>>(
      '/api/knowledge/model-profiles',
    ),
    client.pages<{ id: string; name: string; onlineVersionId: string | null }>(
      '/api/runtime-environments',
    ),
  ]);
  const skills = allSkills.filter((i) => i.slug.startsWith(DATASET_ID)).slice(0, 2);
  const plugins = allPlugins.filter((i) => i.slug.startsWith(DATASET_ID));
  const generatedServers = allServers.filter(
    (i) => i.kind === 'generated' && i.name.includes(DATASET_ID),
  );
  const knowledgeBase = allBases.find((i) => i.slug.startsWith(DATASET_ID)) ?? null;
  const runtimeEnvs = allEnvs.filter(
    (i) => i.name.includes(DATASET_ID) || i.name.includes('【青禾演示】'),
  );

  if (skills.length < 2) gaps.add(`缺少 2 个 ${DATASET_ID} 技能，实际 ${skills.length}`);
  if (plugins.length < 1) gaps.add(`缺少 ${DATASET_ID} 插件`);
  if (generatedServers.length < 1) gaps.add(`缺少 ${DATASET_ID} 生成连接器`);
  if (!knowledgeBase) gaps.add(`缺少 ${DATASET_ID} 知识库`);
  if (!profiles.some((i) => i.kind === 'embedding' && i.enabled))
    gaps.add('知识链路缺口：没有启用的 embedding profile');
  if (runtimeEnvs.length < 1) gaps.add(`缺少 ${DATASET_ID} 专用运行环境`);

  const rtM = must(
    readJsonSync<{
      dataset: string;
      runtimeEnvironmentId: string;
      publishedVersionId: string | null;
    }>(datasetPath('runtime')),
    '缺少 runtime manifest',
  );
  const onlineEnv = must(
    runtimeEnvs.find((i) => i.id === rtM.runtimeEnvironmentId),
    'runtime manifest 的专用环境不存在',
  );
  if (
    rtM.dataset !== DATASET_ID ||
    !rtM.publishedVersionId ||
    onlineEnv.onlineVersionId !== rtM.publishedVersionId
  )
    throw new Error('runtime manifest 与专用环境线上版本不一致');
  if (
    (
      await client.get<{ status: string }>(
        `/api/runtime-environments/${onlineEnv.id}/versions/${rtM.publishedVersionId}`,
      )
    ).status !== 'ready'
  )
    throw new Error('专用环境线上版本不是 ready');

  let readOnlyConnector: bs.ConnectorRef | null = null;
  let approvalConnector: bs.ConnectorRef | null = null;
  for (const server of generatedServers) {
    const tools = await client.get<bs.ConnectorRef['tools']>(`/api/servers/${server.id}/tools`);
    const ref: bs.ConnectorRef = { id: server.id, name: server.name, tools };
    if (tools.some((t) => t.enabled && t.approvalMode === 'ask' && t.method === 'GET'))
      approvalConnector ??= ref;
    if (tools.some((t) => t.enabled && t.approvalMode === 'allow' && t.method === 'GET'))
      readOnlyConnector ??= ref;
  }
  if (!readOnlyConnector) gaps.add('没有可用的只读生成连接器工具（GET 且无需审批）');
  if (!approvalConnector) gaps.add('没有需要审批的工具，无法产生真实审批场景');

  Object.assign(m.entities, {
    skills,
    plugin: plugins[0] ?? null,
    readOnlyConnector,
    approvalConnector,
    knowledge: knowledgeBase
      ? { baseId: knowledgeBase.id, slug: knowledgeBase.slug, serverId: knowledgeBase.serverId }
      : null,
    runtimeEnvironment: {
      id: onlineEnv.id,
      name: onlineEnv.name,
      onlineVersionId: onlineEnv.onlineVersionId,
    },
  });
  m.gaps = [...gaps];
  save();
  const missingAssets = [...gaps].filter((g) => !g.includes('知识'));
  if (missingAssets.length)
    throw new Error(`业务前置资产缺失，未初始化专家：${missingAssets.join('；')}`);

  const { main, sub, openui, fault } = await ensureBusinessExperts(ctx, m, {
    actorBusinessId: me.businessId,
    onlineEnv,
    skills,
    plugin: plugins[0],
    readOnlyConnectorId: readOnlyConnector?.id,
    approvalConnectorId: approvalConnector?.id,
    knowledgeBase,
    gaps,
  });
  const blockingGaps = [...gaps].filter((g) => !g.includes('知识'));
  if (blockingGaps.length > 0) {
    m.status = 'partial';
    m.gaps = [...gaps];
    save();
    throw new Error(`业务数据集前置资产不完整：\n- ${blockingGaps.join('\n- ')}`);
  }

  const { purchaseConversationId } = await runBusinessScenarios(
    ctx,
    m,
    { main, sub, openui, fault },
    gaps,
    restoreTimeout,
  );
  await runEvalSchedulesAndMemory(ctx, m, origin, main, sub, purchaseConversationId, gaps);
  m.gaps = [...gaps];
  m.status = gaps.size === 0 ? 'complete' : 'partial';
  save();
  if (gaps.size > 0) throw new Error(`业务数据集存在缺口：\n- ${[...gaps].join('\n- ')}`);
  await verifyBusinessDataset(app, client, browser);
});

test('business dataset verify: read-only checks for experts, scenarios, eval, schedules, shares, memory', {
  session: 'admin',
  timeout: 10 * 60_000,
}, async ({ app, browser }) => {
  test.skip(process.env.E2E_DEV_DATA !== '1', '专用数据验收：设置 E2E_DEV_DATA=1 才运行');
  await verifyBusinessDataset(app, apiClient(browser), browser);
});
