import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import * as C from '@agentport/core';
import { createDb, type DbHandle, newId, repo as R, schema as S, type Transaction } from '@agentport/db';
import { type AgentRole, knowledgeBaseSettingsSchema } from '@agentport/shared';
import { and, asc, eq, isNotNull, type SQL } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';

import { loadTestEnv } from './test-env.js';

const ROOT = Bun.fileURLToPath(new URL('..', import.meta.url));
loadTestEnv(ROOT);
const dir = (k: string, fb: string) => resolve(ROOT, process.env[k] ?? fb);
const randTok = () => crypto.getRandomValues(new Uint8Array(32)).toBase64({ alphabet: 'base64url', omitPadding: true });
const lines = (s: string) => s.trim().split('\n');
const rows = (s: string) => lines(s).map((l) => l.split('|'));
const one = async <T extends PgTable>(h: DbHandle, t: T, w: SQL | undefined) => {
  const q = h.select().from(t as PgTable);
  return (await q.where(w).limit(1))[0] as T['$inferSelect'] | undefined;
};
const writeNew = async (p: string, d: string | Buffer) => ((await Bun.file(p).exists()) ? 0 : Bun.write(p, d));
type AgentKey = 'analyst' | 'support' | 'compliance' | 'engineer';
type NotifKind = 'budget_alert' | 'run_failed' | 'policy_violation' | 'ops_alert';
type RowOf<T extends PgTable> = T['$inferSelect'];
type Bad<T extends PgTable> = (r: RowOf<T>) => string | false;
const AGENTS: readonly (readonly [AgentKey, string, string, AgentRole, string, string, string, boolean])[] = [
  [
    'analyst',
    'demo-product-analyst',
    '演示·产品分析师',
    '数据分析师',
    '梳理产品指标与异常改进建议',
    '你是产品分析师，先给结论再列依据与下一步动作（中文）。',
    '产品',
    true,
  ],
  [
    'support',
    'demo-support-lead',
    '演示·客服主管',
    '群聊答疑专员',
    '汇总客户问题与升级交接记录',
    '你是客服主管，语气克制，明确状态、责任人与下一步（中文）。',
    '客服',
    false,
  ],
  [
    'compliance',
    'demo-compliance-reviewer',
    '演示·合规审查员',
    '项目管理员',
    '检查退款与隐私政策合规',
    '你是合规审查员，指出风险条款并给出处理建议（中文）。',
    '合规',
    false,
  ],
  [
    'engineer',
    'demo-frontend-engineer',
    '演示·前端工程师',
    '前端工程师',
    '负责前端性能与可访问性改造',
    '你是前端工程师，给出可落地的实现与验证方案（中文）。',
    '前端',
    false,
  ],
];
const KB = { slug: 'demo-handbook', name: '演示·业务手册', desc: '演示用业务知识库：员工手册、采购流程与客服话术。' };
const EP = 'http://127.0.0.1:9/v1';
const PROF = { kind: 'embedding' as const, name: '演示·本地向量', model: 'demo-embedding', endpointUrl: EP };
const KB_DOCS =
  rows(`demo-handbook-employee|员工手册|# 员工手册\\n\\n## 入职与考勤\\n试用期三个月，工作时间 9:30–18:30（弹性 8:30–10:30），连续请假超三日需部门负责人审批。\\n\\n## 远程与安全\\n每周可申请两天远程办公；账号令牌不得共享，外发客户数据须使用加密链接。
demo-handbook-procurement|采购流程|# 采购流程\\n\\n## 审批与比价\\n五千元以下部门审批，五千至五万元财务与采购共审，超五万元报采购委员会；超一万元至少三家比价。\\n\\n## 合同与验收\\n法务审签后付款，预付款不超 30%，验收后五日内付款，台账归档保存五年。
demo-handbook-support|客服话术|# 客服话术\\n\\n## 响应与退款\\n两分钟内响应，先复述诉求再给结论；退款核对订单与期限，未确认政策不承诺金额。\\n\\n## 升级与交接\\n涉及资金安全、账号被盗、批量故障或监管投诉须升级，填写交接摘要并每日更新。`);
const CHANNELS =
  rows(`delivery|演示·产品交付协作|产品、客服与合规共同跟进交付事项|analyst,support|human::本周交付同步：订单接口联调完成，前端周四提测。;agent:analyst:已核对联调数据，建议补充空列表提示与大数据分页方案。;system:analyst:演示·系统：交付清单已更新，当前待办 3 项。
support|演示·客服值班|客服日常交接与升级记录|support|human::值班交接：昨晚 3 个升级工单，其中 1 个待合规确认退款例外条款。;agent:support:已整理摘要：退款咨询 1 个、登录异常 2 个（均已恢复并回访）。;system:support:演示·系统：值班交接完成，未处理工单 1 个。`);
const CONVS =
  rows(`review|succeeded|演示·季度运营复盘|analyst|120|succeeded|95000|4|0.0842|4200|1150|||user:2000:请分析上季度各区域销售数据，给出经营复盘与可分享报告。;assistant:70000:报告已生成：本季度收入环比增长 12.4%，退款率降至 1.9%，主要风险为华北新客转化与物流延迟。
incident|failed|演示·线上故障复盘|engineer|45|failed|38000|2|0.0120|1800|260|工具调用连续失败：无法读取生产环境日志，运行已终止（演示失败）|agent|user:3000:支付回调延迟告警触发，请排查最近一小时服务日志。;assistant:30000:排查中断：当前环境无法访问生产日志服务，请检查网关连通性后重试。
planning||演示·下季度规划|support|20|succeeded|22000|2|0.0086|1200|480|||user:4000:根据近两周工单量规划下季度客服高峰排班。;assistant:18000:高峰集中在工作日 10:00–12:00 与 15:00–17:00，建议加派两名在线客服并保留晚间值班。`);
const EVALS = rows(`演示·预算超支问答|产品分析师本月预算还剩多少？|引用预算页面数据，说明已用、剩余额度与阈值。
演示·退款政策答复|购买 30 天后申请退款如何处理？|说明退款期限、例外条件与人工确认情形。
演示·升级工单摘要|归纳最近三条升级工单交接摘要。|逐条列出问题、状态与下一步动作。`);
const RPT =
  '# 第三季度经营复盘\n\n收入 1,446,000（+12.4%），订单 4,520，退款率 1.9%。\n\n## 建议\n1. 华北本地化。\n2. 异常通知。';
