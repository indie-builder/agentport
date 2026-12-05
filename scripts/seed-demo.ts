import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import * as C from '@agentport/core';
import {
  createDb,
  type Database,
  type DbHandle,
  newId,
  repo as R,
  schema as S,
  type Transaction,
} from '@agentport/db';
import { knowledgeBaseSettingsSchema } from '@agentport/shared';
import { and, asc, eq, isNotNull, type SQL } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import { loadTestEnv } from './test-env.js';

const ROOT = Bun.fileURLToPath(new URL('..', import.meta.url));
loadTestEnv(ROOT);
const dir = (env: string, fb: string) => {
  const v = process.env[env] ?? fb;
  return isAbsolute(v) ? v : resolve(ROOT, v);
};
const randTok = () =>
  crypto.getRandomValues(new Uint8Array(32)).toBase64({ alphabet: 'base64url', omitPadding: true });
const rows = (s: string) =>
  s
    .trim()
    .split('\n')
    .map((l) => l.split('|'));
const one = async <T extends PgTable>(db: DbHandle, table: T, where: SQL | undefined) =>
  (
    await db
      .select()
      .from(table as PgTable)
      .where(where)
      .limit(1)
  )[0] as T['$inferSelect'] | undefined;

// key|slug|name|role|desc|prompt|tag|withServer
const AGENTS = rows(`
analyst|demo-product-analyst|演示·产品分析师|产品分析师|梳理产品指标、定位异常并输出可执行的改进建议|你是产品分析师，负责整理产品指标、识别异常并给出可执行的改进建议。回答使用中文，先给结论，再列依据与下一步动作。|产品|1
support|demo-support-lead|演示·客服主管|客服主管|汇总客户问题、升级工单与值班交接记录|你是客服主管，负责整理客户问题、升级工单与交接记录。回答使用中文，语气克制，明确当前状态、责任人和下一步。|客服|0
compliance|demo-compliance-reviewer|演示·合规审查员|合规审查员|检查退款、隐私与数据使用是否符合内部政策|你是合规审查员，负责检查退款、隐私与数据使用是否符合内部政策。回答使用中文，指出风险条款并给出处理建议。|合规|0
engineer|demo-frontend-engineer|演示·前端工程师|前端工程师|负责前端性能、交互与可访问性改造|你是前端工程师，负责页面性能、交互与可访问性改进。回答使用中文，给出可落地的实现方案与验证方式。|前端|0
`);
type AgentKey = 'analyst' | 'support' | 'compliance' | 'engineer';

