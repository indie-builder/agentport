import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { messageText, selectReviewWindow } from '@agentport/core';
import { newId, repo } from '@agentport/db';
import type { Channel, MemoryReview } from '@agentport/shared';

import { getQueue } from '../src/queue/producer.js';
import { type IdObj, startSuite, T, type TestSuite } from './helpers.js';

const ready = (await T.ready) && (await T.idle);

describe.skipIf(!ready)('api scalability hardening (memory-reviews, channels list audit, knowledge folders)', () => {
  let s: TestSuite;
  let knowledgeDir: string;
  let embUrl: string;

  beforeAll(async () => {
    knowledgeDir = await mkdtemp(join(tmpdir(), 'api-scalability-'));
    s = await startSuite({ KNOWLEDGE_DIR: knowledgeDir });
    embUrl = s.mock('/embeddings', () => Response.json({ data: [] }));
  });

  afterAll(async () => {
    await T.rmJobs(getQueue(), s.tr.runs);
    await s.close();
    await rm(knowledgeDir, { recursive: true, force: true });
  });

  const addMsg = async (
    conversationId: string,
    role: 'user' | 'assistant' | 'tool',
    content: unknown,
    createdAt: Date,
  ) => {
    const id = newId('message');
    await s.sql(
      'insert into messages (id, conversation_id, role, content, created_at) values ($1, $2, $3, $4::jsonb, $5)',
      [id, conversationId, role, JSON.stringify(content), createdAt.toISOString()],
    );
    return id;
  };

  it('1. countReviewWindowMessages matches selectReviewWindow and memoryReviewsRouter.list batches cleanly', async () => {
    const rev = await s.account('admin');
    const a = await s.agent();
    const cid1 = await s.conv(a.id, '窗口计数测试一', rev.businessId);
    const cid2 = await s.conv(a.id, '窗口计数测试二', rev.businessId);
    const base = Date.now() - 60_000;
    const t = (offsetMs: number) => new Date(base + offsetMs);

    const m1 = await addMsg(cid1, 'user', { type: 'text', text: 'hello' }, t(0));
    const m2 = await addMsg(cid1, 'tool', { type: 'tool_use', name: 'ls' }, t(10));
    const m3 = await addMsg(cid1, 'assistant', { type: 'text', text: '' }, t(20));
    await addMsg(
      cid1,
      'assistant',
      [
        { type: 'text', text: '' },
        { type: 'text', text: '' },
      ],
      t(30),
    );
    const m5 = await addMsg(cid1, 'assistant', [{ type: 'text', text: '' }], t(40));
    const m6 = await addMsg(cid1, 'user', [{ type: 'image' }, { type: 'text', text: 'world' }], t(50));
    const m7 = await addMsg(cid1, 'assistant', { type: 'text', text: 'done' }, t(60));
    const n1 = await addMsg(cid2, 'user', { type: 'text', text: 'second conv' }, t(70));

    const allRows = await repo.chat.listMessages(s.app.db, cid1);
    const jsMsgs = allRows.map((r) => ({ id: r.id, role: r.role, text: messageText(r.content) ?? '' }));
    const jsCount = (src: repo.chat.ReviewWindowSpec) => {
      if (src.conversationId !== cid1) return src.conversationId === cid2 ? 1 : 0;
      const win = selectReviewWindow(jsMsgs, src);
      return win.kind === 'missing' || win.from > win.through ? 0 : win.messages.length;
    };

    const specs: repo.chat.ReviewWindowSpec[] = [
      { conversationId: cid1 },
      { conversationId: cid1, fromMessageId: m2, throughMessageId: m6 },
      { conversationId: cid1, fromMessageId: m1, throughMessageId: m1 },
      { conversationId: cid1, fromMessageId: m3, throughMessageId: m5 },
      { conversationId: cid1, fromMessageId: m6, throughMessageId: m2 },
      { conversationId: cid1, fromMessageId: 'msg_missing_from', throughMessageId: m7 },
      { conversationId: cid1, fromMessageId: m1, throughMessageId: 'msg_missing_through' },
      { conversationId: cid1, fromMessageId: m2, throughMessageId: m6 },
      { conversationId: cid2, fromMessageId: n1, throughMessageId: n1 },
      { conversationId: 'conv_missing' },
    ];
    expect(await repo.chat.countReviewWindowMessages(s.app.db, [])).toEqual([]);
    const sqlCounts = await repo.chat.countReviewWindowMessages(s.app.db, specs);
    expect(sqlCounts).toEqual(specs.map(jsCount));
    expect(sqlCounts).toEqual([4, 2, 1, 1, 0, 0, 0, 2, 1, 0]);

    const titles = await repo.chat.getConversationTitles(s.app.db, [cid1, cid2, cid1, 'conv_missing']);
    expect(titles.get(cid1)).toBe('窗口计数测试一');
    expect(titles.get(cid2)).toBe('窗口计数测试二');
    expect(titles.has('conv_missing')).toBe(false);

    const idemKey = crypto.randomUUID();
    const req = {
      modelAgentId: a.id,
      target: { kind: 'personal' },
      sources: [
        { conversationId: cid1, fromMessageId: m1, throughMessageId: m6 },
        { conversationId: cid2, fromMessageId: n1, throughMessageId: n1 },
      ],
    };
    const cli = rev.api.with({ 'idempotency-key': idemKey });
    const { runId } = await cli.post<{ runId: string }>('memory-reviews', req, 202);
    s.tr.runs.push(runId);
    // Replay with same idempotency key must keep a single deduped audit entry.
    const replay = await cli.post<{ runId: string }>('memory-reviews', req, 202);
    expect(replay.runId).toBe(runId);
    const revAudits = await s.sql<{ id: string }>(
      "select id from audit_log where action = 'review.created' and target = $1",
      [runId],
    );
    expect(revAudits).toHaveLength(1);

    const list = await rev.api.get<{ items: MemoryReview[] }>('memory-reviews');
    const item = list.items.find((r) => r.runId === runId);
    expect(item?.sources).toEqual([
      { conversationId: cid1, title: '窗口计数测试一', messageCount: 3 },
      { conversationId: cid2, title: '窗口计数测试二', messageCount: 1 },
    ]);
    const detail = await rev.api.get<MemoryReview>(`memory-reviews/${runId}`);
    expect(detail.sources).toEqual([
      { conversationId: cid1, title: '窗口计数测试一', messageCount: 3 },
      { conversationId: cid2, title: '窗口计数测试二', messageCount: 1 },
    ]);
  });

  it('2. channelsRouter.list writes a single summary cross-user audit while detail keeps per-channel audit', async () => {
    const [ownerA, ownerB, admin] = await Promise.all([s.account('user'), s.account('user'), s.account('admin')]);
    const ch1 = await ownerA.api.post<Channel>('channels', { name: T.u('ch-a1') });
    const ch2 = await ownerA.api.post<Channel>('channels', { name: T.u('ch-a2') });
    const ch3 = await ownerB.api.post<Channel>('channels', { name: T.u('ch-b1') });
    const chOwn = await admin.api.post<Channel>('channels', { name: T.u('ch-own') });
    s.tr.channels.push(ch1.id, ch2.id, ch3.id, chOwn.id);

    for (const [owner, chId] of [
      [ownerA, ch1.id],
      [ownerA, ch2.id],
      [ownerB, ch3.id],
    ] as const) {
      await owner.api.post(`channels/${chId}/members`, { businessId: admin.businessId, role: 'member' });
    }

    const beforeList = new Date().toISOString();
    const adminPage = await admin.api.get<{ items: Channel[] }>('channels?limit=50');
    const listedIds = adminPage.items.map((x) => x.id);
    expect(listedIds).toContain(ch1.id);
    expect(listedIds).toContain(ch2.id);
    expect(listedIds).toContain(ch3.id);
    expect(listedIds).toContain(chOwn.id);

    const listAudits = await s.sql<{
      target: string | null;
      subject_business_id: string | null;
      detail: Record<string, string | null> | null;
    }>(
      "select target, subject_business_id, detail from audit_log where actor = $1 and action = 'access.cross_user.conversations.read' and created_at >= $2::timestamptz order by chain_seq asc",
      [admin.businessId, beforeList],
    );
    expect(listAudits).toHaveLength(1);
    expect(listAudits[0]?.target).toBe('channels:list');
    expect(listAudits[0]?.subject_business_id).toBeNull();
    expect(listAudits[0]?.detail?.count).toBe('3');
    const auditedIds = (listAudits[0]?.detail?.channelIds ?? '').split(',').sort();
    expect(auditedIds).toEqual([ch1.id, ch2.id, ch3.id].sort());
    const auditedOwners = (listAudits[0]?.detail?.subjectBusinessIds ?? '').split(',').sort();
    expect(auditedOwners).toEqual([ownerA.businessId, ownerB.businessId].sort());

    // Single foreign owner sets subjectBusinessId directly on the summary audit row.
    const admin2 = await s.account('admin');
    await ownerA.api.post(`channels/${ch1.id}/members`, { businessId: admin2.businessId, role: 'member' });
    const beforeSingleOwner = new Date().toISOString();
    await admin2.api.get<{ items: Channel[] }>('channels?limit=50');
    const singleAudits = await s.sql<{ target: string | null; subject_business_id: string | null }>(
      "select target, subject_business_id from audit_log where actor = $1 and action = 'access.cross_user.conversations.read' and created_at >= $2::timestamptz",
      [admin2.businessId, beforeSingleOwner],
    );
    expect(singleAudits).toHaveLength(1);
    expect(singleAudits[0]?.target).toBe('channels:list');
    expect(singleAudits[0]?.subject_business_id).toBe(ownerA.businessId);

    // Non-admin listing own channels writes zero cross-user audit rows.
    const beforeUserList = new Date().toISOString();
    await ownerA.api.get<{ items: Channel[] }>('channels?limit=50');
    const userAudits = await s.sql<{ id: string }>(
      "select id from audit_log where actor = $1 and action = 'access.cross_user.conversations.read' and created_at >= $2::timestamptz",
      [ownerA.businessId, beforeUserList],
    );
    expect(userAudits).toHaveLength(0);

    // Single-channel detail still writes a per-channel cross-user audit.
    const beforeDetail = new Date().toISOString();
    await admin.api.get(`channels/${ch1.id}`);
    const detailAudits = await s.sql<{ target: string | null; subject_business_id: string | null }>(
      "select target, subject_business_id from audit_log where actor = $1 and action = 'access.cross_user.conversations.read' and target = $2 and created_at >= $3::timestamptz",
      [admin.businessId, ch1.id, beforeDetail],
    );
    expect(detailAudits).toHaveLength(1);
    expect(detailAudits[0]?.subject_business_id).toBe(ownerA.businessId);

    // Duplicate clientMessageId postMessage keeps a single deduped channel.message.posted audit row.
    const cid = crypto.randomUUID();
    const m1 = await ownerA.api.post<IdObj>(`channels/${ch1.id}/messages`, { body: 'idem msg', clientMessageId: cid });
    const m2 = await ownerA.api.post<IdObj>(
      `channels/${ch1.id}/messages`,
      { body: 'idem msg', clientMessageId: cid },
      200,
    );
    expect(m2.id).toBe(m1.id);
    const msgAudits = await s.sql<{ id: string }>(
      "select id from audit_log where action = 'channel.message.posted' and target = $1",
      [m1.id],
    );
    expect(msgAudits).toHaveLength(1);
  });

  it('3. knowledge.bases.folders returns all folders in one query matching listAllFolders', async () => {
    const p = await s.post<IdObj>('knowledge/model-profiles', {
      kind: 'embedding',
      name: T.u('emb-f'),
      endpointUrl: embUrl,
      model: 'test-emb',
    });
    s.tr.profiles.push(p.id);
    const b = await s.post<IdObj>('knowledge/bases', {
      slug: T.u('kb-f'),
      name: '目录单查测试库',
      embeddingProfileId: p.id,
    });
    s.tr.bases.push(b.id);
    const kb = `knowledge/bases/${b.id}`;

    const rootA = await s.post<IdObj>(`${kb}/folders`, { name: 'alpha' });
    const childB = await s.post<IdObj>(`${kb}/folders`, { name: 'beta', parentId: rootA.id });
    const rootC = await s.post<IdObj>(`${kb}/folders`, { name: 'gamma' });

    const viaApi = await s.get<Array<{ id: string; parentId: string | null; name: string; path: string }>>(
      `${kb}/folders`,
    );
    const viaRepo = await repo.knowledge.listAllFolders(s.app.db, b.id);
    expect(viaApi.map((f) => ({ id: f.id, parentId: f.parentId, name: f.name, path: f.path }))).toEqual([
      { id: rootA.id, parentId: null, name: 'alpha', path: '/alpha' },
      { id: childB.id, parentId: rootA.id, name: 'beta', path: '/alpha/beta' },
      { id: rootC.id, parentId: null, name: 'gamma', path: '/gamma' },
    ]);
    expect(viaApi.map((f) => f.id)).toEqual(viaRepo.map((f) => f.id));
    await s.del(kb);
  });
});
