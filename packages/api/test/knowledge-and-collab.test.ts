import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { newId, repo } from '@agentport/db';
import type { Channel, KnowledgeFaq } from '@agentport/shared';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

import { searchKnowledge } from '../src/modules/knowledge/retrieval.js';
import { getEvalQueue, getQueue } from '../src/queue/producer.js';
import { getScheduleQueue } from '../src/queue/schedule.js';
import { type IdObj, startSuite, T, type TestSuite } from './helpers.js';

const ready = (await T.ready) && (await T.idle);
const vectorFor = (text: string) => {
  const v = Array.from({ length: 1024 }, () => 0);
  v[0] = text.includes('令牌') || text.includes('token') ? 1 : 0.01;
  return v;
};

describe.skipIf(!ready)('knowledge, channels, evals, schedules, notifications and health', () => {
  let s: TestSuite;
  let knowledgeDir: string;
  let embUrl: string;
  const evalRunIds: string[] = [];

  beforeAll(async () => {
    knowledgeDir = await mkdtemp(join(tmpdir(), 'knowledge-collab-'));
    s = await startSuite({ KNOWLEDGE_DIR: knowledgeDir });
    embUrl = s.mock('/embeddings', async (req) => {
      const { input } = (await req.json()) as { input: string[] };
      return Response.json({ data: input.map((t) => ({ embedding: vectorFor(t) })) });
    });
  });

  afterAll(async () => {
    const schedQ = getScheduleQueue(s.cfg.REDIS_URL, s.cfg.NODE_ENV);
    for (const id of s.tr.schedules) await schedQ.removeJobScheduler(id).catch(() => undefined);
    await T.rmJobs(getEvalQueue(), evalRunIds);
    await T.rmJobs(getQueue(), s.tr.runs);
    if (s.tr.channels.length) {
      const arr = s.app.client.array(s.tr.channels, 'TEXT');
      const q = 'select id from agent_runs where channel_id=any($1::text[])';
      const ids = (await s.sql<IdObj>(q, [arr]).catch(() => [])).map((r) => r.id);
      await T.rmJobs(getQueue(), ids);
    }
    await s.close();
    await rm(knowledgeDir, { recursive: true, force: true });
  });

  const newKb = async () => {
    const pBody = { kind: 'embedding', name: T.u('emb'), endpointUrl: embUrl, model: 'test-emb' };
    const p = await s.post<IdObj>('knowledge/model-profiles', pBody);
    s.tr.profiles.push(p.id);
    const bBody = { slug: T.u('kb'), name: '测试知识库', embeddingProfileId: p.id };
    const b = await s.post<IdObj>('knowledge/bases', bBody);
    s.tr.bases.push(b.id);
    return { pid: p.id, bid: b.id, kb: `knowledge/bases/${b.id}` };
  };

  it('1. 知识库 CRUD、文档上传、检索与引用读取', async () => {
    const { pid, bid, kb } = await newKb();
    await T.has(s.patch(kb, { name: '更新后知识库' }), { name: '更新后知识库' });
    const content = '访问 令牌 必须 每周 轮换 以 保障 安全';
    const dataBase64 = Buffer.from(content).toString('base64');
    type DocJob = { documentId: string; jobId: string };
    const up = { filename: 'security.md', mimeType: 'text/markdown', dataBase64 };
    const { documentId: did, jobId } = await s.put<DocJob>(`${kb}/documents/upload`, up, 202);
    await s.sql("update knowledge_jobs set status='succeeded', ended_at=now() where id=$1", [jobId]);
    const [vid, cid, cid2] = [`kdv_${did.slice(4)}`, `kchk_${did.slice(4)}`, `kchk2_${did.slice(4)}`];
    await s.sql(
      "insert into knowledge_document_versions (id, document_id, version, blob_sha256, markdown_sha256, original_filename, mime_type, size_bytes, parse_status, page_map, images, embedding_profile_id) values ($1, $2, 1, $3, $3, 'security.md', 'text/markdown', $4, 'parsed', '[]', '[]', $5)",
      [vid, did, 'a'.repeat(64), Buffer.byteLength(content), pid],
    );
    await s.sql(
      "insert into knowledge_chunks (id, base_id, document_id, version_id, ordinal, parent_ordinal, kind, content, search_text, embedding) values ($1, $2, $3, $4, 0, 1, 'text', $5, $5, $6::vector), ($7, $2, $3, $4, 1, 1, 'text', '补充父段内容', '补充父段内容', $8::vector)",
      [cid, bid, did, vid, content, `[${vectorFor(content).join(',')}]`, cid2, `[${vectorFor('other').join(',')}]`],
    );
    const qDoc = "update knowledge_documents set status='ready', current_version_id=$2 where id=$1";
    await s.sql(qDoc, [did, vid]);
    type SRes = {
      hits: Array<{ documentId: string; chunkId: string; parentContent: string | null }>;
      degraded: boolean;
    };
    const res = await s.get<SRes>(`${kb}/search?q=${T.enc('令牌')}`);
    expect(res.degraded).toBe(false);
    const hit = res.hits.find((h) => h.documentId === did && h.chunkId === cid);
    expect(hit).toBeDefined();
    expect(hit?.parentContent).toContain('补充父段内容');
    await T.has(s.get(`knowledge/documents/${did}/chunks`), {
      items: [
        { id: cid, content },
        { id: cid2, content: '补充父段内容' },
      ],
    });
    await T.has(s.get(`knowledge/versions/${vid}/details`), { originalFilename: 'security.md' });
    await s.del(kb);
  });

  it('2. 知识库 FAQ 与 Wiki 维护接口闭环', async () => {
    const { bid, kb } = await newKb();
    const f0 = { question: '如何申请沙盒权限？', similarQuestions: ['沙盒权限怎么开通'] };
    const f1 = { negativeQuestions: ['如何注销账号'], answers: ['提交工单后由管理员审批开通。'] };
    const faq: KnowledgeFaq = { ...f0, ...f1, answerStrategy: 'all', isRecommended: true };
    type DocJob = { documentId: string; jobId: string };
    const { documentId: fid, jobId } = await s.post<DocJob>(`${kb}/faqs`, { faq }, 202);
    const fu = `knowledge/faqs/${fid}`;
    const draftId = (await s.get<{ draftVersion: IdObj | null }>(fu)).draftVersion?.id;
    expect(draftId).toBeTruthy();
    await s.sql(
      `insert into knowledge_chunks (id, base_id, document_id, version_id, ordinal, kind, content, search_text, metadata) values ($1, $2, $3, $4, 0, 'text', '沙盒权限申请说明', '沙盒权限申请说明', '{"answerOrdinal":0,"faqRole":"standard"}'::jsonb)`,
      [`kchk_${T.u('faq')}`, bid, fid, draftId],
    );
    await s.sql("update knowledge_jobs set status='succeeded', ended_at=now() where id=$1", [jobId]);
    const pub = { versionId: draftId, expectedVersionId: null };
    await T.has(s.post(`${fu}/publish`, pub, 200), { status: 'ready', currentVersionId: draftId });
    const page = await s.post<IdObj>(`${kb}/wiki-pages`, { slug: T.u('wiki'), title: '运维手册' });
    const wu = `knowledge/wiki-pages/${page.id}`;
    await s.patch(wu, { markdown: '# 运维手册 v1\n\n详细操作步骤' });
    const wv = (await s.get<{ versions: IdObj[] }>(wu)).versions[0]?.id;
    expect(wv).toBeTruthy();
    const wWant = { status: 'published', currentVersionId: wv };
    await T.has(s.post(`${wu}/publish`, { versionId: wv }, 200), wWant);
  });

  it('3. 频道创建、绑定专家、普通消息不触发、@专家 触发运行与频道隔离', async () => {
    const [owner, outsider] = await Promise.all([s.account('user'), s.account('user')]);
    const ag = await s.agent();
    const mUrl = `agents/${ag.id}/members/${T.enc(owner.businessId)}`;
    await s.put(mUrl, { canUse: true, canMaintain: false });
    const ch = await owner.api.post<Channel>('channels', { name: T.u('channel') });
    s.tr.channels.push(ch.id);
    const cu = `channels/${ch.id}`;
    await owner.api.post(`${cu}/agents`, { agentId: ag.id, autoWakeOnAll: false });
    await owner.api.post(`${cu}/messages`, { body: '普通讨论消息，不点名专家' });
    expect(await s.sql('select id from agent_runs where channel_id=$1', [ch.id])).toHaveLength(0);
    await owner.api.post(`${cu}/messages`, { body: '请协助排查', mentions: [ag.id] });
    const runs = await s.sql('select id, agent_id from agent_runs where channel_id=$1', [ch.id]);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.agent_id).toBe(ag.id);
    for (const nonMember of [outsider.api, s]) await nonMember.prob('GET', cu, 'NOT_FOUND');
  });

  it('4. 评估（Eval）数据集/用例 CRUD、触发跑批、取消与结果导出', async () => {
    const ag = await s.agent();
    await s.post(`agents/${ag.id}/publish`, { note: 'for eval' }, 200);
    const ec0 = { agentId: ag.id, name: '基础问答用例', prompt: '输出 OK', expectation: 'OK' };
    const ec = await s.post<IdObj>('eval/cases', { ...ec0, judgeMode: 'contains' });
    const upd = { name: '基础问答用例-更新' };
    await T.has(s.patch(`eval/cases/${ec.id}`, upd), upd);
    const run = await s.post<{ evalRunId: string }>('eval/runs', { agentId: ag.id }, 202);
    const eid = run.evalRunId;
    evalRunIds.push(eid);
    const eu = `eval/runs/${eid}`;
    expect(await s.post(`${eu}/cancel`, undefined, 202)).toEqual({ ok: true });
    await T.has(s.get(eu), { evalRun: { status: 'cancelled' } });
    const exp = await s.raw('GET', `${eu}/export`, undefined, 200);
    expect(exp.headers.get('content-disposition')).toContain('eval-result.json');
    const want = { format: 'agentport/eval-run@1', evalRun: { id: eid, status: 'cancelled' } };
    expect(exp.json()).toMatchObject(want);
    await s.del(`eval/cases/${ec.id}`);
  });

  it('5. 定时任务（Schedule）CRUD、触发与暂停/恢复', async () => {
    const ag = await s.agent();
    const s0 = { agentId: ag.id, name: T.u('daily-digest'), cron: '*/10 * * * *' };
    const sched = await T.has(s.post<IdObj>('schedules', { ...s0, prompt: '生成巡检日报' }), {
      enabled: true,
      nextDueAt: T.s,
    });
    s.tr.schedules.push(sched.id);
    const su = `schedules/${sched.id}`;
    const q = getScheduleQueue(s.cfg.REDIS_URL, s.cfg.NODE_ENV);
    expect(await q.getJobScheduler(sched.id)).toBeDefined();
    await T.has(s.patch(su, { enabled: false }), { enabled: false, nextDueAt: null });
    expect(await q.getJobScheduler(sched.id)).toBeUndefined();
    await T.has(s.patch(su, { enabled: true }), { nextDueAt: T.s });
    const r0 = { status: 'failed' as const, trigger: 'schedule' as const, scheduleId: sched.id };
    const { runId: rId } = await s.run(ag.id, { ...r0, endedAt: new Date() });
    const retried = await T.has(s.post<IdObj>(`${su}/runs/${rId}/retry`), { status: 'queued' });
    s.tr.runs.push(retried.id);
    await s.del(su);
    expect(await q.getJobScheduler(sched.id)).toBeUndefined();
  });

  it('6. 通知列表（按 businessId 隔离）、标为已读与全部已读', async () => {
    const [uA, uB] = await Promise.all([s.account('user'), s.account('user')]);
    const rows = [
      [uA.businessId, 'A 的通知 1', '详情 1', 'notif-a1'],
      [uA.businessId, 'A 的通知 2', '详情 2', 'notif-a2'],
      [uB.businessId, 'B 的私密通知', '详情 B', 'notif-b1'],
    ] as const;
    for (const [businessId, title, body, src] of rows) {
      const n0 = { businessId, kind: 'schedule_failed' as const, title, body, link: '/schedules' };
      await repo.notifications.createNotification(s.app.db, { ...n0, sourceId: T.u(src) });
    }
    type NList = { items: Array<{ id: string; title: string }>; unreadCount: number };
    const bodyA = await uA.api.get<NList>('notifications');
    expect(bodyA.unreadCount).toBe(2);
    expect(bodyA.items.map((n) => n.title).sort()).toEqual(['A 的通知 1', 'A 的通知 2']);
    const fid = bodyA.items[0]?.id ?? '';
    await uB.api.prob('POST', `notifications/${fid}/read`, 'NOT_FOUND');
    await T.has(uA.api.post(`notifications/${fid}/read`, undefined, 200), { unreadCount: 1 });
    await T.has(uA.api.post('notifications/read-all', undefined, 200), { unreadCount: 0 });
    await T.has(uB.api.get('notifications/unread-count'), { unreadCount: 1 });
  });

  it('7. 健康检查（/health）与 OpenAPI 契约文档（/api/openapi.json）', async () => {
    expect(await s.anon.get('/health/live')).toEqual({ status: 'ok' });
    await T.has(s.anon.get('/health/ready'), { status: 'ok', db: 'ok' });
    for (const url of ['/health/metrics', '/api/openapi.json']) await s.anon.prob('GET', url, 'UNAUTHORIZED');
    await T.has(s.get('/health/metrics'), { db: { connected: true }, redis: { pingMs: T.n } });
    const paths = { '/agents': T.o, '/servers': T.o };
    const doc = { openapi: expect.stringMatching(/^3\.1\./), servers: [{ url: '/api' }], paths };
    await T.has(s.get('openapi.json'), doc);
  });

  it('8. 频道 SSE 批量消息发送与权限移除即时拦截', async () => {
    const [owner, member] = await Promise.all([s.account('user'), s.account('user')]);
    const ch = await owner.api.post<Channel>('channels', { name: T.u('sse-ch') });
    s.tr.channels.push(ch.id);
    const cu = `channels/${ch.id}`;
    await owner.api.post(`${cu}/members`, { businessId: member.businessId, role: 'member' });
    for (let i = 1; i <= 5; i += 1) await owner.api.post(`${cu}/messages`, { body: `批量频道消息 ${i}` });

    const loginRes = await s.anon.raw(
      'POST',
      'auth/login',
      { username: member.username, password: member.password },
      200,
    );
    const authCookie = loginRes.cookies[0];
    if (!authCookie) throw new Error('missing member login cookie');
    const baseUrl = s.listen();
    const ac = new AbortController();
    const res = await fetch(`${baseUrl}/api/${cu}/events?after=0`, {
      headers: { cookie: `${authCookie.name}=${authCookie.value}` },
      signal: ac.signal,
    });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let collected = '';
    while (!collected.includes('批量频道消息 5')) {
      const { value, done } = await reader.read();
      if (done) break;
      collected += dec.decode(value, { stream: true });
    }
    for (let i = 1; i <= 5; i += 1) expect(collected).toContain(`批量频道消息 ${i}`);

    // 移除成员权限后再发消息，频道 SSE 推送 error FORBIDDEN 并终止流
    await owner.api.del(`${cu}/members/${T.enc(member.businessId)}`);
    await owner.api.post(`${cu}/messages`, { body: '移除后不应下发的消息' });
    let tail = '';
    for (let round = 0; round < 30; round += 1) {
      const next = await Promise.race([reader.read(), Bun.sleep(100).then(() => ({ value: undefined, done: false }))]);
      if (next.value) tail += dec.decode(next.value, { stream: true });
      if (next.done || tail.includes('FORBIDDEN')) break;
    }
    ac.abort();
    expect(tail).toContain('FORBIDDEN');
    expect(tail).not.toContain('移除后不应下发的消息');
  });

  it('9. 知识库 editDocumentChunks 无全量 returning 回归与 vecRows EXPLAIN (ANALYZE, BUFFERS) <= 6ms', async () => {
    const { pid, bid, kb } = await newKb();
    const content = '第一段初始内容';
    const up = {
      filename: 'chunks.md',
      mimeType: 'text/markdown',
      dataBase64: Buffer.from(content).toString('base64'),
    };
    const { documentId: did, jobId } = await s.put<{ documentId: string; jobId: string }>(
      `${kb}/documents/upload`,
      up,
      202,
    );
    await s.sql("update knowledge_jobs set status='succeeded', ended_at=now() where id=$1", [jobId]);
    const [vid, cid] = [`kdv_${did.slice(4)}`, `kchk_${did.slice(4)}`];
    await s.sql(
      "insert into knowledge_document_versions (id, document_id, version, blob_sha256, markdown_sha256, original_filename, mime_type, size_bytes, parse_status, page_map, images, embedding_profile_id) values ($1, $2, 1, $3, $3, 'chunks.md', 'text/markdown', $4, 'parsed', '[]', '[]', $5)",
      [vid, did, 'b'.repeat(64), Buffer.byteLength(content), pid],
    );
    await repo.knowledge.insertChunks(s.app.db, {
      baseId: bid,
      documentId: did,
      versionId: vid,
      folderId: null,
      chunks: [
        {
          ordinal: 0,
          kind: 'text',
          heading: null,
          content,
          searchText: content,
          embedding: vectorFor(content),
          pageFrom: null,
          pageTo: null,
          tokenCount: 6,
        },
      ],
    });
    await s.sql("update knowledge_documents set status='ready', current_version_id=$2 where id=$1", [did, vid]);
    const list1 = await s.get<{ items: Array<{ id: string; content: string }> }>(`knowledge/documents/${did}/chunks`);
    expect(list1.items).toHaveLength(1);
    const firstChunkId = list1.items[0]?.id ?? cid;

    const added = await s.post<{
      document: { currentVersionId: string };
      chunk: { id: string; content: string } | null;
    }>(
      `knowledge/documents/${did}/chunks`,
      { expectedVersionId: vid, content: '新增分段内容', heading: '补充', enabled: true },
      201,
    );
    expect(added.chunk?.content).toBe('新增分段内容');
    const v2 = added.document.currentVersionId;
    const patched = await s.patch<{
      document: { currentVersionId: string };
      chunk: { id: string; content: string } | null;
    }>(`knowledge/chunks/${added.chunk?.id}`, { expectedVersionId: v2, content: '修改后分段内容' });
    expect(patched.chunk?.content).toBe('修改后分段内容');
    const v3 = patched.document.currentVersionId;
    const removed = await s.raw('DELETE', `knowledge/chunks/${patched.chunk?.id}`, { expectedVersionId: v3 }, 200);
    expect(removed.json<{ chunk: unknown }>()).toMatchObject({ chunk: null });
    expect(firstChunkId).toBeTruthy();

    // Seed 2,200 chunks in targetBase + 6,600 chunks in distractor bases (8,800 total) and check EXPLAIN (ANALYZE, BUFFERS)
    const distractorBases = await Promise.all([newKb(), newKb(), newKb()]);
    const allBases = [bid, ...distractorBases.map((d) => d.bid)];
    const docIds: string[] = [];
    const verIds: string[] = [];
    const docBaseIds: string[] = [];
    for (const baseId of allBases) {
      for (let d = 0; d < 10; d += 1) {
        docIds.push(newId('knowledgeDocument'));
        verIds.push(newId('knowledgeVersion'));
        docBaseIds.push(baseId);
      }
    }
    await s.sql(
      "insert into knowledge_documents (id, base_id, title, source_type, content_kind, mime_type, status, current_version_id) select d, b, 'Doc ' || idx, 'upload', 'document', 'text/markdown', 'ready', null from unnest($1::text[], $2::text[]) with ordinality as t(d, b, idx)",
      [s.app.client.array(docIds, 'TEXT'), s.app.client.array(docBaseIds, 'TEXT')],
    );
    await s.sql(
      "insert into knowledge_document_versions (id, document_id, version, blob_sha256, markdown_sha256, original_filename, mime_type, size_bytes, parse_status, embedding_profile_id) select v, d, 1, repeat('c', 64), repeat('c', 64), 'd.md', 'text/markdown', 10, 'parsed', $3 from unnest($1::text[], $2::text[]) as t(v, d)",
      [s.app.client.array(verIds, 'TEXT'), s.app.client.array(docIds, 'TEXT'), pid],
    );
    await s.sql(
      'update knowledge_documents set current_version_id = t.v from unnest($1::text[], $2::text[]) as t(d, v) where id = t.d',
      [s.app.client.array(docIds, 'TEXT'), s.app.client.array(verIds, 'TEXT')],
    );
    const orthoVecs = Array.from({ length: 20 }, (_, k) => {
      const arr = Array.from({ length: 1024 }, (__, j) => (k === 0 ? (j === 0 ? 1 : 0) : j % 20 === k ? 1 : 0));
      return `[${arr.join(',')}]`;
    });
    const bulkChunkIds = Array.from({ length: 8800 }, () => newId('knowledgeChunk'));
    await s.sql(
      "with vecs as (select idx, v::vector as vec from unnest($1::text[]) with ordinality as u(v, idx)), docs as (select d, v, b, idx from unnest($2::text[], $3::text[], $4::text[]) with ordinality as t(d, v, b, idx)) insert into knowledge_chunks (id, base_id, document_id, version_id, ordinal, index_role, kind, heading, content, search_text, embedding, enabled) select c.cid, docs.b, docs.d, docs.v, ((c.ord - 1) % 220), 'leaf', 'text', 'h', '令牌内容 ' || c.ord, '令牌内容 ' || c.ord, vecs.vec, true from unnest($5::text[]) with ordinality as c(cid, ord) join docs on docs.idx = ((c.ord - 1) / 220) + 1 join vecs on vecs.idx = case when c.ord <= 10 then 1 else ((c.ord - 1) % 19) + 2 end",
      [
        s.app.client.array(orthoVecs, 'TEXT'),
        s.app.client.array(docIds, 'TEXT'),
        s.app.client.array(verIds, 'TEXT'),
        s.app.client.array(docBaseIds, 'TEXT'),
        s.app.client.array(bulkChunkIds, 'TEXT'),
      ],
    );
    await s.sql('analyze knowledge_chunks; analyze knowledge_documents; analyze knowledge_document_versions');

    const dialect = new PgDialect();
    const captured: Array<{ sql: string; params: unknown[] }> = [];
    let txUsed = false;
    const origExec = s.app.db.execute.bind(s.app.db);
    const wrappedDb = Object.assign(Object.create(s.app.db), {
      execute: (q: SQL) => {
        const built = dialect.sqlToQuery(q);
        if (built.sql.includes('<=>')) captured.push(built);
        return origExec(q);
      },
      transaction: () => {
        txUsed = true;
        throw new Error('vecRows should not wrap query in transaction');
      },
    });

    const searchRes = await searchKnowledge(
      wrappedDb,
      bid,
      { q: '令牌', folders: [], tags: [], limit: 10, rerank: false },
      { secretKey: s.cfg.APP_SECRET_KEY },
    );
    expect(searchRes.degraded).toBe(false);
    expect(searchRes.hits.length).toBeGreaterThan(0);
    expect(txUsed).toBe(false);
    const vecQ = captured[0];
    if (!vecQ) throw new Error('expected captured vecRows query');

    const explainRows = await s.sql<{ 'QUERY PLAN': string }>(`explain (analyze, buffers) ${vecQ.sql}`, vecQ.params);
    const planText = explainRows.map((r) => r['QUERY PLAN']).join('\n');
    expect(planText).not.toContain('Subquery Scan');
    const execMatch = /Execution Time:\s*([\d.]+)\s*ms/.exec(planText);
    const execMs = execMatch ? Number(execMatch[1]) : Number.POSITIVE_INFINITY;
    const hitMatch = /Buffers: shared hit=(\d+)(?: read=(\d+))?/.exec(planText);
    const buffers = hitMatch ? Number(hitMatch[1]) + Number(hitMatch[2] ?? 0) : Number.POSITIVE_INFINITY;
    expect(execMs).toBeLessThanOrEqual(6);
    expect(buffers).toBeLessThanOrEqual(8200);

    for (const b of [kb, ...distractorBases.map((d) => d.kb)]) await s.del(b);
  });
});