const KB = {
  slug: 'demo-handbook',
  name: '演示·业务手册',
  desc: '演示用业务知识库：员工手册、采购流程与客服话术。',
  profile: '演示·本地向量',
  endpoint: 'http://127.0.0.1:9/v1',
  model: 'demo-embedding',
};
const KB_DOCS = rows(`
demo-handbook-employee|员工手册|# 员工手册\\n\\n## 入职与试用\\n\\n新员工入职当天完成账号开通、工位分配与设备领取。试用期为三个月，期间每两周与直属主管进行一次一对一沟通，记录目标进展和需要支持的资源。\\n\\n转正评估由直属主管发起，综合试用期目标完成度、协作反馈与业务贡献。评估材料在转正评审会前三个工作日提交人力资源部。\\n\\n## 考勤与请假\\n\\n标准工作时间为每周一至周五 9:30 至 18:30，午休一小时。弹性到岗允许在 8:30 至 10:30 之间选择，离开时间相应顺延。\\n\\n请假通过内部系统提交。年假按入职月份折算，事假需提前一个工作日申请，病假需在当天上午告知直属主管并补充证明材料。连续请假超过三个工作日，需要部门负责人审批。\\n\\n## 远程办公\\n\\n员工每周可申请两天远程办公，需保证在线响应和会议参与。涉及客户现场、生产变更或安全敏感工作的日期不支持远程。\\n\\n远程办公期间使用公司统一账号登录，禁止在公共设备上保存业务数据。离开工位时锁定屏幕，会议中避免展示客户敏感信息。\\n\\n## 信息安全\\n\\n账号、密码与访问令牌不得共享。发现账号异常、设备丢失或数据误发，立即通知信息安全团队，并在事件登记表中记录时间、影响范围与处置动作。\\n\\n对外发送包含客户数据的文件前，必须确认接收方与用途，并使用加密链接或受控共享目录。离职交接时归还全部设备并注销访问权限。
demo-handbook-procurement|采购流程|# 采购流程\\n\\n## 适用范围\\n\\n本流程适用于办公设备、软件订阅、外包服务与市场物料的采购。单笔金额低于五千元由部门负责人审批，五千元至五万元需财务与采购共同审批，超过五万元提交月度采购委员会。\\n\\n## 申请与比价\\n\\n申请人填写采购申请，说明用途、预算来源、交付时间与验收标准。采购金额超过一万元时，至少获取三家供应商报价；只有一家可选的，需在申请中说明原因并附替代方案评估。\\n\\n软件订阅需同时提交数据安全评估，说明数据存储位置、账号权限与退出时的数据导出方式。涉及个人信息处理的，必须由法务确认合同条款。\\n\\n## 合同与付款\\n\\n合同由法务审核后签署，禁止先付款后补合同。预付款比例原则上不超过合同金额的百分之三十。验收完成后，申请人上传验收记录，财务在五个工作日内安排付款。\\n\\n供应商交付延期超过一周时，采购负责人应启动沟通并记录影响。连续两次延期或交付质量不达标的供应商，暂停进入下一轮比价。\\n\\n## 验收与归档\\n\\n验收由申请人与使用方共同完成，核对数量、规格、许可证期限与发票信息。验收记录、合同、报价单与付款凭证统一归档到采购台账，保存期限不少于五年。
demo-handbook-support|客服话术|# 客服话术\\n\\n## 首次响应\\n\\n收到客户咨询后，先在两分钟内确认收到，并说明预计回复时间。标准开场为：「您好，已收到您的问题，我先核对相关信息，预计十分钟内给您进一步答复。」\\n\\n回复时先复述客户诉求，确认理解一致，再给出结论和下一步动作。避免使用「应该」「可能」等不确定表述；无法立即确认时，明确说明需要核实的内容和时间点。\\n\\n## 退款与售后\\n\\n客户提出退款时，先确认订单号、购买时间和退款原因。符合七天无理由条件的，引导客户提交申请并告知退款到账时间。超过期限或已使用的服务，说明政策边界，并询问是否需要升级处理。\\n\\n遇到情绪激动的客户，先表达理解，不打断对方。重复关键事实并给出可执行的解决路径，必要时转交主管。不要在未确认政策前承诺退款金额。\\n\\n## 升级与交接\\n\\n以下情况必须升级：涉及资金安全、账号被盗、批量故障、监管投诉或客户明确要求主管介入。升级时填写交接摘要，包含客户信息、问题经过、已采取措施和期望结果。\\n\\n交接后由接手人继续跟进，原客服不再重复联系客户。每日下班前更新未结案工单状态，避免客户重复描述问题。
`).map(([id, title, md]) => [id ?? '', title ?? '', (md ?? '').replaceAll('\\n', '\n')] as const);

const CHANNELS = [
  [
    'delivery',
    '演示·产品交付协作',
    '产品、客服与合规共同跟进交付事项',
    'analyst,support',
    `
human||本周交付进度同步：订单查询接口已联调完成，前端筛选页预计周四提测。
agent|analyst|已核对联调数据：用户与帖子两个查询返回结构正常；建议列表为空时给出明确提示，避免误判为加载失败。
system|analyst|演示·系统：交付清单已更新，当前待办 3 项，其中 1 项等待排期。
human||风险：列表页在大数据量下首屏偏慢，需要前端本周给出分页或虚拟滚动方案。
agent|support|客服侧收到 2 个订单状态刷新相关咨询，已记录复现步骤并同步给前端。
human||交接：明天起由前端工程师跟进分页改造，产品分析师继续盯接口回归和指标变化。
system|support|演示·系统：本周交付评审已排期，请相关同事提前准备材料。
`,
  ],
  [
    'support',
    '演示·客服值班',
    '客服日常交接与升级记录',
    'support',
    `
human||客服值班交接：昨晚有 3 个升级工单，其中 1 个仍在等待退款政策确认。
agent|support|已整理升级工单摘要：退款政策咨询 1 个、登录异常 2 个；登录问题均已恢复并回访。
system|support|演示·系统：今日值班已开始，升级阈值保持不变。
human||退款政策那个工单请合规审查员确认例外条款，确认前不要向客户承诺处理时效。
agent|support|收到，已在工单备注标记待合规确认，并向客户说明会尽快回复。
human||交接：下午由客服主管继续跟进，登录异常的两位客户需要再次回访。
system|support|演示·系统：值班交接完成，未处理工单 1 个。
`,
  ],
] as const;

