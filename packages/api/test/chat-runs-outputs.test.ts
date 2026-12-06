import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  personalMemoryDir,
  prepareOutputDraft,
  publishOutputSnapshot,
  removeConversationOutputs,
  sdkSessionDir,
} from '@agentport/core';
import { newId, repo, schema } from '@agentport/db';
import { outputShareSchema, RUN_CANCEL_PAYLOAD, runCancelKey, runStreamKey, utcMonthStart } from '@agentport/shared';
import { RedisClient } from 'bun';

import { listWorkspaceOutputs } from '../src/lib/outputs.js';
import { createApprovalEvaluator } from '../src/modules/runs/approval-policy.js';
import { getQueue, publishRun } from '../src/queue/producer.js';
import { type IdObj, type Items, startSuite, T, type TestSuite } from './helpers.js';

const ready = (await T.ready) && (await T.idle);
const sha256 = (v: string | Buffer) => new Bun.CryptoHasher('sha256').update(v).digest('hex');
const b64 = (v: string) => Buffer.from(v).toString('base64');

describe.skipIf(!ready)('chat, runs, outputs, approvals and memory reviews', () => {
  let s: TestSuite;
  let baseUrl: string;
  let redis: RedisClient;
  const policyIds: string[] = [];

  beforeAll(async () => {
    s = await startSuite();
    baseUrl = s.listen();
    redis = new RedisClient(s.cfg.REDIS_URL);
  });

  afterAll(async () => {
    await T.rmJobs(getQueue(), s.tr.runs);
    const dir = s.app.config.WORKSPACES_DIR;
    const rmOpts = { recursive: true, force: true };
    for (const id of s.tr.runs) await redis.del(runStreamKey(id), runCancelKey(id)).catch(() => undefined);
    for (const slug of s.tr.agents) await rm(join(dir, slug), rmOpts);
    for (const b of s.tr.biz) await rm(personalMemoryDir(dir, b), rmOpts);
    for (const p of policyIds) await repo.toolApprovalPolicies.delete(s.app.db, p).catch(() => undefined);
    await s.close();
    redis.close();
  });

  type MsgExtra = Partial<typeof schema.messages.$inferInsert>;
  const addMsg = (cid: string, role: 'user' | 'assistant', text: string, extra?: MsgExtra) => {
    const content = { type: 'text' as const, text };
    const r = { id: newId('message'), conversationId: cid, role, content };
    return s.app.db.insert(schema.messages).values({ ...r, ...extra });
  };
  type ChatRes = { runId: string; conversationId: string; attachments?: IdObj[] };
  const chat = async (agentId: string, message: string, extra?: Record<string, unknown>) => {
    const r = await s.post<ChatRes>('chat', { agentId, message, ...extra }, 202);
    s.tr.runs.push(r.runId);
    return r;
  };

  it('1. 发起对话创建会话与 queued run 并入队，历史消息分页与跨专家搜索', async () => {
    const [a, b] = [await s.agent(), await s.agent()];
    const { runId, conversationId: cid } = await chat(a.id, '你好，开始第一轮对话');
    const want = { runId, agentId: a.id, conversationId: cid, prompt: '你好，开始第一轮对话' };
    expect((await getQueue().getJob(runId))?.data).toMatchObject(want);
    const base = Date.parse('2026-06-01T00:00:00.000Z');
    for (let i = 1; i <= 4; i += 1) {
      const extra = { id: `${cid}_m${i}`, createdAt: new Date(base + i * 1_000) };
      await addMsg(cid, i % 2 === 1 ? 'assistant' : 'user', `历史消息 ${i}`, extra);
    }
    const cu = `conversations/${cid}?limit=2`;
    const p1 = await s.get<{ messages: IdObj[]; nextCursor: string | null }>(cu);
    expect(p1.messages).toHaveLength(2);
    expect(p1.nextCursor).not.toBeNull();
    const p2 = await s.get<{ messages: IdObj[] }>(`${cu}&cursor=${T.enc(p1.nextCursor ?? '')}`);
    expect(p2.messages).toHaveLength(2);
    expect(p1.messages.filter((m1) => p2.messages.some((m2) => m2.id === m1.id))).toHaveLength(0);
    const tok = T.u('cross-token');
    const convB = await s.conv(b.id, `跨专家会话 ${tok}`);
    await addMsg(cid, 'assistant', `正文命中 ${tok}`);
    const ids = (await s.get<Items>(`conversations/search?q=${T.enc(tok)}`)).items.map((x) => x.id);
    expect(ids).toEqual(expect.arrayContaining([cid, convB]));
  });

  it('2. 取消 queued run（CAS 终态 + 事件发布）与取消 running run（发取消信号）', async () => {
    const a = await s.agent();
    const { runId: qId } = await chat(a.id, 'cancel queued');
    expect(await s.post(`chat/${qId}/cancel`, undefined, 202)).toEqual({ ok: true });
    expect(await s.val('select status from agent_runs where id=$1', [qId])).toBe('cancelled');
    expect(await getQueue().getJob(qId)).toBeUndefined();
    const raw = (await redis.xrange(runStreamKey(qId), '-', '+')) as Array<[string, string[]]>;
    type Ev = { type?: string; status?: string };
    const evs = raw.map(([, f]) => JSON.parse(f[f.indexOf('payload') + 1] ?? '{}') as Ev);
    expect(evs.some((e) => e.type === 'run_finished' && e.status === 'cancelled')).toBe(true);
    const { runId: rId } = await chat(a.id, 'cancel running');
    await s.sql("update agent_runs set status='running' where id=$1", [rId]);
    await s.post(`chat/${rId}/cancel`, undefined, 202);
    expect(await s.val('select status from agent_runs where id=$1', [rId])).toBe('running');
    expect(await redis.get(runCancelKey(rId))).toBe(RUN_CANCEL_PAYLOAD);
  });

  it('3. SSE 运行事件订阅回放与缺失终态的 DB 恢复', async () => {
    const a = await s.agent();
    const { runId } = await s.run(a.id, { runId: T.u('sse-run') });
    await publishRun(runId, { type: 'text_delta', text: '流式回放正文' });
    await s.sql("update agent_runs set status='succeeded', ended_at=now() where id=$1", [runId]);
    const url = `${baseUrl}/api/chat/${runId}/events`;
    const res = await fetch(url, { headers: { cookie: s.cookie } });
    expect(res.status).toBe(200);
    const body = await res.text();
    const ns = ['"text":"流式回放正文"', '"type":"replay_truncated"', '"reason":"terminal_missing"'];
    for (const n of ns) expect(body).toContain(n);
    expect(body.match(/"type":"run_finished"/g)).toHaveLength(1);
    expect(body.indexOf('replay_truncated')).toBeLessThan(body.indexOf('run_finished'));
  });

  it('4. 附件上传与校验（合法文件通过、非法路径/类型拒绝）', async () => {
    const a = await s.agent();
    const content = '# 附件内容\n第一行';
    const att = { attachments: [{ filename: 'notes.md', dataBase64: b64(content) }] };
    const { conversationId: cid, attachments = [] } = await chat(a.id, '请分析附件', att);
    const size = Buffer.byteLength(content);
    const want = { filename: 'notes.md', mimeType: 'text/markdown', size };
    expect(attachments).toEqual([expect.objectContaining(want)]);
    const dir = join(s.app.config.WORKSPACES_DIR, a.slug, 'conversation-inputs', cid);
    expect((await stat(join(dir, `${attachments[0]?.id}.md`))).size).toBe(size);
    const bads = [
      ['evil.exe', 'MZ'],
      ['fake.png', 'not-a-png'],
    ] as const;
    for (const [f, raw] of bads) {
      const a1 = [{ filename: f, dataBase64: b64(raw) }];
      await s.prob('POST', 'chat', 'INVALID_INPUT', { agentId: a.id, message: f, attachments: a1 });
    }
    const badUrl = `conversations/${cid}/attachments/${T.enc('../etc/passwd')}/download`;
    await s.prob('GET', badUrl, 'NOT_FOUND');
  });

  it('5. 交付物列表、下载与固定版本公开分享（share token 边界）', async () => {
    const a = await s.agent();
    const cid = await s.conv(a.id, '交付物会话');
    const runId = T.u('out-run');
    const body = '# 季度总结\n\n固定版本内容 ✨\n';
    const base = { root: s.app.config.WORKSPACES_DIR, slug: a.slug, conversationId: cid, runId };
    const draft = await prepareOutputDraft(base);
    await mkdir(draft, { recursive: true });
    await writeFile(join(draft, 'report.md'), body);
    const snap = { ...base, status: 'succeeded' as const, userMessageId: newId('message') };
    await publishOutputSnapshot({ ...snap, afterMessageId: newId('message') });
    const cu = `conversations/${cid}`;
    await T.has(s.get(`${cu}/outputs`), { items: [{ runId, path: 'report.md' }] });
    const dl = await s.raw('GET', `${cu}/outputs/${runId}/download?path=report.md`, undefined, 200);
    expect(dl.body).toBe(body);
    const rawShare = await s.post(`${cu}/output-shares`, { runId, path: 'report.md' });
    const share = outputShareSchema.parse(rawShare);
    const token = share.urlPath.split('#')[1] ?? '';
    expect(token.length).toBeGreaterThan(20);
    expect(share.sha256).toBe(sha256(body));
    const su = `public/output-shares/${share.id}`;
    await s.anon.prob('GET', su, 'NOT_FOUND');
    await s.anon.with({ authorization: 'Bearer wrong-token' }).prob('GET', su, 'NOT_FOUND');
    const pub = s.anon.with({ authorization: `Bearer ${token}` });
    const meta = await pub.raw('GET', su, undefined, 200);
    expect(meta.headers.get('cache-control')).toBe('no-store');
    expect(meta.body).not.toContain(cid);
    await T.has(pub.get(`${su}/content`), { content: body });
    await s.del(`output-shares/${share.id}`);
    await pub.prob('GET', su, 'NOT_FOUND');
  });

  it('6. 工具审批（ask/approval）生命周期（挂起 → 批准/拒绝 → 收敛）', async () => {
    const srv = await s.server();
    const a = await s.agent({ serverIds: [srv.id] });
    const seed = async (prefix: string) => {
      const { runId } = await s.run(a.id, { runId: T.u('appr-run') });
      const tool = await s.tool(srv.id, prefix, 'ask');
      const ev = createApprovalEvaluator({
        db: s.app.db,
        runId,
        serverId: srv.id,
        secretKey: s.app.config.APP_SECRET_KEY,
      });
      const { decisionHash } = await ev({ ...tool, method: 'GET' });
      const exp = new Date(Date.now() + 60_000);
      const inp = { runId, serverId: srv.id, toolName: tool.name, decisionHash, expiresAt: exp };
      const req = await s.app.db.transaction((tx) => repo.runs.requestApproval(tx, inp));
      return { runId, id: req.id };
    };
    for (const [act, opp, f] of [
      ['approve', 'deny', 'approvedAt'],
      ['deny', 'approve', 'deniedAt'],
    ] as const) {
      const { runId, id } = await seed(`${act}-tool`);
      const ru = `runs/${runId}`;
      await T.has(s.get(`${ru}/approvals`), { items: [{ id, waiting: true }] });
      await T.has(s.post(`${ru}/${act}`, { approvalId: id }, 200), { [f]: T.s });
      await T.has(s.get(`${ru}/approvals`), { items: [{ id, [f]: T.s, waiting: false }] });
      await s.prob('POST', `${ru}/${opp}`, 'CONFLICT', { approvalId: id });
    }
  });

  it('7. 记忆提案（memory review）生成与采纳写回个人记忆', async () => {
    const rev = await s.account('admin');
    const a = await s.agent();
    const cid = await s.conv(a.id, '偏好提取来源', rev.businessId);
    const msgId = newId('message');
    await addMsg(cid, 'user', '以后回答都保持简洁中文', { id: msgId });
    expect(sdkSessionDir(s.app.config.WORKSPACES_DIR, a.slug, cid)).toContain(cid);
    const req = {
      modelAgentId: a.id,
      target: { kind: 'personal' },
      sources: [{ conversationId: cid }],
    };
    const cli = rev.api.with({ 'idempotency-key': crypto.randomUUID() });
    const { runId } = await cli.post<{ runId: string }>('memory-reviews', req, 202);
    s.tr.runs.push(runId);
    const prop = '- 回复始终使用简洁中文';
    const ev = [{ messageId: msgId, quote: '以后回答都保持简洁中文', kind: 'user_fact' }];
    const pObj = { summary: '沉淀用户语言偏好', proposedContent: prop, evidence: ev };
    await s.sql('update memory_reviews set proposal=$2::jsonb where run_id=$1', [runId, JSON.stringify(pObj)]);
    await s.sql("update agent_runs set status='succeeded', ended_at=now() where id=$1", [runId]);
    await rev.api.post(`memory-reviews/${runId}/apply`, undefined, 200);
    await T.has(rev.api.get('me/memory'), { content: prop });
  });

  it('8. OpenUI 动作来源校验、段内声明工具校验与审批策略变更导致 decisionHash 失效', async () => {
    const srv = await s.server();
    const d1 = await s.tool(srv.id, 'declared_tool', 'ask');
    const d2 = await s.tool(srv.id, 'undeclared_tool', 'allow');
    const a = await s.agent({ uiFormat: 'openui', serverIds: [srv.id] });
    const openuiAction = { type: 'continue_conversation', message: 'go', params: {} };
    await s.prob('POST', 'chat', 'INVALID_INPUT', { agentId: a.id, message: 'go', openuiAction });
    const cid = await s.conv(a.id, 'OpenUI 工具回归');
    const [n1, n2] = [`mcp__${srv.name}__${d1.name}`, `mcp__${srv.name}__${d2.name}`];
    const msgId = newId('message');
    const prog = `\`\`\`openui-lang\nroot = Card([q])\nq = Query(${JSON.stringify(n1)}, {}, {})\n\`\`\``;
    await addMsg(cid, 'assistant', prog, { id: msgId, uiFormat: 'openui', uiProgram: prog });
    const args = { messageId: msgId, blockKey: 's0', args: {} };
    const ou = `chat/${cid}/openui`;
    const uRes = await s.raw('POST', `${ou}/tools/${T.enc(n2)}`, args, 403);
    expect(uRes.json<{ code: string }>().code).toBe('FORBIDDEN');
    expect(uRes.body).toContain('该界面段未声明此工具调用');
    const toolUrl = `${ou}/tools/${T.enc(n1)}`;
    const qH = 'select decision_hash from approval_requests where id=$1';
    type Appr = { status: string; approvalId: string };
    const b1 = await s.post<Appr>(toolUrl, args, 202);
    expect({ ...b1 }).toMatchObject({ status: 'approval_required', approvalId: T.ne });
    await s.post(`${ou}/approvals/${b1.approvalId}/approve`, undefined, 200);
    const h1 = (await s.val<string>(qH, [b1.approvalId])) ?? '';
    expect(h1.length).toBeGreaterThan(0);
    const appr = repo.openui.getOpenUiApproval(s.app.db, cid, srv.id, n1, h1);
    await T.has(appr, { id: b1.approvalId, approvedAt: T.d });
    const p0 = { agentId: a.id, serverId: srv.id, toolId: d1.id, role: null, httpMethod: null };
    const p1 = { pathTemplate: null, approvalMode: 'ask' as const, enabled: true };
    const policy = await repo.toolApprovalPolicies.create(s.app.db, { ...p0, ...p1 }, T.admin);
    policyIds.push(policy.id);
    const b2 = await T.has(s.post<Appr>(toolUrl, args, 202), { status: 'approval_required' });
    expect(b2.approvalId).not.toBe(b1.approvalId);
    expect(await s.val<string>(qH, [b2.approvalId])).not.toBe(h1);
  });

  it('9. providerMonthlyCostUsd / providerUsageByPeriod / selectProviderForModel 语义一致', async () => {
    const a = await s.agent();
    const model = T.u('model-cost');
    const mkProv = (suffix: string, priority: number, budget: string | null) =>
      s.app.db
        .insert(schema.modelProviders)
        .values({
          id: newId('modelProvider'),
          name: T.u(`prov-${suffix}`),
          baseUrl: 'https://api.example.com',
          credentialEncrypted: 'enc',
          models: [model],
          priority,
          enabled: true,
          monthlyBudgetUsd: budget,
        })
        .returning()
        .then((r) => r[0]!);
    const [p1, p2, p3] = await Promise.all([
      mkProv('p1', 10, '3.6000'),
      mkProv('p2', 20, null),
      mkProv('p3', 30, '0.0000'),
    ]);
    const t0 = new Date('2026-06-15T12:00:00.000Z');
    const tStart = new Date('2026-06-01T00:00:00.000Z');
    const tEnd = new Date('2026-07-01T00:00:00.000Z');
    const addRun = async (ov: Partial<typeof schema.agentRuns.$inferInsert>) => {
      const { runId } = await s.run(a.id, { startedAt: t0, status: 'succeeded', ...ov });
      return runId;
    };
    const [r1, r2, r3, r4, r5, r6, r7] = await Promise.all([
      addRun({
        providerId: p1.id,
        servedProviderId: p1.id,
        providerFailovers: 0,
        costUsd: '1.2500',
        inputTokens: 100,
        outputTokens: 50,
      }),
      addRun({
        providerId: p2.id,
        servedProviderId: p1.id,
        providerFailovers: 0,
        costUsd: '0.7500',
        inputTokens: 40,
        outputTokens: 20,
      }),
      addRun({
        providerId: p1.id,
        servedProviderId: p2.id,
        providerFailovers: 1,
        costUsd: '3.0000',
        inputTokens: 300,
        outputTokens: 150,
      }),
      addRun({
        providerId: p1.id,
        servedProviderId: null,
        providerFailovers: 0,
        status: 'failed',
        costUsd: '0.5000',
        inputTokens: 20,
        outputTokens: 10,
      }),
      addRun({
        providerId: p1.id,
        servedProviderId: null,
        providerFailovers: 0,
        costUsd: '9.0000',
        inputTokens: 90,
        outputTokens: 90,
      }),
      addRun({
        providerId: p1.id,
        servedProviderId: p1.id,
        providerFailovers: 0,
        costUsd: '5.0000',
        startedAt: new Date('2026-05-31T23:59:00.000Z'),
      }),
      addRun({
        providerId: p1.id,
        servedProviderId: p1.id,
        providerFailovers: 0,
        costUsd: '0.0000',
        inputTokens: 10,
        outputTokens: 5,
      }),
    ]);
    await s.app.db.insert(schema.providerRequestLogs).values([
      { id: newId('modelProviderRequest'), runId: r1, providerId: p1.id, statusCode: 200, durationMs: 10 },
      { id: newId('modelProviderRequest'), runId: r1, providerId: p1.id, statusCode: 200, durationMs: 10 },
      { id: newId('modelProviderRequest'), runId: r3, providerId: p1.id, statusCode: 200, durationMs: 10 },
      {
        id: newId('modelProviderRequest'),
        runId: r3,
        providerId: p1.id,
        statusCode: 429,
        errorKind: 'rate_limit',
        durationMs: 10,
      },
      {
        id: newId('modelProviderRequest'),
        runId: r3,
        providerId: p2.id,
        statusCode: 200,
        failoverFromProviderId: p1.id,
        durationMs: 10,
      },
      {
        id: newId('modelProviderRequest'),
        runId: r3,
        providerId: p2.id,
        statusCode: 200,
        failoverFromProviderId: p1.id,
        durationMs: 10,
      },
    ]);
    try {
      expect(await repo.platform.providerMonthlyCostUsd(s.app.db, p1.id, tStart, tEnd)).toBeCloseTo(3.5, 6);
      expect(await repo.platform.providerMonthlyCostUsd(s.app.db, p2.id, tStart, tEnd)).toBeCloseTo(2.0, 6);
      expect(await repo.platform.providerMonthlyCostUsd(s.app.db, p3.id, tStart, tEnd)).toBe(0);

      const usage = await repo.platform.providerUsageByPeriod(s.app.db, tStart, tEnd);
      const u1 = usage.find((x) => x.providerId === p1.id);
      const u2 = usage.find((x) => x.providerId === p2.id);
      expect(u1).toMatchObject({ requests: 6, costUsd: expect.closeTo(3.5, 6), inputTokens: 270, outputTokens: 135 });
      expect(u2).toMatchObject({ requests: 2, costUsd: expect.closeTo(2.0, 6), inputTokens: 200, outputTokens: 100 });
      expect(usage.find((x) => x.providerId === p3.id)).toBeUndefined();

      const curAt = new Date(Math.max(utcMonthStart().getTime(), Date.now() - 1_000));
      await Bun.sleep(5);
      await s.sql('update agent_runs set started_at=$1 where id = any($2::text[])', [
        curAt,
        s.app.client.array([r1, r2, r3, r4, r5, r7], 'TEXT'),
      ]);
      expect(await repo.platform.selectProviderForModel(s.app.db, model)).toBe(p1.id);
      await repo.platform.updateModelProvider(s.app.db, p1.id, { monthlyBudgetUsd: 3.5 });
      expect(await repo.platform.selectProviderForModel(s.app.db, model)).toBe(p2.id);
      expect(await repo.platform.selectProviderForModel(s.app.db, model, { allowExhausted: true })).toBe(p1.id);
    } finally {
      const rArr = s.app.client.array([r1, r2, r3, r4, r5, r6, r7], 'TEXT');
      const pArr = s.app.client.array([p1.id, p2.id, p3.id], 'TEXT');
      await s.sql('delete from provider_request_logs where run_id = any($1::text[])', [rArr]);
      await s.sql('delete from agent_runs where id = any($1::text[])', [rArr]);
      await s.sql('delete from model_providers where id = any($1::text[])', [pArr]);
    }
  });

  it('10. lockRunResources 共享锁允许并发且与 lockAgentBindings 排他锁互斥', async () => {
    const a = await s.agent();
    const s1Ready = Promise.withResolvers<void>();
    const s1Release = Promise.withResolvers<void>();
    const t1 = s.app.db.transaction(async (tx) => {
      await repo.lockRunResources(tx, a.id);
      s1Ready.resolve();
      await s1Release.promise;
    });
    await s1Ready.promise;
    let t2Done = false;
    await s.app.db.transaction(async (tx) => {
      await repo.lockRunResources(tx, a.id);
      t2Done = true;
    });
    expect(t2Done).toBe(true);

    let exAfterShared = false;
    const exWaitTx = s.app.db.transaction(async (tx) => {
      await repo.lockAgentBindings(tx);
      exAfterShared = true;
    });
    for (let i = 0; i < 40; i += 1) {
      const blocked = await s.val<number>(
        "select count(*)::int from pg_locks where locktype = 'advisory' and not granted",
      );
      if ((blocked ?? 0) > 0) break;
      await Bun.sleep(10);
    }
    expect(exAfterShared).toBe(false);
    s1Release.resolve();
    await Promise.all([t1, exWaitTx]);
    expect(exAfterShared).toBe(true);

    const exReady = Promise.withResolvers<void>();
    const exRelease = Promise.withResolvers<void>();
    const exTx = s.app.db.transaction(async (tx) => {
      await repo.lockAgentBindings(tx);
      exReady.resolve();
      await exRelease.promise;
    });
    await exReady.promise;
    let sharedAfterEx = false;
    const shTx = s.app.db.transaction(async (tx) => {
      await repo.lockRunResources(tx, a.id);
      sharedAfterEx = true;
    });
    for (let i = 0; i < 40; i += 1) {
      const blocked = await s.val<number>(
        "select count(*)::int from pg_locks where locktype = 'advisory' and not granted",
      );
      if ((blocked ?? 0) > 0) break;
      await Bun.sleep(10);
    }
    expect(sharedAfterEx).toBe(false);
    exRelease.resolve();
    await Promise.all([exTx, shTx]);
    expect(sharedAfterEx).toBe(true);
  });

  it('11. searchConversations 覆盖 pg_trgm/strpos、中英文、特殊字符、NBSP/换行、array/object 与触发器同步', async () => {
    const a = await s.agent();
    const tag = T.u('srch');
    const [cObj, cArr, cTool, cFalse] = await Promise.all([
      s.conv(a.id, `会话一 ${tag}`),
      s.conv(a.id, `会话二 ${tag}`),
      s.conv(a.id, `会话三 ${tag}`),
      s.conv(a.id, `会话四 ${tag}`),
    ]);
    await addMsg(cObj, 'user', `Alpha\u00a0\u00a0  Beta 采购单_${tag} 100%_test\\path`);
    await s.app.db.insert(schema.messages).values({
      id: newId('message'),
      conversationId: cArr,
      role: 'assistant',
      content: [
        { type: 'tool_use', id: 'tu_1', name: 'calc', input: {} },
        { type: 'text', text: `第一段\n\n第二段   BlockArrayCase_${tag}` },
      ],
    });
    const toolMsgId = newId('message');
    await s.app.db.insert(schema.messages).values({
      id: toolMsgId,
      conversationId: cTool,
      role: 'tool',
      content: { type: 'text', text: `TOOL_ONLY_${tag}` },
    });
    await addMsg(cFalse, 'user', `Alpha Beta 采购单_${tag} 1000xtestypath`);

    // 1-2 字符（strpos）与 >=3 字符（pg_trgm LIKE）+ 跨空白/NBSP + 原大小写摘录
    const q1 = await s.get<{ items: Array<{ id: string; match: { kind: string; excerpt: string | null } | null }> }>(
      `conversations/search?q=${T.enc('采购')}&agentId=${T.enc(a.id)}`,
    );
    expect(q1.items.map((x) => x.id)).toEqual(expect.arrayContaining([cObj, cFalse]));

    const qWs = await s.get<{ items: Array<{ id: string; match: { kind: string; excerpt: string | null } | null }> }>(
      `conversations/search?q=${T.enc('alpha   beta')}&agentId=${T.enc(a.id)}`,
    );
    const hitObj = qWs.items.find((x) => x.id === cObj);
    expect(hitObj?.match?.kind).toBe('message');
    expect(hitObj?.match?.excerpt).toContain('Alpha Beta');

    const qArr = await s.get<{ items: Array<{ id: string; match: { kind: string; excerpt: string | null } | null }> }>(
      `conversations/search?q=${T.enc(`第一段 第二段 blockarraycase_${tag}`)}`,
    );
    expect(qArr.items.map((x) => x.id)).toEqual([cArr]);
    expect(qArr.items[0]?.match?.excerpt).toContain(`BlockArrayCase_${tag}`);

    // % / _ / \ 字面量精确转义，不误命中 1000xtestypath
    const qSpecial = await s.get<Items>(`conversations/search?q=${T.enc(`_${tag} 100%_test\\path`)}`);
    expect(qSpecial.items.map((x) => x.id)).toEqual([cObj]);

    // role = 'tool' 不参与检索；改为 user 后触发器同步使之可检索；再改 content 后旧词失效、新词命中
    expect((await s.get<Items>(`conversations/search?q=${T.enc(`TOOL_ONLY_${tag}`)}`)).items).toHaveLength(0);
    await s.sql("update messages set role='user' where id=$1", [toolMsgId]);
    expect((await s.get<Items>(`conversations/search?q=${T.enc(`TOOL_ONLY_${tag}`)}`)).items.map((x) => x.id)).toEqual([
      cTool,
    ]);
    await s.sql('update messages set content=$2::jsonb where id=$1', [
      toolMsgId,
      JSON.stringify({ type: 'text', text: `UPDATED_TRIGGER_${tag}` }),
    ]);
    expect((await s.get<Items>(`conversations/search?q=${T.enc(`TOOL_ONLY_${tag}`)}`)).items).toHaveLength(0);
    expect(
      (await s.get<Items>(`conversations/search?q=${T.enc(`UPDATED_TRIGGER_${tag}`)}`)).items.map((x) => x.id),
    ).toEqual([cTool]);

    // GET /conversations/:id 不泄露 searchText
    const detail = await s.get<{ messages: Array<Record<string, unknown>> }>(`conversations/${cObj}`);
    expect(detail.messages[0]).not.toHaveProperty('searchText');

    // before 游标分页
    const p1 = await s.get<{ items: IdObj[]; nextCursor: string | null }>(
      `conversations/search?q=${T.enc(tag)}&limit=2`,
    );
    expect(p1.items).toHaveLength(2);
    expect(p1.nextCursor).not.toBeNull();
    const p2 = await s.get<{ items: IdObj[] }>(
      `conversations/search?q=${T.enc(tag)}&limit=2&cursor=${T.enc(p1.nextCursor ?? '')}`,
    );
    expect(p2.items.length).toBeGreaterThanOrEqual(2);
    expect(p1.items.some((x) => p2.items.some((y) => y.id === x.id))).toBe(false);
  });

  it('12. listWorkspaceOutputs 缓存命中、新增/删除自动失效与符号链接防御', async () => {
    const tmpRoot = realpathSync(await mkdtemp(join(tmpdir(), 'out-cache-test-')));
    try {
      const ctx = { config: { WORKSPACES_DIR: tmpRoot } };
      const base = { root: tmpRoot, slug: 'cache-agent', conversationId: 'conv_cache_1' };

      // 目录不存在时返回空且不缓存错误
      expect(
        await listWorkspaceOutputs(ctx, { slug: base.slug, conversationId: base.conversationId, limit: 50 }),
      ).toEqual({
        items: [],
        nextCursor: null,
      });

      const runsDir = join(tmpRoot, base.slug, 'conversation-outputs', base.conversationId, 'runs');
      await mkdir(runsDir, { recursive: true });
      const tpl = {
        version: 1,
        createdAt: '2026-12-01T00:00:00.000Z',
        status: 'succeeded',
        userMessageId: 'msg_u1',
        afterMessageId: 'msg_a1',
        files: [{ path: 'report.md', size: 10, sha256: 'a'.repeat(64), mediaType: 'text/markdown', changed: true }],
      };
      for (let i = 0; i < 500; i += 1) {
        const runId = `run_${String(i).padStart(4, '0')}`;
        const d = join(runsDir, runId);
        await mkdir(join(d, 'files'), { recursive: true });
        await writeFile(join(d, 'files', 'report.md'), 'ok');
        await writeFile(join(d, 'manifest.json'), JSON.stringify({ ...tpl, runId }));
      }
      const cold = await listWorkspaceOutputs(ctx, {
        slug: base.slug,
        conversationId: base.conversationId,
        limit: 100,
      });
      expect(cold.items).toHaveLength(100);

      const t0 = performance.now();
      const warm = await listWorkspaceOutputs(ctx, {
        slug: base.slug,
        conversationId: base.conversationId,
        limit: 100,
      });
      const warmMs = performance.now() - t0;
      expect(warm).toEqual(cold);
      expect(warmMs).toBeLessThan(10);

      // 新增 run 后立即失效并反映新结果
      const draft = await prepareOutputDraft({ ...base, runId: 'run_0500' });
      await writeFile(join(draft, 'fresh.md'), '# fresh\n');
      await publishOutputSnapshot({
        ...base,
        runId: 'run_0500',
        status: 'succeeded',
        userMessageId: 'msg_u2',
        afterMessageId: 'msg_a2',
      });
      const afterAdd = await listWorkspaceOutputs(ctx, {
        slug: base.slug,
        conversationId: base.conversationId,
        limit: 100,
      });
      expect(afterAdd.items[0]).toMatchObject({ runId: 'run_0500', path: 'fresh.md' });

      // 删除后立即失效
      await removeConversationOutputs(base);
      expect(
        await listWorkspaceOutputs(ctx, { slug: base.slug, conversationId: base.conversationId, limit: 100 }),
      ).toEqual({
        items: [],
        nextCursor: null,
      });

      // runs 路径为符号链接时拒绝读取
      const outside = join(tmpRoot, 'outside-runs');
      await mkdir(outside, { recursive: true });
      await mkdir(join(tmpRoot, base.slug, 'conversation-outputs', base.conversationId), { recursive: true });
      await symlink(outside, runsDir);
      expect(
        listWorkspaceOutputs(ctx, { slug: base.slug, conversationId: base.conversationId, limit: 10 }),
      ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('13. SSE 消费端分页重放 >128 条流事件无遗漏', async () => {
    const a = await s.agent();
    const { runId } = await s.run(a.id, { runId: T.u('sse-150') });
    for (let i = 0; i < 150; i += 1) {
      await publishRun(runId, { type: 'text_delta', text: `chunk-${i};` });
    }
    await publishRun(runId, { type: 'run_finished', status: 'succeeded' });
    await s.sql("update agent_runs set status='succeeded', ended_at=now() where id=$1", [runId]);
    const res = await fetch(`${baseUrl}/api/chat/${runId}/events`, { headers: { cookie: s.cookie } });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('chunk-0;');
    expect(body).toContain('chunk-127;');
    expect(body).toContain('chunk-128;');
    expect(body).toContain('chunk-149;');
    expect(body.match(/"type":"text_delta"/g)).toHaveLength(150);
    expect(body.match(/"type":"run_finished"/g)).toHaveLength(1);
  });
});
