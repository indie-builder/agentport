import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  encryptSecrets,
  prepareOutputDraft,
  publishOutputSnapshot,
  readOutputFile,
  sha256Hex,
} from '@agentport/core';
import { agentRuns, conversations, messages, newId, repo, type Transaction } from '@agentport/db';
import { and, asc, eq } from 'drizzle-orm';
import { type DemoCatalog, randomToken, type SeedContext, storageDir } from './shared.js';

const SLOT = { review: 'succeeded', incident: 'failed' } as const;
const REPORT_PATH = '报告.md';
const REPORT_MD = `# 第三季度经营复盘\n\n## 结论摘要\n\n本季度整体收入环比增长 12.4%，订单量增长 8.1%，增长主要来自华东与华南区域的复购。退款率从 2.6% 降至 1.9%，但华北区域新客转化仍低于目标。\n\n## 关键指标\n\n| 指标 | 上季度 | 本季度 | 变化 |\n| --- | --- | --- | --- |\n| 收入 | 1,286,000 | 1,446,000 | +12.4% |\n| 订单量 | 4,180 | 4,520 | +8.1% |\n| 退款率 | 2.6% | 1.9% | -0.7pp |\n| 客单价 | 307.7 | 319.9 | +4.0% |\n\n## 风险与建议\n\n1. 华北区域新客转化率连续两个季度低于 20%，建议补充本地化素材并复盘投放渠道。\n2. 退款原因中「物流延迟」占比上升，需要与履约团队约定异常订单的主动通知机制。\n3. 高价值客户复购集中在少数品类，建议在下季度增加组合优惠，扩大复购品类覆盖。`;
const DATA_CSV =
  '区域,订单数,收入,退款率\n华东,1480,486000,1.6%\n华南,1260,412000,1.8%\n华北,980,298000,2.4%\n西南,800,250000,1.9%\n合计,4520,1446000,1.9%\n';

async function publishReviewOutputs(
  ctx: SeedContext,
  slug: string,
  conversationId: string,
  runId: string,
  userMessageId: string,
  afterMessageId: string,
) {
  const root = storageDir('WORKSPACES_DIR', './data/workspaces');
  await mkdir(root, { recursive: true });
  const draft = await prepareOutputDraft({ root, slug, conversationId, runId });
  await Promise.all([
    Bun.write(join(draft, REPORT_PATH), Buffer.from(REPORT_MD, 'utf8')),
    Bun.write(join(draft, '数据.csv'), Buffer.from(DATA_CSV, 'utf8')),
  ]);
  await publishOutputSnapshot({
    root,
    slug,
    conversationId,
    runId,
    status: 'succeeded',
    userMessageId,
    afterMessageId,
  });

  const secretKey = process.env.APP_SECRET_KEY;
  if (!secretKey) throw new Error('APP_SECRET_KEY 未配置，无法创建成果分享');
  const existing = await repo.outputShares.findByTriple(ctx.db, conversationId, runId, REPORT_PATH);
  if (existing) return ctx.log(`成果分享已就绪：/s/${existing.id}`);
  const published = await readOutputFile({ root, slug, conversationId, runId, path: REPORT_PATH }),
    token = randomToken();
  const share = await repo.outputShares.create(ctx.db, {
    conversationId,
    runId,
    path: REPORT_PATH,
    sha256: sha256Hex(published.data),
    tokenHash: sha256Hex(token),
    tokenEncrypted: await encryptSecrets({ token }, secretKey),
  });
  ctx.log(`成果分享已就绪：/s/${share.id}`);
}