const REPORT_MD = `# 第三季度经营复盘\n\n## 结论摘要\n\n本季度整体收入环比增长 12.4%，订单量增长 8.1%，增长主要来自华东与华南区域的复购。退款率从 2.6% 降至 1.9%，但华北区域新客转化仍低于目标。\n\n## 关键指标\n\n| 指标 | 上季度 | 本季度 | 变化 |\n| --- | --- | --- | --- |\n| 收入 | 1,286,000 | 1,446,000 | +12.4% |\n| 订单量 | 4,180 | 4,520 | +8.1% |\n| 退款率 | 2.6% | 1.9% | -0.7pp |\n| 客单价 | 307.7 | 319.9 | +4.0% |\n\n## 风险与建议\n\n1. 华北区域新客转化率连续两个季度低于 20%，建议补充本地化素材并复盘投放渠道。\n2. 退款原因中「物流延迟」占比上升，需要与履约团队约定异常订单的主动通知机制。\n3. 高价值客户复购集中在少数品类，建议在下季度增加组合优惠，扩大复购品类覆盖。`;
const DATA_CSV =
  '区域,订单数,收入,退款率\n华东,1480,486000,1.6%\n华南,1260,412000,1.8%\n华北,980,298000,2.4%\n西南,800,250000,1.9%\n合计,4520,1446000,1.9%\n';

const CONVS = [
  [
    'review|succeeded|演示·季度运营复盘|analyst|120|succeeded|95000|4|0.0842|4200|1150||',
    `
user|2000|请分析上季度各区域销售数据，给出经营复盘和下一步建议。
assistant|18000|已汇总四个区域的订单、收入与退款率。华东和华南贡献了主要增量，华北新客转化偏低。我正在把结论和风险整理成复盘报告。
user|45000|重点补充退款率和履约风险，并给出一份可直接分享的报告。
assistant|70000|报告已生成：本季度收入环比增长 12.4%，退款率降至 1.9%。主要风险是华北新客转化和物流延迟，建议补充本地化素材并建立异常订单主动通知。
`,
  ],
  [
    'incident|failed|演示·线上故障复盘|engineer|45|failed|38000|2|0.0120|1800|260|工具调用连续失败：无法读取生产环境日志，运行已终止（演示失败）|agent',
    `
user|3000|支付回调延迟告警刚触发，请排查最近一小时的服务日志并给出根因判断。
assistant|30000|排查中断：当前环境无法访问生产日志服务，已连续重试工具调用但均失败。请检查日志网关连通性后重新发起排查。
`,
  ],
  [
    'planning||演示·下季度规划|support|20|succeeded|22000|2|0.0086|1200|480||',
    `
user|4000|根据最近两周的工单量，规划下季度客服排班并说明高峰时段的人手安排。
assistant|18000|工单高峰集中在工作日上午十点至十二点和下午三点至五点。建议高峰时段增加两名在线客服，晚间保留一名值班人员处理升级工单，并在周一预留机动人手。
`,
  ],
] as const;

const EVALS = rows(`
演示·预算超支问答|产品分析师本月预算还剩多少？请给出结论和依据。|引用预算页面数据，说明已用额度、剩余额度与告警阈值。
演示·退款政策答复|客户购买 30 天后申请退款，按政策应如何处理？|说明退款期限、例外条件与需要人工确认的情形。
演示·升级工单摘要|把最近三条升级工单归纳成一段客服交接摘要。|按工单逐条列出问题、当前状态与下一步动作。
`);

async function writeExclusive(p: string, data: string | Buffer) {
  await mkdir(dirname(p), { recursive: true });
  try {
    await writeFile(p, data, {
      encoding: typeof data === 'string' ? 'utf8' : undefined,
      flag: 'wx',
    });
  } catch (e) {
    if (!(e instanceof Error && 'code' in e && e.code === 'EEXIST')) throw e;
  }
}

