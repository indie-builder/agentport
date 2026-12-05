import { test } from '@e2e-dev/web';

import type { AgentSummary } from '../../packages/shared/src/agent.js';
import type { ChannelDetail, ChannelListItem, ChannelMessage } from '../../packages/shared/src/channels.js';
import {
  api,
  apiAllPages,
  DATASET_ID,
  datasetPath,
  enc,
  must,
  readManifest,
  writeManifest,
} from '../support/business-dataset.js';
import { resolveOwnership } from '../support/dataset-ownership.js';

const CHANNEL_NAME = '【青禾演示】采购与售后协作';
const CHANNEL_DESC = `DEV-DATA ${DATASET_ID} · 采购与售后协作 v1；由 tests/dev-data/channels.e2e.ts 生成，请勿手工改名`;
const AGENT_SLUGS = [`${DATASET_ID}-main`, `${DATASET_ID}-supplier-analyst`];
const MESSAGES: readonly [string, string][] = [
  ['welcome', `DEV-DATA ${DATASET_ID} · 采购与售后协作频道已建立，本周交付与售后进展在这里同步。`],
  ['purchase', `DEV-DATA ${DATASET_ID} · 采购单 QH-PO-2026-001 已完成验收，交期与抽检比例按合同执行。`],
  ['aftersales', `DEV-DATA ${DATASET_ID} · 售后反馈已归档，等待供应商确认换货方案。`],
];

type ChannelsManifest = {
  datasetId: string;
  version: 1;
  origin: string | null;
  actor: { businessId: string; username: string } | null;
  channel: { id: string; name: string } | null;
  members: string[];
  agents: { id: string; name: string }[];
  messages: { key: string; clientMessageId: string; id: string; seq: number }[];
  gaps: string[];
  updatedAt: string;
};

const emptyManifest = (origin: string): ChannelsManifest => ({
  datasetId: DATASET_ID,
  version: 1,
  origin,
  actor: null,
  channel: null,
  members: [],
  agents: [],
  messages: [],
  gaps: [],
  updatedAt: new Date().toISOString(),
});

