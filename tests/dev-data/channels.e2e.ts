import { test } from '@e2e-dev/web';
import type {
  ChannelDetail,
  ChannelListItem,
  ChannelMessage,
} from '../../packages/shared/src/channels.js';
import {
  type AgentSummary,
  apiClient,
  createVerifier,
  DATASET_ID,
  datasetPath,
  enc,
  failer,
  nowIso,
  originOf,
  ownBy,
  readManifest,
  requireAdminSession,
  requireOrigin,
  writeManifest,
} from './lib.js';

const CHANNEL_NAME = '【青禾演示】采购与售后协作';
const CHANNEL_DESCRIPTION = `DEV-DATA ${DATASET_ID} · 采购与售后协作 v1；由 tests/dev-data/channels.e2e.ts 生成，请勿手工改名`;
const AGENT_SLUGS = [`${DATASET_ID}-main`, `${DATASET_ID}-supplier-analyst`];
const MESSAGES = [
  ['welcome', `DEV-DATA ${DATASET_ID} · 采购与售后协作频道已建立，本周交付与售后进展在这里同步。`],
  [
    'purchase',
    `DEV-DATA ${DATASET_ID} · 采购单 QH-PO-2026-001 已完成验收，交期与抽检比例按合同执行。`,
  ],
  ['aftersales', `DEV-DATA ${DATASET_ID} · 售后反馈已归档，等待供应商确认换货方案。`],
] as const;

const emptyManifest = (origin: string) => ({
  datasetId: DATASET_ID,
  version: 1 as const,
  origin: origin as string | null,
  actor: null as { businessId: string; username: string } | null,
  channel: null as { id: string; name: string } | null,
  members: [] as string[],
  agents: [] as Array<{ id: string; name: string }>,
  messages: [] as Array<{ key: string; clientMessageId: string; id: string; seq: number }>,
  gaps: [] as string[],
  updatedAt: nowIso(),
});
type ChannelsManifest = ReturnType<typeof emptyManifest>;
const failCh = failer('');

test('channels dataset build: fixed channel, dataset members, expert bindings, idempotent messages', {
  session: 'admin',
  timeout: 5 * 60_000,
}, async ({ app, browser }) => {
  test.skip(process.env.E2E_DEV_DATA !== '1', '专用数据构建：设置 E2E_DEV_DATA=1 才运行');
  test.skip(process.env.E2E_DEV_DATA_VERIFY === '1', 'E2E_DEV_DATA_VERIFY=1 只做只读验收');

  const origin = await requireOrigin(app, browser);
  const m = await readManifest<ChannelsManifest>('channels', emptyManifest(origin));
  if (m.datasetId !== DATASET_ID || m.origin !== origin)
    return failCh('channels manifest 身份或 origin 不一致');

  await app.open('/channels');
  const client = apiClient(browser);
  const me = await requireAdminSession(client);
  if (m.actor !== null && m.actor.businessId !== me.businessId)
    return failCh('channels manifest 主体与当前账户不一致');
  m.actor = { businessId: me.businessId, username: me.username };

  const channels = await client.pages<ChannelListItem>('/api/channels');
  let ch = ownBy(channels, m.channel?.id, 'name', CHANNEL_NAME, `频道 ${CHANNEL_NAME}`, failCh);
  if (ch) {
    if (ch.description !== CHANNEL_DESCRIPTION || ch.archivedAt !== null)
      return failCh('频道描述已改或已归档，未覆盖');
  } else {
    ch = await client.post<ChannelListItem>('/api/channels', {
      name: CHANNEL_NAME,
      description: CHANNEL_DESCRIPTION,
    });
    m.channel = { id: ch.id, name: ch.name };
    writeManifest('channels', m);
  }

  const [detail, accItems, summaries] = await Promise.all([
    client.get<ChannelDetail>(`/api/channels/${ch.id}`),
    client.items<{ businessId: string; status: string }>(
      `/api/accounts?q=${enc(DATASET_ID)}&limit=100&offset=0`,
    ),
    client.pages<AgentSummary>('/api/agents'),
  ]);
  const accounts = accItems.filter(
    (a) =>
      a.status === 'active' &&
      a.businessId.startsWith(DATASET_ID) &&
      a.businessId !== me.businessId,
  );
  if (accounts.length === 0) return failCh(`缺少 ${DATASET_ID} 可复用账户，先运行 assets 分片`);
  for (const acc of accounts.slice(0, 2))
    if (!detail.members.some((x) => x.businessId === acc.businessId))
      await client.post(`/api/channels/${ch.id}/members`, {
        businessId: acc.businessId,
        role: 'member',
      });

  const agents = AGENT_SLUGS.flatMap((slug) =>
    summaries.filter((a) => a.enabled && a.slug === slug),
  ).slice(0, 2);
  if (agents.length === 0) return failCh(`缺少 ${DATASET_ID} 可绑定专家，先运行 business 分片`);
  for (const agent of agents) {
    const b = detail.agentBindings.find((item) => item.agentId === agent.id);
    if (b) {
      if (b.status !== 'active' || b.autoWakeOnAll)
        return failCh(`专家 ${agent.name} 的频道绑定已偏离数据集定义`);
    } else
      await client.post(`/api/channels/${ch.id}/agents`, {
        agentId: agent.id,
        autoWakeOnAll: false,
      });
  }

  m.messages = [];
  for (const [key, body] of MESSAGES) {
    const clientMessageId = `${DATASET_ID}:channels:${key}`;
    const p = await client.post<ChannelMessage>(`/api/channels/${ch.id}/messages`, {
      body,
      clientMessageId,
    });
    if (
      p.kind !== 'human' ||
      p.clientMessageId !== clientMessageId ||
      p.body !== body ||
      p.authorBusinessId !== me.businessId
    )
      return failCh(`频道消息 ${key} 写入结果已偏离数据集定义`);
    m.messages.push({ key, clientMessageId, id: p.id, seq: p.seq });
  }

  const current = await client.get<ChannelDetail>(`/api/channels/${ch.id}`);
  m.members = current.members.map((x) => x.businessId);
  m.agents = agents.map((a) => ({ id: a.id, name: a.name }));
  m.gaps = [
    'kind=system 消息没有公共写入入口，只由真实 run 生命周期（忙碌提示、唤醒失败、运行收尾）产生；本分片不发模型请求，未生成 system 消息。',
    'agent 回复需要 @ 唤醒真实 run，会消耗模型与 worker；本分片未触发。',
    'runs、审批、questions、outputs 都依附于真实 run；本分片没有 run，不伪造这些状态。',
  ];
  m.updatedAt = nowIso();
  writeManifest('channels', m);
});