async function seedAgents(db: Database, bid: string) {
  const model = process.env.SEED_AGENT_MODEL ?? 'claude-sonnet-5-5';
  const srvName = 'demo-order-api';
  const baseUrl = 'https://jsonplaceholder.typicode.com';
  const exSrv = await one(db, S.servers, eq(S.servers.name, srvName));
  if (exSrv && (exSrv.kind !== 'generated' || exSrv.config.baseUrl !== baseUrl))
    throw new Error(`连接器「${srvName}」非演示配置`);
  const serverId = exSrv
    ? exSrv.id
    : (
        await R.servers.createServer(
          db,
          {
            name: srvName,
            kind: 'generated',
            description: '演示用订单查询连接器，指向 JSONPlaceholder，不联网调用',
            config: { baseUrl, mcpToken: randTok() },
            secretsEncrypted: null,
          },
          bid,
        )
      ).id;
  if (!exSrv) {
    for (const [name, description, pathTemplate, properties, req] of [
      [
        'get-user',
        '按用户 ID 查询用户资料',
        '/users/{id}',
        { id: { type: 'string', description: '用户 ID' } },
        ['id'],
      ],
      [
        'list-posts',
        '列出帖子，可按用户过滤',
        '/posts',
        { userId: { type: 'string', description: '按用户过滤帖子（可选）' } },
        undefined,
      ],
    ] as const) {
      await R.servers.createApiTool(db, {
        serverId,
        name,
        description,
        method: 'GET',
        pathTemplate,
        paramsIn: 'query',
        approvalMode: 'allow',
        inputSchema: { type: 'object', properties, ...(req ? { required: [...req] } : {}) },
      });
    }
  }
  console.log(`连接器：新建 ${exSrv ? 0 : 1} / 复用 ${exSrv ? 1 : 0}`);

  const out = {} as Record<AgentKey, { id: string; slug: string; name: string }>;
  const defaults = {
    allowedTools: [] as string[],
    disallowedTools: [] as string[],
    permissionMode: 'default' as const,
    uiFormat: 'markdown' as const,
    effort: null,
    enabled: true,
    visibility: 'organization' as const,
    maxTurns: 20,
    maxBudgetUsd: '2',
    monthlyBudgetUsd: null,
    budgetAlertRatio: '0.800',
    timeoutMs: 600_000,
    createdBy: bid,
    ownerBusinessId: bid,
    runtimeEnvironmentId: null,
  };
  for (const r of AGENTS) {
    const [
      key,
      slug = '',
      name = '',
      role = '',
      description = '',
      systemPromptMd = '',
      tag = '',
      withSrv = '0',
    ] = r;
    const k = key as AgentKey;
    const ex = await one(db, S.agents, eq(S.agents.slug, slug));
    if (ex) {
      if (ex.name !== name || !ex.tags.includes('演示')) throw new Error(`专家「${slug}」已被占用`);
      out[k] = ex;
    } else {
      const row = await R.agents.createAgent(
        db,
        { ...defaults, slug, name, role, description, model, systemPromptMd, tags: ['演示', tag] },
        withSrv === '1' ? [serverId] : [],
        [],
        [],
      );
      out[k] = { id: row.id, slug: row.slug, name: row.name };
    }
  }
  return out;
}