test(
  'channels dataset build: fixed channel, dataset members, expert bindings, idempotent messages',
  {
    session: 'admin',
    timeout: 5 * 60_000,
  },
  async ({ app, browser }) => {
    test.skip(process.env.E2E_DEV_DATA !== '1', '专用数据构建：设置 E2E_DEV_DATA=1 才运行');
    test.skip(process.env.E2E_DEV_DATA_VERIFY === '1', 'E2E_DEV_DATA_VERIFY=1 只做只读验收');

    const origin = new URL(must(app.baseUrl, 'E2E 实例地址缺失')).origin;
    const manifest = await readManifest<ChannelsManifest>('channels', emptyManifest(origin));
    if (manifest.datasetId !== DATASET_ID || manifest.origin !== origin) {
      throw new Error('channels manifest 身份或 origin 不一致');
    }

    await app.open('/channels');
    const me = await api<{ authenticated: boolean; user?: { businessId: string; username: string } }>(
      browser,
      '/api/auth/me',
    );
    if (!me.authenticated || !me.user) throw new Error('E2E 管理员会话未生效');
    if (manifest.actor && manifest.actor.businessId !== me.user.businessId) {
      throw new Error('channels manifest 主体与当前账户不一致');
    }
    const actorId = me.user.businessId;
    manifest.actor = { businessId: actorId, username: me.user.username };

    const list = await apiAllPages<ChannelListItem>(browser, '/api/channels');
    const decision = resolveOwnership({
      dataset: DATASET_ID,
      label: `频道 ${CHANNEL_NAME}`,
      hasRecord: manifest.channel !== null,
      owned: manifest.channel ? list.find((x) => x.id === manifest.channel?.id) : undefined,
      named: list.find((x) => x.name === CHANNEL_NAME),
      expectedName: CHANNEL_NAME,
      nameOf: (x) => x.name,
    });
    if (decision.kind === 'conflict') throw new Error(decision.message);

    let channelId: string;
    if (decision.kind === 'reuse') {
      if (decision.entity.description !== CHANNEL_DESC) throw new Error('频道描述已被修改，未覆盖');
      if (decision.entity.archivedAt !== null) throw new Error('频道已归档，未复用');
      channelId = decision.entity.id;
    } else {
      const created = await api<{ id: string; name: string }>(browser, '/api/channels', {
        method: 'POST',
        body: { name: CHANNEL_NAME, description: CHANNEL_DESC },
      });
      channelId = created.id;
      manifest.channel = created;
      writeManifest('channels', manifest);
    }

    const detail = await api<ChannelDetail>(browser, `/api/channels/${channelId}`);
    const accounts = (
      await api<{ items: { businessId: string; status: string }[] }>(
        browser,
        `/api/accounts?q=${enc(DATASET_ID)}&limit=100&offset=0`,
      )
    ).items.filter((a) => a.status === 'active' && a.businessId.startsWith(DATASET_ID) && a.businessId !== actorId);
    if (!accounts.length) throw new Error(`缺少 ${DATASET_ID} 可复用账户，先运行 assets 分片`);
    for (const a of accounts.slice(0, 2)) {
      if (!detail.members.some((m) => m.businessId === a.businessId)) {
        await api(browser, `/api/channels/${channelId}/members`, {
          method: 'POST',
          body: { businessId: a.businessId, role: 'member' },
        });
      }
    }

    const summaries = await apiAllPages<AgentSummary>(browser, '/api/agents');
    const agents = AGENT_SLUGS.flatMap((slug) => summaries.filter((a) => a.enabled && a.slug === slug)).slice(0, 2);
    if (!agents.length) throw new Error(`缺少 ${DATASET_ID} 可绑定专家，先运行 business 分片`);
    for (const a of agents) {
      const b = detail.agentBindings.find((x) => x.agentId === a.id);
      if (b) {
        if (b.status !== 'active' || b.autoWakeOnAll) throw new Error(`专家 ${a.name} 的频道绑定已偏离数据集定义`);
      } else {
        await api(browser, `/api/channels/${channelId}/agents`, {
          method: 'POST',
          body: { agentId: a.id, autoWakeOnAll: false },
        });
      }
    }

    const messages: ChannelsManifest['messages'] = [];
    for (const [key, body] of MESSAGES) {
      const clientMessageId = `${DATASET_ID}:channels:${key}`;
      const posted = await api<ChannelMessage>(browser, `/api/channels/${channelId}/messages`, {
        method: 'POST',
        body: { body, clientMessageId },
      });
      if (
        posted.kind !== 'human' ||
        posted.clientMessageId !== clientMessageId ||
        posted.body !== body ||
        posted.authorBusinessId !== actorId
      ) {
        throw new Error(`频道消息 ${key} 写入结果已偏离数据集定义`);
      }
      messages.push({ key, clientMessageId, id: posted.id, seq: posted.seq });
    }

    const current = await api<ChannelDetail>(browser, `/api/channels/${channelId}`);
    manifest.members = current.members.map((m) => m.businessId);
    manifest.agents = agents.map((a) => ({ id: a.id, name: a.name }));
    manifest.messages = messages;
    manifest.gaps = [
      'kind=system 消息仅由真实 run 生命周期产生；本分片未触发 run。',
      'agent 回复需 @ 唤醒真实 run；本分片未触发。',
      'runs、审批、questions、outputs 依附真实 run；本分片不伪造。',
    ];
    manifest.updatedAt = new Date().toISOString();
    writeManifest('channels', manifest);
  },
);

