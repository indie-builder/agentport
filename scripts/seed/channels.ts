import { channelMessages, channels, newId, repo } from '@agentport/db';
import { and, eq } from 'drizzle-orm';
import type { DemoCatalog, SeedContext } from './shared.js';

const SPECS = [
  [
    'delivery',
    '演示·产品交付协作',
    '产品、客服与合规共同跟进交付事项',
    ['analyst', 'support'],
    [
      ['human', '', '本周交付进度同步：订单查询接口已联调完成，前端筛选页预计周四提测。'],
      [
        'agent',
        'analyst',
        '已核对联调数据：用户与帖子两个查询返回结构正常；建议列表为空时给出明确提示，避免误判为加载失败。',
      ],
      ['system', 'analyst', '演示·系统：交付清单已更新，当前待办 3 项，其中 1 项等待排期。'],
      ['human', '', '风险：列表页在大数据量下首屏偏慢，需要前端本周给出分页或虚拟滚动方案。'],
      ['agent', 'support', '客服侧收到 2 个订单状态刷新相关咨询，已记录复现步骤并同步给前端。'],
      ['human', '', '交接：明天起由前端工程师跟进分页改造，产品分析师继续盯接口回归和指标变化。'],
      ['system', 'support', '演示·系统：本周交付评审已排期，请相关同事提前准备材料。'],
    ],
  ],
  [
    'support',
    '演示·客服值班',
    '客服日常交接与升级记录',
    ['support'],
    [
      ['human', '', '客服值班交接：昨晚有 3 个升级工单，其中 1 个仍在等待退款政策确认。'],
      [
        'agent',
        'support',
        '已整理升级工单摘要：退款政策咨询 1 个、登录异常 2 个；登录问题均已恢复并回访。',
      ],
      ['system', 'support', '演示·系统：今日值班已开始，升级阈值保持不变。'],
      ['human', '', '退款政策那个工单请合规审查员确认例外条款，确认前不要向客户承诺处理时效。'],
      ['agent', 'support', '收到，已在工单备注标记待合规确认，并向客户说明会尽快回复。'],
      ['human', '', '交接：下午由客服主管继续跟进，登录异常的两位客户需要再次回访。'],
      ['system', 'support', '演示·系统：值班交接完成，未处理工单 1 个。'],
    ],
  ],
] as const;

export async function seedChannels(ctx: SeedContext, catalog: DemoCatalog): Promise<void> {
  const { db, businessId, now } = ctx,
    agents = catalog.agents;
  if (!agents) throw new Error('seedChannels: catalog.agents 缺失');

  let created = 0,
    reused = 0;
  const result = {} as Record<(typeof SPECS)[number][0], { id: string; name: string }>;

  for (const [key, name, description, agentKeys, messages] of SPECS) {
    const [existing] = await db
      .select({ id: channels.id, name: channels.name, description: channels.description })
      .from(channels)
      .where(and(eq(channels.name, name), eq(channels.createdBy, businessId)))
      .limit(1);
    if (existing && existing.description !== description)
      throw new Error(`频道「${name}」已存在但不是演示数据，请先改名或清理`);
    if (existing) {
      reused += 1;
      result[key] = { id: existing.id, name: existing.name };
      continue;
    }

    const ch = await repo.channels.createChannel(db, {
      id: newId('channel'),
      name,
      description,
      createdBy: businessId,
    });
    created += 1;
    for (const ak of agentKeys) {
      const bind = await repo.channels.addAgentBinding(db, { businessId }, ch.id, {
        agentId: agents[ak].id,
        autoWakeOnAll: false,
      });
      if (bind.kind !== 'ok' && bind.kind !== 'conflict')
        throw new Error(`频道「${name}」绑定智能体失败：${bind.kind}`);
    }

    const base = now.getTime() - messages.length * 6 * 60_000;
    const at = (i: number) => new Date(base + i * 6 * 60_000);
    const setTime = (id: string, i: number) =>
      db
        .update(channelMessages)
        .set({ createdAt: at(i) })
        .where(eq(channelMessages.id, id));
    for (const [idx, [kind, ak, body]] of messages.entries()) {
      const clientMessageId = `demo-${key}-${idx + 1}`;
      if (kind === 'human') {
        const p = await repo.channels.postMessage(db, { businessId }, ch.id, {
          id: newId('channelMessage'),
          body,
          clientMessageId,
        });
        if (p.kind !== 'ok') throw new Error(`频道「${name}」写入人工消息失败：${p.kind}`);
        if (!p.duplicate) await setTime(p.message.id, idx);
      } else if (kind === 'agent') {
        await db
          .insert(channelMessages)
          .values({
            id: newId('channelMessage'),
            channelId: ch.id,
            kind: 'agent',
            agentId: agents[ak].id,
            body,
            clientMessageId,
            createdAt: at(idx),
          })
          .onConflictDoNothing();
      } else {
        const [dup] = await db
          .select({ id: channelMessages.id })
          .from(channelMessages)
          .where(
            and(
              eq(channelMessages.channelId, ch.id),
              eq(channelMessages.kind, 'system'),
              eq(channelMessages.body, body),
            ),
          )
          .limit(1);
        if (!dup) {
          const p = await repo.channels.postSystemMessage(db, {
            channelId: ch.id,
            agentId: agents[ak].id,
            body,
          });
          if (p) await setTime(p.id, idx);
        }
      }
    }
    result[key] = { id: ch.id, name: ch.name };
  }
  catalog.channels = result;
  ctx.log(`频道：新建 ${created} / 复用 ${reused}`);
}