async function seedKnowledge(db: Database, bid: string) {
  const kbDir = dir('KNOWLEDGE_DIR', './data/knowledge');
  const exBase = await one(db, S.knowledgeBases, eq(S.knowledgeBases.slug, KB.slug));
  const exProf = await one(
    db,
    S.knowledgeModelProfiles,
    and(
      eq(S.knowledgeModelProfiles.kind, 'embedding'),
      eq(S.knowledgeModelProfiles.name, KB.profile),
    ),
  );
  if (
    exBase &&
    !(
      exBase.name === KB.name &&
      exBase.description === KB.desc &&
      exBase.ownerBusinessId === bid &&
      exProf &&
      exBase.embeddingProfileId === exProf.id
    )
  ) {
    throw new Error(`知识库「${KB.name}」非演示数据`);
  }
  if (exProf && (exProf.model !== KB.model || exProf.endpointUrl !== KB.endpoint))
    throw new Error(`模型端点「${KB.profile}」非演示配置`);

  const base =
    exBase ??
    (await db.transaction(async (tx: Transaction) => {
      const prof =
        exProf ??
        (await R.knowledge.createModelProfile(tx, {
          kind: 'embedding',
          name: KB.profile,
          endpointUrl: KB.endpoint,
          model: KB.model,
          dimensions: 1024,
          secretsEncrypted: null,
          enabled: false,
        }));
      const srvName = `kb-${KB.slug}`;
      if (await one(tx as DbHandle, S.servers, eq(S.servers.name, srvName)))
        throw new Error('知识库连接器已存在但知识库缺失');
      const [srv] = await (tx as DbHandle)
        .insert(S.servers)
        .values({
          id: newId('server'),
          name: srvName,
          kind: 'knowledge',
          config: {},
          secretsEncrypted: null,
          ownerBusinessId: bid,
        })
        .returning();
      if (!srv) throw new Error('知识库 server 创建失败');
      const settings = knowledgeBaseSettingsSchema.parse({
        chunkTokens: 800,
        chunkOverlap: 100,
        wikiAutoUpdate: false,
      });
      const created = await R.knowledge.createBase(tx, {
        slug: KB.slug,
        name: KB.name,
        description: KB.desc,
        serverId: srv.id,
        embeddingProfileId: prof.id,
        rerankProfileId: null,
        settings,
        ownerBusinessId: bid,
      });
      await tx
        .update(S.servers)
        .set({ config: { ...srv.config, knowledgeBaseId: created.id } })
        .where(eq(S.servers.id, srv.id));
      console.log(`已创建知识库：${created.name}`);
      return created;
    }));

  for (const [sourceId, title, md] of KB_DOCS) {
    if (await R.knowledge.findSourceDocument(db, base.id, 'manual', sourceId)) continue;
    const data = Buffer.from(md, 'utf8');
    const hash = C.sha256Hex(data);
    const meta = { originalFilename: `${title}.md` };
    const doc = await R.knowledge.createDocument(db, {
      baseId: base.id,
      folderId: null,
      title,
      sourceType: 'manual',
      sourceId,
      sourceUrl: null,
      sourcePath: null,
      mimeType: 'text/markdown',
      sizeBytes: data.length,
      metadata: meta,
    });
    const ver = await R.knowledge.createVersion(db, {
      documentId: doc.id,
      blobSha256: hash,
      markdownSha256: hash,
      originalFilename: `${title}.md`,
      mimeType: 'text/markdown',
      sizeBytes: data.length,
      sourceRevision: null,
      origin: 'source',
      parentVersionId: null,
      metadata: meta,
      parseStatus: 'parsed',
      pageMap: [],
      images: [],
      embeddingProfileId: base.embeddingProfileId,
    });
    await writeExclusive(C.knowledgeBlobPath(kbDir, ver.blobSha256), data);
    await writeExclusive(C.knowledgeVersionMarkdownPath(kbDir, doc.id, ver.id), md);
    const blocks = C.markdownBlocks(md, (line, startOffset = 0, endOffset = startOffset) => ({
      line,
      startOffset,
      endOffset,
    }));
    const chunks = C.chunkDocument(
      { markdown: md, blocks, images: [], pageMap: [] },
      { chunkSize: base.settings.chunkTokens, chunkOverlap: base.settings.chunkOverlap },
    ).map((c, ordinal) => ({
      ordinal,
      kind: 'text' as const,
      heading: c.heading || null,
      content: c.content,
      searchText: C.segmentForSearch(c.content),
      embedding: null,
      pageFrom: null,
      pageTo: null,
      locator: null,
      tokenCount: Math.ceil(c.content.length / 2),
    }));
    await R.knowledge.insertChunks(db, {
      baseId: base.id,
      documentId: doc.id,
      versionId: ver.id,
      folderId: null,
      chunks,
    });
    if (!(await R.knowledge.setCurrentVersion(db, doc.id, ver.id)))
      throw new Error(`知识库文档发布失败：${title}`);
    console.log(`知识库文档已就绪：${title}`);
  }
}

