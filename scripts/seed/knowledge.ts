import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  chunkDocument,
  knowledgeBlobPath,
  knowledgeVersionMarkdownPath,
  markdownBlocks,
  segmentForSearch,
  sha256Hex,
} from '@agentport/core';
import {
  knowledgeBases,
  knowledgeModelProfiles,
  newId,
  repo,
  servers,
  type Transaction,
} from '@agentport/db';
import { knowledgeBaseSettingsSchema } from '@agentport/shared';
import { and, eq } from 'drizzle-orm';
import { type SeedContext, storageDir } from './shared.js';

const KB = {
  slug: 'demo-handbook',
  name: '演示·业务手册',
  description: '演示用业务知识库：员工手册、采购流程与客服话术。',
};
const PROFILE = {
  name: '演示·本地向量',
  endpoint: 'http://127.0.0.1:9/v1',
  model: 'demo-embedding',
};
const SETTINGS = knowledgeBaseSettingsSchema.parse({
  chunkTokens: 800,
  chunkOverlap: 100,
  wikiAutoUpdate: false,
});
const DOCUMENTS = [
  [
    'demo-handbook-employee',
    '员工手册',
    `# 员工手册\n\n## 入职与试用\n\n新员工入职当天完成账号开通、工位分配与设备领取。试用期为三个月，期间每两周与直属主管进行一次一对一沟通，记录目标进展和需要支持的资源。\n\n转正评估由直属主管发起，综合试用期目标完成度、协作反馈与业务贡献。评估材料在转正评审会前三个工作日提交人力资源部。\n\n## 考勤与请假\n\n标准工作时间为每周一至周五 9:30 至 18:30，午休一小时。弹性到岗允许在 8:30 至 10:30 之间选择，离开时间相应顺延。\n\n请假通过内部系统提交。年假按入职月份折算，事假需提前一个工作日申请，病假需在当天上午告知直属主管并补充证明材料。连续请假超过三个工作日，需要部门负责人审批。\n\n## 远程办公\n\n员工每周可申请两天远程办公，需保证在线响应和会议参与。涉及客户现场、生产变更或安全敏感工作的日期不支持远程。\n\n远程办公期间使用公司统一账号登录，禁止在公共设备上保存业务数据。离开工位时锁定屏幕，会议中避免展示客户敏感信息。\n\n## 信息安全\n\n账号、密码与访问令牌不得共享。发现账号异常、设备丢失或数据误发，立即通知信息安全团队，并在事件登记表中记录时间、影响范围与处置动作。\n\n对外发送包含客户数据的文件前，必须确认接收方与用途，并使用加密链接或受控共享目录。离职交接时归还全部设备并注销访问权限。`,
  ],
  [
    'demo-handbook-procurement',
    '采购流程',
    `# 采购流程\n\n## 适用范围\n\n本流程适用于办公设备、软件订阅、外包服务与市场物料的采购。单笔金额低于五千元由部门负责人审批，五千元至五万元需财务与采购共同审批，超过五万元提交月度采购委员会。\n\n## 申请与比价\n\n申请人填写采购申请，说明用途、预算来源、交付时间与验收标准。采购金额超过一万元时，至少获取三家供应商报价；只有一家可选的，需在申请中说明原因并附替代方案评估。\n\n软件订阅需同时提交数据安全评估，说明数据存储位置、账号权限与退出时的数据导出方式。涉及个人信息处理的，必须由法务确认合同条款。\n\n## 合同与付款\n\n合同由法务审核后签署，禁止先付款后补合同。预付款比例原则上不超过合同金额的百分之三十。验收完成后，申请人上传验收记录，财务在五个工作日内安排付款。\n\n供应商交付延期超过一周时，采购负责人应启动沟通并记录影响。连续两次延期或交付质量不达标的供应商，暂停进入下一轮比价。\n\n## 验收与归档\n\n验收由申请人与使用方共同完成，核对数量、规格、许可证期限与发票信息。验收记录、合同、报价单与付款凭证统一归档到采购台账，保存期限不少于五年。`,
  ],
  [
    'demo-handbook-support',
    '客服话术',
    `# 客服话术\n\n## 首次响应\n\n收到客户咨询后，先在两分钟内确认收到，并说明预计回复时间。标准开场为：「您好，已收到您的问题，我先核对相关信息，预计十分钟内给您进一步答复。」\n\n回复时先复述客户诉求，确认理解一致，再给出结论和下一步动作。避免使用「应该」「可能」等不确定表述；无法立即确认时，明确说明需要核实的内容和时间点。\n\n## 退款与售后\n\n客户提出退款时，先确认订单号、购买时间和退款原因。符合七天无理由条件的，引导客户提交申请并告知退款到账时间。超过期限或已使用的服务，说明政策边界，并询问是否需要升级处理。\n\n遇到情绪激动的客户，先表达理解，不打断对方。重复关键事实并给出可执行的解决路径，必要时转交主管。不要在未确认政策前承诺退款金额。\n\n## 升级与交接\n\n以下情况必须升级：涉及资金安全、账号被盗、批量故障、监管投诉或客户明确要求主管介入。升级时填写交接摘要，包含客户信息、问题经过、已采取措施和期望结果。\n\n交接后由接手人继续跟进，原客服不再重复联系客户。每日下班前更新未结案工单状态，避免客户重复描述问题。`,
  ],
] as const;