const CSV =
  '区域,订单数,收入,退款率\n华东,1480,486000,1.6%\n华南,1260,412000,1.8%\n华北,980,298000,2.4%\n西南,800,250000,1.9%';
const { DATABASE_URL: databaseUrl, APP_SECRET_KEY: secretKey } = process.env;
if (!databaseUrl || !secretKey || secretKey.length < 32) {
  console.error('缺少 DATABASE_URL 或 APP_SECRET_KEY（≥32 字符）；请在根 .env 配置后重试');
  process.exit(1);
}
const { db, client } = createDb(databaseUrl);
async function ensureRow<T extends PgTable>(t: T, w: SQL | undefined, mk: () => Promise<RowOf<T>>, bad?: Bad<T>) {
  const ex = await one(db, t, w);
  if (!ex) return { row: await mk(), created: true };
  const err = bad?.(ex);
  if (err) throw new Error(err);
  return { row: ex, created: false };
}
try {
  const { servers: srvs, agents: ags, channels: chs, channelMessages: cm, conversations: convs, messages: msT } = S;
  const { knowledgeBases: kbs, knowledgeModelProfiles: kmp, agentSchedules: sch, evalCases: ec, evalRuns: er } = S;
  const { knowledge: rk, channels: rc, evalRepo: re, servers: rs, chat: rch, notifications: rn } = R;
  const boot = await one(db, S.platformBootstrap, eq(S.platformBootstrap.id, R.access.BOOTSTRAP_ID));
  const bid = boot?.adminBusinessId ?? 'bootstrap-admin';
  const [now, baseUrl] = [new Date(), 'https://jsonplaceholder.typicode.com'];
  const model = process.env.SEED_AGENT_MODEL ?? 'claude-sonnet-5-5';
  const [sub, userSub] = [{ businessId: bid }, { kind: 'user' as const, businessId: bid }];
  const s1 = { name: 'demo-order-api', kind: 'generated' as const, description: '演示用订单查询连接器，不联网调用' };
  const sIn = { ...s1, config: { baseUrl, mcpToken: randTok() }, secretsEncrypted: null };
  const sMk = () => rs.createServer(db, sIn, bid);
  const sBad: Bad<typeof srvs> = (x) => (x.kind !== 'generated' || x.config.baseUrl !== baseUrl) && '连接器非演示配置';
  const { row: srv, created: srvNew } = await ensureRow(srvs, eq(srvs.name, s1.name), sMk, sBad);
  if (srvNew) {
    const bt = { serverId: srv.id, method: 'GET' as const, paramsIn: 'query' as const, approvalMode: 'allow' as const };
    const addT = (name: string, description: string, pathTemplate: string, p: string, d: string, req?: boolean) => {
      const properties = { [p]: { type: 'string', description: d } };
      const inputSchema = { type: 'object' as const, properties, ...(req ? { required: [p] } : {}) };
      return rs.createApiTool(db, { ...bt, name, description, pathTemplate, inputSchema });
    };
    await addT('get-user', '按用户 ID 查询用户资料', '/users/{id}', 'id', '用户 ID', true);
    await addT('list-posts', '列出帖子，可按用户过滤', '/posts', 'userId', '用户 ID（可选）');
  }
  console.log(`连接器：新建 ${srvNew ? 1 : 0} / 复用 ${srvNew ? 0 : 1}`);
  const am = {} as Record<AgentKey, { id: string; slug: string; name: string }>;
  const a1 = { allowedTools: [] as string[], disallowedTools: [] as string[], permissionMode: 'default' as const };
  const a2 = { uiFormat: 'markdown' as const, effort: null, enabled: true, visibility: 'organization' as const };
  const a3 = { maxTurns: 20, maxBudgetUsd: '2', monthlyBudgetUsd: null, budgetAlertRatio: '0.800', timeoutMs: 600_000 };
  const agBase = { ...a1, ...a2, ...a3, model, createdBy: bid, ownerBusinessId: bid, runtimeEnvironmentId: null };
  for (const [key, slug, name, role, description, systemPromptMd, tag, ws] of AGENTS) {
    const inp = { ...agBase, slug, name, role, description, systemPromptMd, tags: ['演示', tag] };
    const mk = () => R.agents.createAgent(db, inp, ws ? [srv.id] : [], [], []);
    const bad: Bad<typeof ags> = (ex) => (ex.name !== name || !ex.tags.includes('演示')) && `专家「${slug}」已被占用`;
    const { row } = await ensureRow(ags, eq(ags.slug, slug), mk, bad);
    am[key] = { id: row.id, slug: row.slug, name: row.name };
  }
  const kbDir = dir('KNOWLEDGE_DIR', './data/knowledge');
  const exProf = await one(db, kmp, and(eq(kmp.kind, 'embedding'), eq(kmp.name, PROF.name)));
  if (exProf && (exProf.model !== PROF.model || exProf.endpointUrl !== EP))
    throw new Error(`模型端点「${PROF.name}」非演示配置`);
  const kbSig = [KB.name, KB.desc, bid, exProf?.id].join('|');
  const kbBad: Bad<typeof kbs> = (ex) =>
    [ex.name, ex.description, ex.ownerBusinessId, ex.embeddingProfileId].join('|') !== kbSig &&
    `知识库「${KB.name}」非演示数据`;
  const mkKb = () =>
    db.transaction(async (tx: Transaction) => {
      const prof = exProf ?? (await rk.createModelProfile(tx, { ...PROF, dimensions: 1024, enabled: false }));
      const sName = `kb-${KB.slug}`;
      if (await one(tx as DbHandle, srvs, eq(srvs.name, sName))) throw new Error('知识库连接器已存在但知识库缺失');
      const kRow = { id: newId('server'), name: sName, kind: 'knowledge' as const, config: {}, ownerBusinessId: bid };
      const [ksrv] = await (tx as DbHandle).insert(srvs).values(kRow).returning();
      if (!ksrv) throw new Error('知识库 server 创建失败');
      const kbCfg = { chunkTokens: 800, chunkOverlap: 100, wikiAutoUpdate: false };
      const settings = knowledgeBaseSettingsSchema.parse(kbCfg);
      const b1 = { slug: KB.slug, name: KB.name, description: KB.desc, serverId: ksrv.id };
      const created = await rk.createBase(tx, { ...b1, embeddingProfileId: prof.id, settings, ownerBusinessId: bid });
      const upd = tx.update(srvs).set({ config: { knowledgeBaseId: created.id } });
      await upd.where(eq(srvs.id, ksrv.id));
      console.log(`已创建知识库：${created.name}`);
      return created;
    });
  const { row: kb } = await ensureRow(kbs, eq(kbs.slug, KB.slug), mkKb, kbBad);
  const cNull = { kind: 'text' as const, embedding: null, pageFrom: null, pageTo: null };
  for (const [sourceId = '', title = '', rawMd = ''] of KB_DOCS) {
    if (await rk.findSourceDocument(db, kb.id, 'manual', sourceId)) continue;
    const [md, fn] = [rawMd.replaceAll('\\n', '\n'), `${title}.md`];
    const [data, hash] = [Buffer.from(md, 'utf8'), C.sha256Hex(md)];
    const meta = { mimeType: 'text/markdown', sizeBytes: data.length, metadata: { originalFilename: fn } };
    const doc = await rk.createDocument(db, { ...meta, baseId: kb.id, title, sourceType: 'manual', sourceId });
    const v1 = { ...meta, documentId: doc.id, blobSha256: hash, markdownSha256: hash, originalFilename: fn };
    const v2 = { origin: 'source' as const, parseStatus: 'parsed' as const, embeddingProfileId: kb.embeddingProfileId };
    const ver = await rk.createVersion(db, { ...v1, ...v2 });
    const [bp, mp] = [
      C.knowledgeBlobPath(kbDir, ver.blobSha256),
      C.knowledgeVersionMarkdownPath(kbDir, doc.id, ver.id),
    ];
    await Promise.all([writeNew(bp, data), writeNew(mp, md)]);
    const blocks = C.markdownBlocks(md, (line, s = 0, e = s) => ({ line, startOffset: s, endOffset: e }));
    const cfg = { chunkSize: kb.settings.chunkTokens, chunkOverlap: kb.settings.chunkOverlap };
    const chunks = C.chunkDocument({ markdown: md, blocks, images: [], pageMap: [] }, cfg).map((c, ordinal) => {
      const h = { ...cNull, ordinal, heading: c.heading || null, content: c.content };
      return { ...h, searchText: C.segmentForSearch(c.content), tokenCount: Math.ceil(c.content.length / 2) };
    });
    await rk.insertChunks(db, { baseId: kb.id, documentId: doc.id, versionId: ver.id, folderId: null, chunks });
    if (!(await rk.setCurrentVersion(db, doc.id, ver.id))) throw new Error(`知识库文档发布失败：${title}`);
    console.log(`知识库文档已就绪：${title}`);
  }
  const setAt = (id: string, createdAt: Date) => db.update(cm).set({ createdAt }).where(eq(cm.id, id));
  for (const [key = '', name = '', desc = '', agsRaw = '', msgsRaw = ''] of CHANNELS) {
    const mk = () => rc.createChannel(db, { id: newId('channel'), name, description: desc, createdBy: bid });
    const bad: Bad<typeof chs> = (ex) => ex.description !== desc && `频道「${name}」非演示数据`;
    const { row: ch, created } = await ensureRow(chs, and(eq(chs.name, name), eq(chs.createdBy, bid)), mk, bad);
    if (!created) continue;
    for (const k of agsRaw.split(',') as AgentKey[]) {
      const b = await rc.addAgentBinding(db, sub, ch.id, { agentId: am[k].id, autoWakeOnAll: false });
      if (b.kind !== 'ok' && b.kind !== 'conflict') throw new Error(`频道绑定失败：${b.kind}`);
    }
    const msgs = msgsRaw.split(';').map((s) => s.split(':'));
    const baseMs = now.getTime() - msgs.length * 6 * 60_000;
    for (const [i, [kind, ag, body = '']] of msgs.entries()) {
      const [at, cid] = [new Date(baseMs + i * 6 * 60_000), `demo-${key}-${i + 1}`];
      if (kind === 'human') {
        const p = await rc.postMessage(db, sub, ch.id, { id: newId('channelMessage'), body, clientMessageId: cid });
        if (p.kind !== 'ok') throw new Error(`写入人工消息失败：${p.kind}`);
        if (!p.duplicate) await setAt(p.message.id, at);
      } else if (kind === 'agent') {
        const c1 = { id: newId('channelMessage'), channelId: ch.id, kind: 'agent' as const };
        const c2 = { agentId: am[ag as AgentKey].id, body, clientMessageId: cid, createdAt: at };
        const ins = db.insert(cm).values({ ...c1, ...c2 });
        await ins.onConflictDoNothing();
      } else if (!(await one(db, cm, and(eq(cm.channelId, ch.id), eq(cm.kind, 'system'), eq(cm.body, body))))) {
        const p = await rc.postSystemMessage(db, { channelId: ch.id, agentId: am[ag as AgentKey].id, body });
        if (p) await setAt(p.id, at);
      }
    }
  }
  const runs: Partial<Record<'succeeded' | 'failed', { conversationId: string; runId: string }>> = {};
  for (const r of CONVS) {
    const [key, slot, title = '', agK, ago, status, lat, turns, cost = '0', inT, outT, err, errK, msgsRaw = ''] = r;
    const msgs = msgsRaw.split(';').map((s) => s.split(':'));
    const ex = await one(db, convs, and(eq(convs.title, title), eq(convs.createdBy, bid)));
    if (ex) {
      const mList = await db.select().from(msT).where(eq(msT.conversationId, ex.id)).orderBy(asc(msT.createdAt));
      const seed = mList.find((x) => x.role === 'user' && rch.messageText(x.content) === msgs[0]?.[2]);
      const run = seed?.runId ? await one(db, S.agentRuns, eq(S.agentRuns.id, seed.runId)) : undefined;
      if (run && (slot === 'succeeded' || slot === 'failed')) runs[slot] = { conversationId: ex.id, runId: run.id };
      continue;
    }
    const [conversationId, runId, ag] = [newId('conversation'), newId('run'), am[agK as AgentKey]];
    const started = new Date(now.getTime() - Number(ago) * 60_000);
    const msgRows = msgs.map(([role, off, text = '']) => {
      const exF = role === 'user' ? { senderBusinessId: bid } : { uiFormat: 'markdown' as const };
      const h1 = { id: newId('message'), conversationId, role: role as 'user' | 'assistant', runId };
      return { ...h1, ...exF, content: { type: 'text', text }, createdAt: new Date(started.getTime() + Number(off)) };
    });
    const r1 = { id: runId, conversationId, agentId: ag.id, status: status as 'succeeded' | 'failed' };
    const r2 = { trigger: 'chat' as const, subjectKind: 'user' as const, initiatedBy: bid, createdAt: started };
    const r3 = { startedAt: started, endedAt: new Date(started.getTime() + Number(lat)), latencyMs: Number(lat) };
    const r4 = { turns: Number(turns), costUsd: cost, inputTokens: Number(inT), outputTokens: Number(outT) };
    const r5 = { error: err || null, errorKind: (errK || null) as 'agent' | null };
    await db.transaction(async (tx: Transaction) => {
      await rch.createConversation(tx, { id: conversationId, agentId: ag.id, title, subject: userSub });
      await tx.insert(S.agentRuns).values({ ...r1, ...r2, ...r3, ...r4, ...r5 });
      await rch.insertMessages(tx, msgRows);
    });
    if (key === 'review') {
      const root = dir('WORKSPACES_DIR', './data/workspaces');
      await mkdir(root, { recursive: true });
      const ctx = { root, slug: ag.slug, conversationId, runId };
      const draft = await C.prepareOutputDraft(ctx);
      await Promise.all([Bun.write(join(draft, '报告.md'), RPT), Bun.write(join(draft, '数据.csv'), CSV)]);
      const ids = { userMessageId: msgRows[0]?.id ?? '', afterMessageId: msgRows.at(-1)?.id ?? '' };
      await C.publishOutputSnapshot({ ...ctx, status: 'succeeded', ...ids });
      const [pub, token] = [await C.readOutputFile({ ...ctx, path: '报告.md' }), randTok()];
      const sh1 = { conversationId, runId, path: '报告.md', sha256: C.sha256Hex(pub.data) };
      const sh2 = { tokenHash: C.sha256Hex(token), tokenEncrypted: await C.encryptSecrets({ token }, secretKey) };
      const exSh = await R.outputShares.findByTriple(db, conversationId, runId, '报告.md');
      const share = exSh ?? (await R.outputShares.create(db, { ...sh1, ...sh2 }));
      console.log(`成果分享已就绪：/s/${share.id}`);
    }
    if (slot === 'succeeded' || slot === 'failed') runs[slot] = { conversationId, runId };
  }
  const [analyst, aid, fId] = [am.analyst, am.analyst.id, runs.failed?.runId];
  const notifs =
    rows(`budget_alert|演示·月度预算告警|预算告警，见治理页。|/governance?tab=budgets|demo:budget-alert:${aid}
policy_violation|演示·内容策略命中违规事件|演示·内容策略记录了一条待复核违规事件。|/security?tab=violations|demo:policy-violation
ops_alert|演示·队列等待超过阈值|演示·队列最早等待时长超过告警阈值。|/governance?tab=alerts|demo:ops-alert`);
  if (fId) notifs.push(['run_failed', '演示·一次运行失败', '最近运行失败。', `/runs/${fId}`, `demo:run-failed:${fId}`]);
  for (const [k, t = '', b = '', l = '', s = ''] of notifs)
    await rn.createNotification(db, { businessId: bid, kind: k as NotifKind, title: t, body: b, link: l, sourceId: s });
  const sc1 = { agentId: aid, name: '演示·每日运营简报', cron: '0 9 * * 1-5', timezone: 'Asia/Shanghai' };
  const sc2 = { missedPolicy: 'skip' as const, prompt: '请汇总昨日运营指标、异常告警与待跟进事项，生成中文简报。' };
  const schedIn = { ...sc1, ...sc2, enabled: false, createdBy: bid, executeAsBusinessId: bid };
  await ensureRow(sch, and(eq(sch.agentId, aid), eq(sch.name, sc1.name)), () => R.ops.createSchedule(db, schedIn));
  const cases: RowOf<typeof ec>[] = [];
  for (const [name = '', prompt = '', expectation = ''] of EVALS) {
    const cIn = { name, prompt, expectation, agentId: aid, judgeMode: 'contains' as const, createdBy: bid };
    const mk = () => re.createCase(db, newId('evalCase'), cIn);
    cases.push((await ensureRow(ec, and(eq(ec.agentId, aid), eq(ec.name, name)), mk)).row);
  }
  if (!(await one(db, er, and(eq(er.agentId, aid), isNotNull(er.finishedAt))))) {
    const evalRunId = newId('evalRun');
    const snap = cases.map((c) => {
      const { id, name, prompt, expectation, judgeMode } = c;
      return { id, name, prompt, expectation, judgeMode };
    });
    await db.transaction(async (tx: Transaction) => {
      const eIn = { id: evalRunId, agentId: aid, total: cases.length, createdBy: bid, caseSnapshot: snap };
      await re.createEvalRun(tx, eIn);
      for (const [i, c] of snap.entries()) {
        const res = { id: newId('evalResult'), evalRunId, caseId: c.id, caseSnapshot: c, runId: null, passed: i < 2 };
        await re.addResult(tx, { ...res, output: i < 2 ? '演示·符合预期。' : '演示·未覆盖例外条件，判定不通过。' });
      }
      await re.finishEvalRun(tx, evalRunId, { status: 'succeeded', passed: 2 });
    });
  }
  const l1 = { id: newId('budgetLimit'), scopeKind: 'agent' as const, scopeId: aid };
  const l2 = { metric: 'cost_usd_month' as const, limitValue: '50', alertRatio: '0.800' };
  const limQ = db.insert(S.budgetLimits).values({ ...l1, ...l2 });
  await limQ.onConflictDoNothing();
  const log = { warn: (_: object, s: string) => console.log(s) };
  const t = runs.succeeded?.conversationId ?? runs.failed?.conversationId;
  const a0 = { actor: bid, actorKind: 'user' as const, status: 'ok' as const };
  const au = (action: string, target: string, input: Record<string, unknown>, dedupeKey: string) =>
    R.audit.writeAudit(db, log, { ...a0, action, target, input, dedupeKey });
  await au('agent.created', aid, { slug: analyst.slug, name: analyst.name }, `demo:audit:agent-create:${aid}`);
  const budIn = { scopeKind: 'agent', metric: 'cost_usd_month', limitValue: 50, alertRatio: 0.8 };
  await au('budget.upsert', aid, budIn, `demo:audit:budget-update:${aid}`);
  if (t) await au('share.created', t, { conversationId: t }, 'demo:audit:share-create');
  console.log(`演示数据种子完成：businessId=${bid}，专家=${Object.keys(am).length}，频道=${CHANNELS.length}`);
} finally {
  await client.close();
}