test(
  'channels dataset verify: read-only checks for channel, members, bindings, messages, unread',
  {
    session: 'admin',
    timeout: 3 * 60_000,
  },
  async ({ app, browser }) => {
    test.skip(process.env.E2E_DEV_DATA_VERIFY !== '1', '专用数据验收：设置 E2E_DEV_DATA_VERIFY=1 才运行');
    const m = must(
      await readManifest<ChannelsManifest | null>('channels', null),
      `缺少 ${datasetPath('channels')}；先运行构建`,
    );
    const ch = must(m.channel, 'channels manifest 缺少频道 ID');
    const actorId = must(m.actor?.businessId, 'channels manifest 缺少主体 businessId');
    const problems: string[] = [];
    const chk = (ok: unknown, msg: string) => {
      if (!ok) problems.push(msg);
    };

    chk(m.datasetId === DATASET_ID, `manifest datasetId 不是 ${DATASET_ID}`);
    chk(m.origin && app.baseUrl && new URL(app.baseUrl).origin === m.origin, `manifest origin 不一致：${m.origin}`);
    await app.open('/channels');
    const me = await api<{ authenticated: boolean; user?: { businessId: string } }>(browser, '/api/auth/me');
    chk(me.authenticated && me.user?.businessId === actorId, '管理员会话主体与 manifest 不一致');

    const list = await apiAllPages<ChannelListItem>(browser, '/api/channels');
    const item = list.find((c) => c.id === ch.id);
    chk(item !== undefined, '频道不在当前账户的频道列表中');
    const detail = await api<ChannelDetail>(browser, `/api/channels/${ch.id}`);
    chk(detail.name === CHANNEL_NAME, `频道名称已被改为 ${detail.name}`);
    chk(detail.description === CHANNEL_DESC, `频道描述已被改为 ${String(detail.description)}`);
    chk(
      detail.members.some((x) => x.businessId === actorId && x.role === 'owner'),
      '数据集主体不是频道 owner',
    );
    for (const bid of m.members)
      chk(
        detail.members.some((x) => x.businessId === bid),
        `成员 ${bid} 已不在频道内`,
      );
    const activeBindings = detail.agentBindings.filter((b) => b.status === 'active');
    chk(activeBindings.length >= 1, '频道没有 active 的专家绑定');
    for (const a of m.agents)
      chk(
        activeBindings.some((b) => b.agentId === a.id),
        `专家 ${a.name} 已不在频道绑定中`,
      );

    const msgs: ChannelMessage[] = [];
    for (let after = 0; ;) {
      const page = await api<ChannelMessage[]>(browser, `/api/channels/${ch.id}/messages?after=${after}&limit=200`);
      msgs.push(...page);
      const lastSeq = page.at(-1)?.seq;
      if (page.length < 200 || lastSeq === undefined) break;
      after = lastSeq;
    }
    chk(msgs.filter((x) => x.kind === 'human').length >= 2, 'human 消息不足 2 条');
    chk(
      msgs.every((x, i) => i === 0 || x.seq > (msgs[i - 1]?.seq ?? -1)),
      '消息 seq 不是严格递增',
    );
    for (const [key, body] of MESSAGES) {
      const cid = `${DATASET_ID}:channels:${key}`;
      const act = msgs.find((x) => x.clientMessageId === cid);
      const rec = m.messages.find((x) => x.clientMessageId === cid);
      chk(
        act?.kind === 'human' && act.body === body && act.authorBusinessId === actorId,
        `固定消息 ${key} 缺失或不一致`,
      );
      chk(rec && act?.id === rec.id && act.seq === rec.seq, `manifest 消息 ${key} 与时间线不一致`);
    }
    const last = msgs.at(-1);
    chk(last !== undefined, '频道没有消息');
    if (item && last) {
      chk(
        item.lastMessage?.id === last.id && item.lastMessage.seq === last.seq && item.lastMessage.kind === last.kind,
        '列表末条消息与时间线不一致',
      );
      const expectedUnread = msgs.filter((x) => x.seq > item.lastReadSeq && x.authorBusinessId !== actorId).length;
      chk(item.unreadCount === expectedUnread, `未读数 ${item.unreadCount} 与计算值 ${expectedUnread} 不一致`);
      chk(
        item.memberCount === detail.members.length && item.agentCount === detail.agentBindings.length,
        '列表计数与详情不一致',
      );
    }
    chk(
      detail.members.some(
        (mem) =>
          mem.businessId !== actorId &&
          msgs.some((x) => x.seq > mem.lastReadSeq && x.authorBusinessId !== mem.businessId),
      ),
      '没有其他成员存在未读消息',
    );
    if (problems.length) throw new Error(`频道数据验收失败：\n- ${[...new Set(problems)].join('\n- ')}`);
  },
);