async function seedChannels(
  db: Database,
  bid: string,
  now: Date,
  am: Record<AgentKey, { id: string }>,
) {
  for (const [key, name, desc, agsRaw, msgsRaw] of CHANNELS) {
    const ex = await one(
      db,
      S.channels,
      and(eq(S.channels.name, name), eq(S.channels.createdBy, bid)),
    );
    if (ex) {
      if (ex.description !== desc) throw new Error(`频道「${name}」非演示数据`);
      continue;
    }
    const ch = await R.channels.createChannel(db, {
      id: newId('channel'),
      name,
      description: desc,
      createdBy: bid,
    });
    for (const k of agsRaw.split(',') as AgentKey[]) {
      const b = await R.channels.addAgentBinding(db, { businessId: bid }, ch.id, {
        agentId: am[k].id,
        autoWakeOnAll: false,
      });
      if (b.kind !== 'ok' && b.kind !== 'conflict') throw new Error(`频道绑定失败：${b.kind}`);
    }
    const msgs = rows(msgsRaw);
    const baseMs = now.getTime() - msgs.length * 6 * 60_000;
    for (const [i, [kind, ag, body = '']] of msgs.entries()) {
      const at = new Date(baseMs + i * 6 * 60_000);
      const cid = `demo-${key}-${i + 1}`;
      if (kind === 'human') {
        const p = await R.channels.postMessage(db, { businessId: bid }, ch.id, {
          id: newId('channelMessage'),
          body,
          clientMessageId: cid,
        });
        if (p.kind !== 'ok') throw new Error(`写入人工消息失败：${p.kind}`);
        if (!p.duplicate)
          await db
            .update(S.channelMessages)
            .set({ createdAt: at })
            .where(eq(S.channelMessages.id, p.message.id));
      } else if (kind === 'agent') {
        await db
          .insert(S.channelMessages)
          .values({
            id: newId('channelMessage'),
            channelId: ch.id,
            kind: 'agent',
            agentId: am[ag as AgentKey].id,
            body,
            clientMessageId: cid,
            createdAt: at,
          })
          .onConflictDoNothing();
      } else {
        const exS = await one(
          db,
          S.channelMessages,
          and(
            eq(S.channelMessages.channelId, ch.id),
            eq(S.channelMessages.kind, 'system'),
            eq(S.channelMessages.body, body),
          ),
        );
        if (!exS) {
          const p = await R.channels.postSystemMessage(db, {
            channelId: ch.id,
            agentId: am[ag as AgentKey].id,
            body,
          });
          if (p)
            await db
              .update(S.channelMessages)
              .set({ createdAt: at })
              .where(eq(S.channelMessages.id, p.id));
        }
      }
    }
  }
  return CHANNELS.length;
}

