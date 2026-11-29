import { agents, repo, servers } from '@agentport/db';
import { eq } from 'drizzle-orm';
import { type DemoAgent, type DemoCatalog, randomToken, type SeedContext } from './shared.js';

const CONNECTOR = { name: 'demo-order-api', baseUrl: 'https://jsonplaceholder.typicode.com' };
const TOOLS = [
  ['get-user', '按用户 ID 查询用户资料', '/users/{id}', 'id', '用户 ID', true],
  ['list-posts', '列出帖子，可按用户过滤', '/posts', 'userId', '按用户过滤帖子（可选）', false],
] as const;

const SPECS = [
  [
    'analyst',
    'demo-product-analyst',
    '演示·产品分析师',
    '产品分析师',
    '梳理产品指标、定位异常并输出可执行的改进建议',
    '你是产品分析师，负责整理产品指标、识别异常并给出可执行的改进建议。回答使用中文，先给结论，再列依据与下一步动作。',
    ['演示', '产品'],
    true,
  ],
  [
    'support',
    'demo-support-lead',
    '演示·客服主管',
    '客服主管',
    '汇总客户问题、升级工单与值班交接记录',
    '你是客服主管，负责整理客户问题、升级工单与交接记录。回答使用中文，语气克制，明确当前状态、责任人和下一步。',
    ['演示', '客服'],
    false,
  ],
  [
    'compliance',
    'demo-compliance-reviewer',
    '演示·合规审查员',
    '合规审查员',
    '检查退款、隐私与数据使用是否符合内部政策',
    '你是合规审查员，负责检查退款、隐私与数据使用是否符合内部政策。回答使用中文，指出风险条款并给出处理建议。',
    ['演示', '合规'],
    false,
  ],
  [
    'engineer',
    'demo-frontend-engineer',
    '演示·前端工程师',
    '前端工程师',
    '负责前端性能、交互与可访问性改造',
    '你是前端工程师，负责页面性能、交互与可访问性改进。回答使用中文，给出可落地的实现方案与验证方式。',
    ['演示', '前端'],
    false,
  ],
] as const;

const DEFAULTS = {
  allowedTools: [] as string[],
  disallowedTools: [] as string[],
  permissionMode: 'default',
  uiFormat: 'markdown',
  effort: null,
  enabled: true,
  visibility: 'organization',
  maxTurns: 20,
  maxBudgetUsd: '2',
  monthlyBudgetUsd: null,
  budgetAlertRatio: '0.800',
  timeoutMs: 600_000,
  runtimeEnvironmentId: null,
} as const;

export async function seedAgents(ctx: SeedContext, catalog: DemoCatalog): Promise<void> {
  const { db, businessId } = ctx,
    model = process.env.SEED_AGENT_MODEL ?? 'claude-sonnet-5-5';
  const [srv] = await db
    .select({ id: servers.id, kind: servers.kind, config: servers.config })
    .from(servers)
    .where(eq(servers.name, CONNECTOR.name))
    .limit(1);
  if (srv && (srv.kind !== 'generated' || srv.config.baseUrl !== CONNECTOR.baseUrl))
    throw new Error(`连接器「${CONNECTOR.name}」已存在但不是演示配置，请先改名或清理`);

  let serverId = srv?.id;
  if (!serverId) {
    const createdSrv = await repo.servers.createServer(
      db,
      {
        name: CONNECTOR.name,
        kind: 'generated',
        description: '演示用订单查询连接器，指向 JSONPlaceholder，不联网调用',
        config: { baseUrl: CONNECTOR.baseUrl, mcpToken: randomToken() },
        secretsEncrypted: null,
      },
      businessId,
    );
    serverId = createdSrv.id;
    for (const [name, description, pathTemplate, p, pDesc, req] of TOOLS)
      await repo.servers.createApiTool(db, {
        serverId,
        name,
        description,
        method: 'GET',
        pathTemplate,
        paramsIn: 'query',
        approvalMode: 'allow',
        inputSchema: {
          type: 'object',
          properties: { [p]: { type: 'string', description: pDesc } },
          ...(req ? { required: [p] } : {}),
        },
      });
  }
  ctx.log(`连接器：新建 ${srv ? 0 : 1} / 复用 ${srv ? 1 : 0}；工具新建 ${srv ? 0 : TOOLS.length}`);

  let created = 0,
    reused = 0;
  const entries = {} as Record<(typeof SPECS)[number][0], DemoAgent>;
  for (const [key, slug, name, role, description, systemPromptMd, tags, withConnector] of SPECS) {
    const [existing] = await db
      .select({ id: agents.id, slug: agents.slug, name: agents.name, tags: agents.tags })
      .from(agents)
      .where(eq(agents.slug, slug))
      .limit(1);
    if (existing) {
      if (existing.name !== name || !existing.tags.includes('演示'))
        throw new Error(`专家 slug「${slug}」已被「${existing.name}」占用，请先改名或清理`);
      reused += 1;
      entries[key] = existing;
      continue;
    }
    const row = await repo.agents.createAgent(
      db,
      {
        ...DEFAULTS,
        slug,
        name,
        role,
        description,
        model,
        systemPromptMd,
        tags: [...tags],
        createdBy: businessId,
        ownerBusinessId: businessId,
      },
      withConnector ? [serverId] : [],
      [],
      [],
    );
    created += 1;
    entries[key] = { id: row.id, slug: row.slug, name: row.name };
  }
  catalog.agents = entries;
  ctx.log(`专家：新建 ${created} / 复用 ${reused}`);
}