test('channels dataset verify: read-only checks for channel, members, bindings, messages, unread', {
  session: 'admin',
  timeout: 3 * 60_000,
}, async ({ app, browser }) => {
  test.skip(
    process.env.E2E_DEV_DATA_VERIFY !== '1',
    '专用数据验收：设置 E2E_DEV_DATA_VERIFY=1 才运行',
  );

  const m = await readManifest<ChannelsManifest | null>('channels', null);
  if (!m) return failCh(`缺少 ${datasetPath('channels')}；先运行构建`);
  const { check: c, failIfAny } = createVerifier('频道数据验收失败');
  c(
    m.datasetId === DATASET_ID && m.origin !== null && originOf(app.baseUrl) === m.origin,
    'manifest datasetId 或 origin 不一致',
  );
  if (!m.channel || m.actor?.businessId === undefined)
    return failCh('channels manifest 缺少频道或主体 ID');
  const actorId = m.actor.businessId;

  await app.open('/channels');
  const client = apiClient(browser);
  const [me, list, detail] = await Promise.all([
    client.get<{ authenticated: boolean; user?: { businessId: string } }>('/api/auth/me'),
    client.pages<ChannelListItem>('/api/channels'),
    client.get<ChannelDetail>(`/api/channels/${m.channel.id}`),
  ]);
  const item = list.find((x) => x.id === m.channel?.id);
  const activeBindings = detail.agentBindings.filter((b) => b.status === 'active');
  c(me.authenticated && me.user?.businessId === actorId, '管理员会话主体与 manifest 不一致');
  c(
    item !== undefined &&
      detail.name === CHANNEL_NAME &&
      detail.description === CHANNEL_DESCRIPTION,
    '频道列表、名称或描述异常',
  );
  c(
    detail.members.some((x) => x.businessId === actorId && x.role === 'owner'),
    '主体不是频道 owner',
  );
  c(activeBindings.length >= 1, '频道没有 active 的专家绑定');
  for (const id of m.members)
    c(
      detail.members.some((x) => x.businessId === id),
      `缺成员 ${id}`,
    );
  for (const a of m.agents)
    c(
      activeBindings.some((b) => b.agentId === a.id),
      `缺绑定专家 ${a.name}`,
    );

  const messages: ChannelMessage[] = [];
  for (let after = 0; ; ) {
    const page = await client.get<ChannelMessage[]>(
      `/api/channels/${m.channel.id}/messages?after=${after}&limit=200`,
    );
    messages.push(...page);
    const cursor = page.at(-1)?.seq;
    if (page.length < 200 || cursor === undefined) break;
    after = cursor;
  }
  const incSeq = messages.every((x, i) => i === 0 || x.seq > (messages[i - 1]?.seq ?? -1));
  c(messages.filter((x) => x.kind === 'human').length >= 2 && incSeq, '消息数量或 seq 顺序异常');
  for (const [key, body] of MESSAGES) {
    const cid = `${DATASET_ID}:channels:${key}`;
    const act = messages.find((x) => x.clientMessageId === cid);
    const rec = m.messages.find((e) => e.clientMessageId === cid);
    c(
      act?.kind === 'human' && act.body === body && act.authorBusinessId === actorId,
      `消息 ${key} 异常`,
    );
    c(
      rec !== undefined && act?.id === rec.id && act.seq === rec.seq,
      `manifest 消息 ${key} 不一致`,
    );
  }
  const last = messages.at(-1);
  c(last !== undefined, '频道没有消息');
  if (item && last) {
    const unread = messages.filter(
      (x) => x.seq > item.lastReadSeq && x.authorBusinessId !== actorId,
    ).length;
    c(
      item.lastMessage?.id === last.id &&
        item.lastMessage.seq === last.seq &&
        item.lastMessage.kind === last.kind,
      '列表末条消息与时间线不一致',
    );
    c(
      item.unreadCount === unread &&
        item.memberCount === detail.members.length &&
        item.agentCount === detail.agentBindings.length,
      '列表计数或未读数异常',
    );
  }
  const otherUnread = detail.members.some(
    (x) =>
      x.businessId !== actorId &&
      messages.some((msg) => msg.seq > x.lastReadSeq && msg.authorBusinessId !== x.businessId),
  );
  c(otherUnread, '频道未形成其他成员未读数据');
  failIfAny();
});