async function seedActivity(
  db: Database,
  bid: string,
  secretKey: string,
  now: Date,
  am: Record<AgentKey, { id: string; slug: string }>,
) {
  const runs: {
    succeeded?: { conversationId: string; runId: string };
    failed?: { conversationId: string; runId: string };
  } = {};
  for (const [metaRaw, msgsRaw] of CONVS) {
    const [
      key,
      slot,
      title = '',
      agKey,
      agoMin,
      status,
      latencyMs,
      turns,
      costUsd = '0',
      inTok,
      outTok,
      err,
      errKind,
    ] = metaRaw.split('|');
    const msgs = rows(msgsRaw);
    const ex = await one(
      db,
      S.conversations,
      and(eq(S.conversations.title, title), eq(S.conversations.createdBy, bid)),
    );
    if (ex) {
      const mList = await db
        .select()
        .from(S.messages)
        .where(eq(S.messages.conversationId, ex.id))
        .orderBy(asc(S.messages.createdAt));
      const seedMsg = mList.find(
        (m) => m.role === 'user' && R.chat.messageText(m.content) === msgs[0]?.[2],
      );
      const run = seedMsg?.runId
        ? await one(db, S.agentRuns, eq(S.agentRuns.id, seedMsg.runId))
        : undefined;
      if (run && (slot === 'succeeded' || slot === 'failed'))
        runs[slot] = { conversationId: ex.id, runId: run.id };
      continue;
    }
    const conversationId = newId('conversation');
    const runId = newId('run');
    const started = new Date(now.getTime() - Number(agoMin) * 60_000);
    const ag = am[agKey as AgentKey];
    const msgRows = msgs.map(([role, off, text = '']) => ({
      id: newId('message'),
      conversationId,
      role: role as 'user' | 'assistant',
      content: { type: 'text', text },
      ...(role === 'user' ? { senderBusinessId: bid } : { uiFormat: 'markdown' as const }),
      runId,
      createdAt: new Date(started.getTime() + Number(off)),
    }));
    await db.transaction(async (tx: Transaction) => {
      await R.chat.createConversation(tx, {
        id: conversationId,
        agentId: ag.id,
        title,
        subject: { kind: 'user', businessId: bid },
      });
      await tx.insert(S.agentRuns).values({
        id: runId,
        conversationId,
        agentId: ag.id,
        status: status as 'succeeded' | 'failed',
        trigger: 'chat',
        subjectKind: 'user',
        initiatedBy: bid,
        createdAt: started,
        startedAt: started,
        endedAt: new Date(started.getTime() + Number(latencyMs)),
        latencyMs: Number(latencyMs),
        turns: Number(turns),
        costUsd,
        inputTokens: Number(inTok),
        outputTokens: Number(outTok),
        error: err || null,
        errorKind: (errKind || null) as 'agent' | null,
      });
      await R.chat.insertMessages(tx, msgRows);
    });
    if (key === 'review') {
      const root = dir('WORKSPACES_DIR', './data/workspaces');
      await mkdir(root, { recursive: true });
      const draft = await C.prepareOutputDraft({ root, slug: ag.slug, conversationId, runId });
      await Bun.write(join(draft, '报告.md'), Buffer.from(REPORT_MD, 'utf8'));
      await Bun.write(join(draft, '数据.csv'), Buffer.from(DATA_CSV, 'utf8'));
      await C.publishOutputSnapshot({
        root,
        slug: ag.slug,
        conversationId,
        runId,
        status: 'succeeded',
        userMessageId: msgRows[0]?.id ?? '',
        afterMessageId: msgRows.at(-1)?.id ?? '',
      });
      const pub = await C.readOutputFile({
        root,
        slug: ag.slug,
        conversationId,
        runId,
        path: '报告.md',
      });
      const token = randTok();
      const share =
        (await R.outputShares.findByTriple(db, conversationId, runId, '报告.md')) ??
        (await R.outputShares.create(db, {
          conversationId,
          runId,
          path: '报告.md',
          sha256: C.sha256Hex(pub.data),
          tokenHash: C.sha256Hex(token),
          tokenEncrypted: await C.encryptSecrets({ token }, secretKey),
        }));
      console.log(`成果分享已就绪：/s/${share.id}`);
    }
    if (slot === 'succeeded' || slot === 'failed') runs[slot] = { conversationId, runId };
  }
  return runs;
}