export async function seedActivity(ctx: SeedContext, catalog: DemoCatalog): Promise<void> {
  const { db, businessId, now, log } = ctx;
  const { analyst, engineer, support } = catalog.agents ?? {};
  if (!analyst || !engineer || !support)
    throw new Error('seedActivity: catalog.agents 缺少 analyst/engineer/support');

  const specs = [
    [
      'review',
      '演示·季度运营复盘',
      analyst,
      120,
      95_000,
      4,
      '0.0842',
      4200,
      1150,
      null,
      [
        ['user', 2_000, '请分析上季度各区域销售数据，给出经营复盘和下一步建议。'],
        [
          'assistant',
          18_000,
          '已汇总四个区域的订单、收入与退款率。华东和华南贡献了主要增量，华北新客转化偏低。我正在把结论和风险整理成复盘报告。',
        ],
        ['user', 45_000, '重点补充退款率和履约风险，并给出一份可直接分享的报告。'],
        [
          'assistant',
          70_000,
          '报告已生成：本季度收入环比增长 12.4%，退款率降至 1.9%。主要风险是华北新客转化和物流延迟，建议补充本地化素材并建立异常订单主动通知。',
        ],
      ],
    ],
    [
      'incident',
      '演示·线上故障复盘',
      engineer,
      45,
      38_000,
      2,
      '0.0120',
      1800,
      260,
      '工具调用连续失败：无法读取生产环境日志，运行已终止（演示失败）',
      [
        ['user', 3_000, '支付回调延迟告警刚触发，请排查最近一小时的服务日志并给出根因判断。'],
        [
          'assistant',
          30_000,
          '排查中断：当前环境无法访问生产日志服务，已连续重试工具调用但均失败。请检查日志网关连通性后重新发起排查。',
        ],
      ],
    ],
    [
      'planning',
      '演示·下季度规划',
      support,
      20,
      22_000,
      2,
      '0.0086',
      1200,
      480,
      null,
      [
        ['user', 4_000, '根据最近两周的工单量，规划下季度客服排班并说明高峰时段的人手安排。'],
        [
          'assistant',
          18_000,
          '工单高峰集中在工作日上午十点至十二点和下午三点至五点。建议高峰时段增加两名在线客服，晚间保留一名值班人员处理升级工单，并在周一预留机动人手。',
        ],
      ],
    ],
  ] as const;

  const runs: NonNullable<DemoCatalog['runs']> = {};
  for (const [
    key,
    title,
    agent,
    minsAgo,
    latencyMs,
    turns,
    costUsd,
    inputTokens,
    outputTokens,
    error,
    msgs,
  ] of specs) {
    const [existing] = await db
      .select({ id: conversations.id })
      .from(conversations)
      .where(and(eq(conversations.title, title), eq(conversations.createdBy, businessId)))
      .limit(1);
    if (existing) {
      const convMsgs = await db
        .select({ role: messages.role, content: messages.content, runId: messages.runId })
        .from(messages)
        .where(eq(messages.conversationId, existing.id))
        .orderBy(asc(messages.createdAt));
      const seedMsg = convMsgs.find(
        (m) => m.role === 'user' && repo.chat.messageText(m.content) === msgs[0][2],
      );
      const [run] = seedMsg?.runId
        ? await db
            .select({ id: agentRuns.id })
            .from(agentRuns)
            .where(eq(agentRuns.id, seedMsg.runId))
            .limit(1)
        : [];
      if (!run) {
        log(`种子运行已不存在，跳过：${title}`);
        continue;
      }
      if (key !== 'planning') runs[SLOT[key]] = { conversationId: existing.id, runId: run.id };
      log(`演示会话已存在，跳过：${title}`);
      continue;
    }

    const conversationId = newId('conversation'),
      runId = newId('run'),
      runStartedAt = new Date(now.getTime() - minsAgo * 60_000);
    const messageRows = msgs.map(([role, offsetMs, text]) => ({
      id: newId('message'),
      conversationId,
      role,
      content: { type: 'text', text },
      ...(role === 'user' ? { senderBusinessId: businessId } : { uiFormat: 'markdown' as const }),
      runId,
      createdAt: new Date(runStartedAt.getTime() + offsetMs),
    }));

    await db.transaction(async (tx: Transaction) => {
      await repo.chat.createConversation(tx, {
        id: conversationId,
        agentId: agent.id,
        title,
        subject: { kind: 'user', businessId },
      });
      await tx.insert(agentRuns).values({
        id: runId,
        conversationId,
        agentId: agent.id,
        status: error ? 'failed' : 'succeeded',
        trigger: 'chat',
        subjectKind: 'user',
        initiatedBy: businessId,
        createdAt: runStartedAt,
        startedAt: runStartedAt,
        endedAt: new Date(runStartedAt.getTime() + latencyMs),
        latencyMs,
        turns,
        costUsd,
        inputTokens,
        outputTokens,
        error,
        errorKind: error ? 'agent' : null,
      });
      await repo.chat.insertMessages(tx, messageRows);
    });

    if (key === 'review') {
      const userMsg = messageRows.find((m) => m.role === 'user'),
        lastAssistant = messageRows.findLast((m) => m.role === 'assistant');
      if (!userMsg || !lastAssistant) throw new Error('seedActivity: 复盘会话缺少用户或助手消息');
      await publishReviewOutputs(
        ctx,
        agent.slug,
        conversationId,
        runId,
        userMsg.id,
        lastAssistant.id,
      );
    }
    if (key !== 'planning') runs[SLOT[key]] = { conversationId, runId };
    log(`已创建演示会话：${title}`);
  }
  catalog.runs = runs;
}