async function writeExclusive(path: string, data: string | Buffer): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, data, {
    encoding: typeof data === 'string' ? 'utf8' : undefined,
    flag: 'wx',
  }).catch((e: unknown) => {
    if (!(e instanceof Error && 'code' in e && e.code === 'EEXIST')) throw e;
  });
}

export async function seedKnowledge(ctx: SeedContext): Promise<void> {
  const { db, businessId, log } = ctx,
    knowledgeDir = storageDir('KNOWLEDGE_DIR', './data/knowledge');
  const [[existingBase], [existingProfile]] = await Promise.all([
    db.select().from(knowledgeBases).where(eq(knowledgeBases.slug, KB.slug)).limit(1),
    db
      .select()
      .from(knowledgeModelProfiles)
      .where(
        and(
          eq(knowledgeModelProfiles.kind, 'embedding'),
          eq(knowledgeModelProfiles.name, PROFILE.name),
        ),
      )
      .limit(1),
  ]);
  if (
    existingBase &&
    (existingBase.name !== KB.name ||
      existingBase.description !== KB.description ||
      existingBase.ownerBusinessId !== businessId ||
      existingBase.embeddingProfileId !== existingProfile?.id)
  )
    throw new Error(`知识库「${KB.name}」已存在但不是演示数据，请先改名或清理`);
  if (
    existingProfile &&
    (existingProfile.model !== PROFILE.model || existingProfile.endpointUrl !== PROFILE.endpoint)
  )
    throw new Error(`模型端点「${PROFILE.name}」已存在但不是演示配置，请先改名或清理`);

  const base =
    existingBase ??
    (await db.transaction(async (tx: Transaction) => {
      const profile =
        existingProfile ??
        (await repo.knowledge.createModelProfile(tx, {
          kind: 'embedding',
          name: PROFILE.name,
          endpointUrl: PROFILE.endpoint,
          model: PROFILE.model,
          dimensions: 1024,
          secretsEncrypted: null,
          enabled: false,
        }));
      const serverName = `kb-${KB.slug}`;
      const [existingSrv] = await tx
        .select({ id: servers.id })
        .from(servers)
        .where(eq(servers.name, serverName))
        .limit(1);
      if (existingSrv)
        throw new Error(`知识库连接器「${KB.name}」已存在但知识库缺失，请先清理或重置开发库`);
      const [server] = await tx
        .insert(servers)
        .values({
          id: newId('server'),
          name: serverName,
          kind: 'knowledge',
          config: {},
          secretsEncrypted: null,
          ownerBusinessId: businessId,
        })
        .returning();
      if (!server) throw new Error('知识库 server 创建失败');
      const created = await repo.knowledge.createBase(tx, {
        ...KB,
        serverId: server.id,
        embeddingProfileId: profile.id,
        rerankProfileId: null,
        settings: SETTINGS,
        ownerBusinessId: businessId,
      });
      await tx
        .update(servers)
        .set({ config: { ...server.config, knowledgeBaseId: created.id } })
        .where(eq(servers.id, server.id));
      return created;
    }));
  if (!existingBase) log(`已创建知识库：${base.name}`);

  for (const [sourceId, title, markdown] of DOCUMENTS) {
    if (await repo.knowledge.findSourceDocument(db, base.id, 'manual', sourceId)) {
      log(`知识库文档已存在，跳过：${title}`);
      continue;
    }
    const data = Buffer.from(markdown, 'utf8'),
      hash = sha256Hex(data),
      metadata = { originalFilename: `${title}.md` },
      shared = { mimeType: 'text/markdown', sizeBytes: data.length, metadata };
    const doc = await repo.knowledge.createDocument(db, {
      ...shared,
      baseId: base.id,
      folderId: null,
      title,
      sourceType: 'manual',
      sourceId,
      sourceUrl: null,
      sourcePath: null,
    });
    const ver = await repo.knowledge.createVersion(db, {
      ...shared,
      documentId: doc.id,
      blobSha256: hash,
      markdownSha256: hash,
      originalFilename: metadata.originalFilename,
      sourceRevision: null,
      origin: 'source',
      parentVersionId: null,
      parseStatus: 'parsed',
      pageMap: [],
      images: [],
      embeddingProfileId: base.embeddingProfileId,
    });
    await Promise.all([
      writeExclusive(knowledgeBlobPath(knowledgeDir, ver.blobSha256), data),
      writeExclusive(knowledgeVersionMarkdownPath(knowledgeDir, doc.id, ver.id), markdown),
    ]);
    const blocks = markdownBlocks(markdown, (line, start = 0, end = start) => ({
      line,
      startOffset: start,
      endOffset: end,
    }));
    const chunks = chunkDocument(
      { markdown, blocks, images: [], pageMap: [] },
      { chunkSize: base.settings.chunkTokens, chunkOverlap: base.settings.chunkOverlap },
    ).map((c, ordinal) => ({
      ordinal,
      kind: 'text' as const,
      heading: c.heading || null,
      content: c.content,
      searchText: segmentForSearch(c.content),
      embedding: null,
      pageFrom: null,
      pageTo: null,
      locator: null,
      tokenCount: Math.ceil(c.content.length / 2),
    }));
    await repo.knowledge.insertChunks(db, {
      baseId: base.id,
      documentId: doc.id,
      versionId: ver.id,
      folderId: null,
      chunks,
    });
    if (!(await repo.knowledge.setCurrentVersion(db, doc.id, ver.id)))
      throw new Error(`知识库文档发布失败：${title}`);
    log(`知识库文档已就绪：${title}`);
  }
}