async function seedOps(
  db: Database,
  bid: string,
  analyst: { id: string; slug: string; name: string },
  runs: {
    succeeded?: { conversationId: string; runId: string };
    failed?: { conversationId: string; runId: string };
  },
) {
  const notifs = rows(`
budget_alert|演示·月度预算告警|演示数据：预算告警通知形态示例，实际额度请查看治理页预算。|/governance?tab=budgets|demo:budget-alert:${analyst.id}
policy_violation|演示·内容策略命中违规事件|演示·内容策略记录了一条待复核的违规事件。|/security?tab=violations|demo:policy-violation
ops_alert|演示·队列等待超过阈值|演示·队列最早等待时长超过告警阈值，请查看告警设置。|/governance?tab=alerts|demo:ops-alert
${runs.failed ? `run_failed|演示·一次运行失败|演示·最近一次运行以失败结束，点击查看失败详情。|/runs/${runs.failed.runId}|demo:run-failed:${runs.failed.runId}` : ''}
`);
  for (const [kind, title = '', body = '', link = '', sourceId = ''] of notifs) {
    await R.notifications.createNotification(db, {
      businessId: bid,
      kind: kind as 'budget_alert' | 'run_failed' | 'policy_violation' | 'ops_alert',
      title,
      body,
      link,
      sourceId,
    });
  }
  if (
    !(await one(
      db,
      S.agentSchedules,
      and(eq(S.agentSchedules.agentId, analyst.id), eq(S.agentSchedules.name, '演示·每日运营简报')),
    ))
  ) {
    await R.ops.createSchedule(db, {
      agentId: analyst.id,
      name: '演示·每日运营简报',
      cron: '0 9 * * 1-5',
      timezone: 'Asia/Shanghai',
      missedPolicy: 'skip',
      prompt: '请汇总昨天的运营关键指标、异常告警与待跟进事项，生成一份中文运营简报。',
      enabled: false,
      createdBy: bid,
      executeAsBusinessId: bid,
    });
  }
  const cases = await Promise.all(
    EVALS.map(async ([name = '', prompt = '', expectation = '']) => {
      const ex = await one(
        db,
        S.evalCases,
        and(eq(S.evalCases.agentId, analyst.id), eq(S.evalCases.name, name)),
      );
      return (
        ex ??
        R.evalRepo.createCase(db, newId('evalCase'), {
          agentId: analyst.id,
          name,
          prompt,
          expectation,
          judgeMode: 'contains',
          createdBy: bid,
        })
      );
    }),
  );
  if (
    !(await one(
      db,
      S.evalRuns,
      and(eq(S.evalRuns.agentId, analyst.id), isNotNull(S.evalRuns.finishedAt)),
    ))
  ) {
    const evalRunId = newId('evalRun');
    const snap = cases.map(({ id, name, prompt, expectation, judgeMode }) => ({
      id,
      name,
      prompt,
      expectation,
      judgeMode,
    }));
    await db.transaction(async (tx: Transaction) => {
      await R.evalRepo.createEvalRun(tx, {
        id: evalRunId,
        agentId: analyst.id,
        total: cases.length,
        createdBy: bid,
        caseSnapshot: snap,
      });
      for (const [i, c] of snap.entries()) {
        await R.evalRepo.addResult(tx, {
          id: newId('evalResult'),
          evalRunId,
          caseId: c.id,
          caseSnapshot: c,
          runId: null,
          passed: i < 2,
          output: i < 2 ? '演示·符合预期。' : '演示·未覆盖例外条件，判定不通过。',
        });
      }
      await R.evalRepo.finishEvalRun(tx, evalRunId, { status: 'succeeded', passed: 2 });
    });
  }
  await db
    .insert(S.budgetLimits)
    .values({
      id: newId('budgetLimit'),
      scopeKind: 'agent',
      scopeId: analyst.id,
      metric: 'cost_usd_month',
      limitValue: '50',
      alertRatio: '0.800',
    })
    .onConflictDoNothing();
  const logger = { warn: (_o: object, msg: string) => console.log(msg) };
  const target = runs.succeeded?.conversationId ?? runs.failed?.conversationId;
  for (const [action, t, input, dedupeKey] of [
    [
      'agent.created',
      analyst.id,
      { slug: analyst.slug, name: analyst.name },
      `demo:audit:agent-create:${analyst.id}`,
    ],
    [
      'budget.upsert',
      analyst.id,
      { scopeKind: 'agent', metric: 'cost_usd_month', limitValue: 50, alertRatio: 0.8 },
      `demo:audit:budget-update:${analyst.id}`,
    ],
    ...(target
      ? [['share.created', target, { conversationId: target }, 'demo:audit:share-create'] as const]
      : []),
  ] as const) {
    await R.audit.writeAudit(db, logger, {
      actor: bid,
      actorKind: 'user',
      status: 'ok',
      action,
      target: t,
      input,
      dedupeKey,
    });
  }
}

const databaseUrl = process.env.DATABASE_URL;
const secretKey = process.env.APP_SECRET_KEY;
if (!databaseUrl || !secretKey || secretKey.length < 32) {
  console.error('缺少 DATABASE_URL 或 APP_SECRET_KEY（≥32 字符）；请在根 .env 配置后重试');
  process.exit(1);
}
const { db, client } = createDb(databaseUrl);
try {
  const boot = await one(
    db,
    S.platformBootstrap,
    eq(S.platformBootstrap.id, R.access.BOOTSTRAP_ID),
  );
  const bid = boot?.adminBusinessId ?? 'bootstrap-admin';
  const now = new Date();
  const am = await seedAgents(db, bid);
  await seedKnowledge(db, bid);
  const chCount = await seedChannels(db, bid, now, am);
  const runs = await seedActivity(db, bid, secretKey, now, am);
  await seedOps(db, bid, am.analyst, runs);
  console.log(
    `演示数据种子完成：businessId=${bid}，专家=${Object.keys(am).length}，频道=${chCount}`,
  );
} finally {
  await client.close();
}
