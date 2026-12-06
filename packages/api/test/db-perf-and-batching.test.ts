import { afterAll, beforeAll, describe, expect, it } from 'bun:test';

import { isAppError } from '@agentport/core';
import { newId, repo, schema } from '@agentport/db';
import { type Agent, type AgentDefinition, memoryPolicySchema } from '@agentport/shared';
import { eq, inArray, sql } from 'drizzle-orm';

import { getScheduleQueue } from '../src/queue/schedule.js';
import { type IdObj, startSuite, T, type TestSuite } from './helpers.js';

const ready = (await T.ready) && (await T.idle);

const makeDef = (agent: Agent, tag: string): AgentDefinition => ({
  agent: { ...agent, name: tag, publishedVersion: 1, publishedAt: new Date().toISOString() },
  rules: [],
  outputStyles: [],
  workflows: [],
  hooks: { enabled: false, config: null, files: [] },
  memoryPolicy: memoryPolicySchema.parse({}),
  resources: { servers: [], skills: [], plugins: [], subAgents: [], runtimeEnvironment: null },
});

describe.skipIf(!ready)('DB perf, index governance, batching and query edge cases', () => {
  let s: TestSuite;
  const deptIds: string[] = [];
  const budgetIds: string[] = [];
  const providerIds: string[] = [];
  const skillIds: string[] = [];

  beforeAll(async () => {
    s = await startSuite();
  });

  afterAll(async () => {
    const schedQ = getScheduleQueue(s.cfg.REDIS_URL, s.cfg.NODE_ENV);
    for (const id of s.tr.schedules) await schedQ.removeJobScheduler(id).catch(() => undefined);
    if (budgetIds.length > 0)
      await s.app.db.delete(schema.budgetLimits).where(inArray(schema.budgetLimits.id, budgetIds));
    if (deptIds.length > 0) await s.app.db.delete(schema.departments).where(inArray(schema.departments.id, deptIds));
    if (providerIds.length > 0) {
      await s.app.db
        .delete(schema.providerRequestLogs)
        .where(inArray(schema.providerRequestLogs.providerId, providerIds));
      await s.app.db.delete(schema.modelProviders).where(inArray(schema.modelProviders.id, providerIds));
    }
    if (skillIds.length > 0) await s.app.db.delete(schema.skills).where(inArray(schema.skills.id, skillIds));
    await s.close();
  });

  it('1. runWindowStats 返回精确计数且查询计划可命中索引', async () => {
    const ag = await s.agent();
    const convId = await s.conv(ag.id, 'window-stats');
    const since = new Date('2024-06-01T00:00:00.000Z');
    const inWin = new Date('2024-06-02T00:00:00.000Z');
    const outWin = new Date('2024-05-01T00:00:00.000Z');
    const sentinel = new Error('rollback-test-tx');

    await expect(
      s.app.db.transaction(async (tx) => {
        await tx.execute(sql`set transaction isolation level repeatable read`);
        const base = await repo.ops.runWindowStats(tx, since);
        await tx.insert(schema.agentRuns).values([
          {
            id: newId('run'),
            conversationId: convId,
            agentId: ag.id,
            status: 'succeeded',
            trigger: 'chat',
            subjectKind: 'user',
            initiatedBy: T.admin,
            createdAt: outWin,
            startedAt: inWin,
            endedAt: inWin,
            latencyMs: 120,
            costUsd: '1.2500',
            inputTokens: 100,
            outputTokens: 50,
          },
          {
            id: newId('run'),
            conversationId: convId,
            agentId: ag.id,
            status: 'queued',
            trigger: 'chat',
            subjectKind: 'user',
            initiatedBy: T.admin,
            createdAt: inWin,
            startedAt: null,
          },
          {
            id: newId('run'),
            conversationId: convId,
            agentId: ag.id,
            status: 'failed',
            trigger: 'chat',
            subjectKind: 'user',
            initiatedBy: T.admin,
            createdAt: outWin,
            startedAt: outWin,
            endedAt: outWin,
            latencyMs: 300,
            costUsd: '2.0000',
          },
          {
            id: newId('run'),
            conversationId: convId,
            agentId: ag.id,
            status: 'queued',
            trigger: 'chat',
            subjectKind: 'user',
            initiatedBy: T.admin,
            createdAt: outWin,
            startedAt: null,
          },
        ]);
        const after = await repo.ops.runWindowStats(tx, since);
        expect(after.total).toBe(base.total + 2);
        expect(after.finished).toBe(base.finished + 1);
        expect(after.succeeded).toBe(base.succeeded + 1);
        expect(after.failed).toBe(base.failed);
        expect(after.costUsd).toBeCloseTo(base.costUsd + 1.25, 4);
        expect(after.inputTokens).toBe(base.inputTokens + 100);
        expect(after.outputTokens).toBe(base.outputTokens + 50);

        await tx.execute(sql`set local enable_seqscan = off`);
        const plan = await tx.execute<{ 'QUERY PLAN': string }>(sql`
          explain (costs off)
          select count(*) from ${schema.agentRuns}
          where started_at >= ${since} or (started_at is null and created_at >= ${since})
        `);
        const planText = plan.map((r) => r['QUERY PLAN']).join('\n');
        expect(planText).toContain('agent_runs_unstarted_created_idx');
        expect(planText).toMatch(/agent_runs_(?:started|recent)_idx/);

        const checkIdx = async (query: ReturnType<typeof sql>, idxName: string) => {
          const p = (await tx.execute<{ 'QUERY PLAN': string }>(sql`explain (costs off) ${query}`))
            .map((r) => r['QUERY PLAN'])
            .join('\n');
          expect(p).toContain(idxName);
          expect(p).not.toContain('Sort Key:');
        };
        await tx.execute(sql`set local enable_bitmapscan = off`);
        await checkIdx(
          sql`select id from ${schema.agentRuns} where initiated_by = ${T.admin} order by started_at desc nulls last, id desc limit 10`,
          'agent_runs_initiated_started_idx',
        );
        await checkIdx(
          sql`select id from ${schema.agentRuns} where initiated_by = ${T.admin} order by created_at desc, id desc limit 10`,
          'agent_runs_initiated_created_idx',
        );
        await checkIdx(
          sql`select id from ${schema.agentRuns} where schedule_id = 'sch_x' order by created_at desc, id desc limit 10`,
          'agent_runs_schedule_created_idx',
        );
        await checkIdx(
          sql`select id from ${schema.auditLog} where target = 'tgt_x' order by created_at desc, id desc limit 10`,
          'audit_log_target_created_idx',
        );
        await checkIdx(
          sql`select id from ${schema.auditLog} order by created_at desc, id desc limit 10`,
          'audit_log_created_id_idx',
        );
        throw sentinel;
      }),
    ).rejects.toBe(sentinel);
  });

  it('2. setDepartmentMembers 批量校验身份与并发分配冲突返回 409 CONFLICT', async () => {
    const [u1, u2] = await Promise.all([s.account('user'), s.account('user')]);
    const deptA = await repo.governance.createDepartment(s.app.db, { name: T.u('dept-a') });
    const deptB = await repo.governance.createDepartment(s.app.db, { name: T.u('dept-b') });
    deptIds.push(deptA.id, deptB.id);

    expect(
      (
        await repo.access.findMissingBusinessIds(s.app.db, [
          u1.businessId,
          'missing-biz-1',
          u2.businessId,
          'missing-biz-2',
        ])
      ).sort(),
    ).toEqual(['missing-biz-1', 'missing-biz-2']);
    expect(await repo.access.findMissingBusinessIds(s.app.db, [])).toEqual([]);

    await expect(
      repo.governance.setDepartmentMembers(s.app.db, deptA.id, {
        members: [
          { businessId: u1.businessId, isManager: false },
          { businessId: 'missing-biz-9', isManager: false },
        ],
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    // Hold uncommitted insert for u1 in deptA so concurrent setDepartmentMembers for deptB hits 23505 on commit.
    let releaseHold!: () => void;
    const holdDone = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    let markReady!: () => void;
    const txReady = new Promise<void>((resolve) => {
      markReady = resolve;
    });
    const holder = s.app.client.begin(async (tx) => {
      await tx.unsafe(
        'insert into department_members (department_id, business_id, is_manager) values ($1, $2, false)',
        [deptA.id, u1.businessId],
      );
      markReady();
      await holdDone;
    });

    await txReady;
    const race = repo.governance.setDepartmentMembers(s.app.db, deptB.id, {
      members: [
        { businessId: u2.businessId, isManager: false },
        { businessId: u1.businessId, isManager: true },
      ],
    });
    // Wait until the concurrent INSERT is blocked on department_members_business_idx before committing tx1.
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const [waiting] = await s.sql<{ n: number }>(
        `select count(*)::int as n from pg_locks l
         join pg_stat_activity a on a.pid = l.pid
         where not l.granted and a.query like '%department_members%'`,
      );
      if ((waiting?.n ?? 0) > 0) break;
      await Bun.sleep(10);
    }
    releaseHold();
    await holder;
    await expect(race).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('3. listBudgetStatuses 按 scopeKind 批量查询名称与用量并支持游标分页', async () => {
    const u = await s.account('user', '预算测试用户');
    const ag = await s.agent();
    const dept = await repo.governance.createDepartment(s.app.db, { name: T.u('budget-dept') });
    deptIds.push(dept.id);
    await repo.governance.setDepartmentMembers(s.app.db, dept.id, {
      members: [{ businessId: u.businessId, isManager: false }],
    });
    const prof = await s.post<IdObj>('knowledge/model-profiles', {
      kind: 'embedding',
      name: T.u('emb'),
      endpointUrl: s.mock('/embeddings', () => Response.json({ data: [] })),
      model: 'test-emb',
    });
    s.tr.profiles.push(prof.id);
    const kb = await s.post<IdObj>('knowledge/bases', {
      slug: T.u('kb'),
      name: '预算知识库',
      embeddingProfileId: prof.id,
    });
    s.tr.bases.push(kb.id);
    const domId = newId('dataDomain');
    await s.app.db.insert(schema.dataDomains).values({
      id: domId,
      name: '预算数据域',
      slug: T.u('dom'),
      datasource: 'postgres',
      connectionEncrypted: 'enc',
      createdBy: T.admin,
      ownerBusinessId: T.admin,
    });
    s.tr.domains.push(domId);

    const now = new Date();
    const lastMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15));
    await s.run(ag.id, {
      biz: u.businessId,
      departmentId: dept.id,
      status: 'succeeded',
      startedAt: now,
      costUsd: '3.5000',
    });
    await s.run(ag.id, {
      biz: u.businessId,
      departmentId: dept.id,
      status: 'succeeded',
      startedAt: lastMonth,
      costUsd: '9.0000',
    });
    await s.app.db.insert(schema.knowledgeDocuments).values([
      {
        id: newId('knowledgeDocument'),
        baseId: kb.id,
        title: 'd1',
        sourceType: 'manual',
        mimeType: 'text/plain',
        status: 'ready',
      },
      {
        id: newId('knowledgeDocument'),
        baseId: kb.id,
        title: 'd2',
        sourceType: 'manual',
        mimeType: 'text/plain',
        status: 'ready',
      },
    ]);
    await s.app.db.insert(schema.dataDomainQueryLogs).values([
      {
        id: newId('dataDomainQueryLog'),
        dataDomainId: domId,
        serverId: 'srv_1',
        runId: 'run_1',
        status: 'ok',
        durationMs: 10,
        createdAt: now,
      },
      {
        id: newId('dataDomainQueryLog'),
        dataDomainId: domId,
        serverId: 'srv_1',
        runId: 'run_2',
        status: 'ok',
        durationMs: 10,
        createdAt: lastMonth,
      },
    ]);

    const bUser = await repo.governance.upsertBudget(s.app.db, {
      scopeKind: 'user',
      scopeId: u.businessId,
      metric: 'cost_usd_month',
      limitValue: 50,
      alertRatio: 0.8,
      enabled: true,
    });
    const bDept = await repo.governance.upsertBudget(s.app.db, {
      scopeKind: 'department',
      scopeId: dept.id,
      metric: 'cost_usd_month',
      limitValue: 100,
      alertRatio: 0.8,
      enabled: true,
    });
    const bAgent = await repo.governance.upsertBudget(s.app.db, {
      scopeKind: 'agent',
      scopeId: ag.id,
      metric: 'cost_usd_month',
      limitValue: 80,
      alertRatio: 0.8,
      enabled: true,
    });
    const bKb = await repo.governance.upsertBudget(s.app.db, {
      scopeKind: 'knowledge_base',
      scopeId: kb.id,
      metric: 'documents',
      limitValue: 10,
      alertRatio: 0.8,
      enabled: true,
    });
    const bDom = await repo.governance.upsertBudget(s.app.db, {
      scopeKind: 'data_domain',
      scopeId: domId,
      metric: 'queries_month',
      limitValue: 20,
      alertRatio: 0.8,
      enabled: true,
    });
    budgetIds.push(bUser.id, bDept.id, bAgent.id, bKb.id, bDom.id);

    const items: NonNullable<Awaited<ReturnType<typeof repo.governance.listBudgetStatuses>>>['items'] = [];
    let cursor: string | undefined;
    do {
      const page = await repo.governance.listBudgetStatuses(s.app.db, { cursor, limit: 2 });
      expect(page).not.toBeNull();
      items.push(...page!.items);
      cursor = page!.nextCursor ?? undefined;
    } while (cursor);

    const byId = new Map(items.map((item) => [item.id, item]));
    expect(byId.get(bUser.id)).toMatchObject({ scopeName: '预算测试用户', used: 3.5 });
    expect(byId.get(bDept.id)).toMatchObject({ scopeName: dept.name, used: 3.5 });
    expect(byId.get(bAgent.id)).toMatchObject({ scopeName: ag.name, used: 3.5 });
    expect(byId.get(bKb.id)).toMatchObject({ scopeName: '预算知识库', used: 2 });
    expect(byId.get(bDom.id)).toMatchObject({ scopeName: '预算数据域', used: 1 });
  });

  it('4. listImageAssets 单次聚合 CTE 与单次游标分页路径准确', async () => {
    const prof = await s.post<IdObj>('knowledge/model-profiles', {
      kind: 'embedding',
      name: T.u('emb-img'),
      endpointUrl: s.mock('/embeddings', () => Response.json({ data: [] })),
      model: 'test-emb',
    });
    s.tr.profiles.push(prof.id);
    const kb = await s.post<IdObj>('knowledge/bases', {
      slug: T.u('kb-img'),
      name: '图片分页知识库',
      embeddingProfileId: prof.id,
    });
    s.tr.bases.push(kb.id);

    const seedImageDoc = async (
      title: string,
      updatedAt: string,
      images: Array<{ name: string; mimeType: string; page: number }>,
    ) => {
      const docId = newId('knowledgeDocument');
      const verId = newId('knowledgeVersion');
      await s.sql(
        `insert into knowledge_documents (id, base_id, title, source_type, content_kind, mime_type, size_bytes, status, content_hash, updated_at)
         values ($1, $2, $3, 'manual', 'document', 'application/pdf', 100, 'ready', 'h', $4::timestamptz)`,
        [docId, kb.id, title, updatedAt],
      );
      await s.sql(
        `insert into knowledge_document_versions (id, document_id, version, blob_sha256, markdown_sha256, original_filename, mime_type, size_bytes, origin, metadata, parse_status, page_map, images, embedding_profile_id)
         values ($1, $2, 1, 'b', 'm', $3, 'application/pdf', 100, 'manual', '{}'::jsonb, 'parsed', '[]', $4::jsonb, $5)`,
        [
          verId,
          docId,
          `${title}.pdf`,
          JSON.stringify(images.map((i) => ({ ...i, sha256: 's', warnings: [] }))),
          prof.id,
        ],
      );
      await s.sql(
        'update knowledge_documents set current_version_id = $2, updated_at = $3::timestamptz where id = $1',
        [docId, verId, updatedAt],
      );
      return { docId, verId };
    };

    const d1 = await seedImageDoc('doc-older', '2026-01-01T00:00:00.000Z', [
      { name: 'fig-a.png', mimeType: 'image/png', page: 1 },
      { name: 'fig-b.png', mimeType: 'image/png', page: 2 },
    ]);
    await seedImageDoc('doc-newer', '2026-02-01T00:00:00.000Z', [
      { name: 'chart.webp', mimeType: 'image/webp', page: 3 },
    ]);
    await s.sql(
      `insert into knowledge_chunks (id, base_id, document_id, version_id, ordinal, index_role, kind, content, search_text, enabled, metadata)
       values
         ($1, $2, $3, $4, 1, 'leaf', 'image', '第一行说明', '第一行说明', true, '{"image":{"name":"fig-a.png"},"imageRole":"caption"}'::jsonb),
         ($5, $2, $3, $4, 2, 'leaf', 'image', '第二行说明', '第二行说明', true, '{"image":{"name":"fig-a.png"},"imageRole":"caption"}'::jsonb),
         ($6, $2, $3, $4, 3, 'leaf', 'image', '停用说明', '停用说明', false, '{"image":{"name":"fig-a.png"},"imageRole":"caption"}'::jsonb),
         ($7, $2, $3, $4, 4, 'leaf', 'image', 'OCR识别关键词', 'OCR识别关键词', true, '{"image":{"name":"fig-b.png"},"imageRole":"ocr"}'::jsonb)`,
      [
        newId('knowledgeChunk'),
        kb.id,
        d1.docId,
        d1.verId,
        newId('knowledgeChunk'),
        newId('knowledgeChunk'),
        newId('knowledgeChunk'),
      ],
    );

    const p1 = await repo.knowledge.listImageAssets(s.app.db, kb.id, { limit: 2 });
    expect(p1).not.toBeNull();
    expect(p1!.items.map((x) => x.name)).toEqual(['chart.webp', 'fig-b.png']);
    expect(p1!.items[1]?.ocrText).toBe('OCR识别关键词');
    expect(p1!.nextCursor).toEqual(expect.any(String));

    const p2 = await repo.knowledge.listImageAssets(s.app.db, kb.id, { cursor: p1!.nextCursor!, limit: 2 });
    expect(p2).not.toBeNull();
    expect(p2!.items.map((x) => x.name)).toEqual(['fig-a.png']);
    expect(p2!.items[0]?.caption).toBe('第一行说明\n第二行说明');
    expect(p2!.nextCursor).toBeNull();

    const qHit = await repo.knowledge.listImageAssets(s.app.db, kb.id, { q: 'OCR识别', limit: 10 });
    expect(qHit?.items.map((x) => x.name)).toEqual(['fig-b.png']);

    expect(
      await repo.knowledge.listImageAssets(s.app.db, kb.id, { cursor: p1!.nextCursor!, q: '不存在过滤', limit: 2 }),
    ).toBeNull();
    expect(await repo.knowledge.listImageAssets(s.app.db, kb.id, { cursor: 'not-valid', limit: 2 })).toBeNull();
  });

  it('5. getRunDefinitionSnapshotForMessage 使用 WITH RECURSIVE 跨多层父会话并兼容环路与版本回退', async () => {
    const ag = await s.agent();
    const defSnap = makeDef(ag, 'snap-from-run');
    const defNearest = makeDef(ag, 'snap-from-nearest');
    const defVer = makeDef(ag, 'snap-from-version');
    await s.app.db.insert(schema.agentVersions).values({
      id: newId('agentVersion'),
      agentId: ag.id,
      version: 2,
      snapshot: ag,
      definition: defVer,
    });

    const { runId: rSnap, conversationId: c0 } = await s.run(ag.id, { definitionSnapshot: defSnap });
    const { runId: rNear } = await s.run(ag.id, { definitionSnapshot: defNearest });
    const { runId: rVer, conversationId: cVerRoot } = await s.run(ag.id, { definitionSnapshot: null, agentVersion: 2 });
    const c1 = newId('conversation');
    const c2 = newId('conversation');
    const c3 = newId('conversation');
    const cVerChild = newId('conversation');
    await s.app.db.insert(schema.conversations).values([
      { id: c1, agentId: ag.id, parentId: c0, createdBy: T.admin },
      { id: c2, agentId: ag.id, parentId: c1, createdBy: T.admin },
      { id: c3, agentId: ag.id, parentId: c2, createdBy: T.admin },
      { id: cVerChild, agentId: ag.id, parentId: cVerRoot, createdBy: T.admin },
    ]);
    await s.app.db.insert(schema.messages).values([
      {
        id: newId('message'),
        conversationId: c0,
        role: 'assistant',
        uiFormat: 'openui',
        runId: rSnap,
        sdkMessageUuid: 'sdk-snap',
        content: { type: 'text', text: 'root' },
      },
      {
        id: newId('message'),
        conversationId: c0,
        role: 'assistant',
        uiFormat: 'openui',
        runId: rSnap,
        sdkMessageUuid: 'sdk-shadow',
        content: { type: 'text', text: 'older ancestor' },
      },
      {
        id: newId('message'),
        conversationId: c2,
        role: 'assistant',
        uiFormat: 'openui',
        runId: rNear,
        sdkMessageUuid: 'sdk-shadow',
        content: { type: 'text', text: 'nearest ancestor' },
      },
      {
        id: newId('message'),
        conversationId: cVerRoot,
        role: 'assistant',
        uiFormat: 'openui',
        runId: rVer,
        sdkMessageUuid: 'sdk-ver',
        content: { type: 'text', text: 'ver' },
      },
    ]);

    const gotMultiHop = await repo.chat.getRunDefinitionSnapshotForMessage(s.app.db, c3, {
      runId: null,
      sdkMessageUuid: 'sdk-snap',
    });
    expect(gotMultiHop?.agent.name).toBe('snap-from-run');

    const gotNearest = await repo.chat.getRunDefinitionSnapshotForMessage(s.app.db, c3, {
      runId: null,
      sdkMessageUuid: 'sdk-shadow',
    });
    expect(gotNearest?.agent.name).toBe('snap-from-nearest');

    const gotVerFallback = await repo.chat.getRunDefinitionSnapshotForMessage(s.app.db, cVerChild, {
      runId: null,
      sdkMessageUuid: 'sdk-ver',
    });
    expect(gotVerFallback?.agent.name).toBe('snap-from-version');

    const gotDirect = await repo.chat.getRunDefinitionSnapshotForMessage(s.app.db, c0, {
      runId: rVer,
      sdkMessageUuid: null,
    });
    expect(gotDirect?.agent.name).toBe('snap-from-version');

    // Depth > 16 returns null even when root has a match at hop 17.
    let parentChain = c0;
    const chainRows: Array<{ id: string; agentId: string; parentId: string; createdBy: string }> = [];
    for (let h = 0; h < 17; h += 1) {
      const nextId = newId('conversation');
      chainRows.push({ id: nextId, agentId: ag.id, parentId: parentChain, createdBy: T.admin });
      parentChain = nextId;
    }
    await s.app.db.insert(schema.conversations).values(chainRows);
    expect(
      await repo.chat.getRunDefinitionSnapshotForMessage(s.app.db, parentChain, {
        runId: null,
        sdkMessageUuid: 'sdk-snap',
      }),
    ).toBeNull();

    // Cycle protection: cA <-> cB terminates safely and returns null.
    const cA = newId('conversation');
    const cB = newId('conversation');
    await s.app.db.insert(schema.conversations).values([
      { id: cA, agentId: ag.id, parentId: null, createdBy: T.admin },
      { id: cB, agentId: ag.id, parentId: cA, createdBy: T.admin },
    ]);
    await s.app.db.update(schema.conversations).set({ parentId: cB }).where(eq(schema.conversations.id, cA));
    expect(
      await repo.chat.getRunDefinitionSnapshotForMessage(s.app.db, cA, { runId: null, sdkMessageUuid: 'missing-uuid' }),
    ).toBeNull();
  });

  it('6. pruneRuns / pruneOrphanMessages / pruneChannelMessages / pruneProviderRequestLogs 分批清理超过 1000 条记录', async () => {
    const ag = await s.agent();
    const convId = await s.conv(ag.id, 'prune-conv');
    const oldAt = new Date('2005-01-01T00:00:00.000Z');
    const cutoffBefore = new Date('2015-01-01T00:00:00.000Z');
    const retainedMsgId = newId('message');

    const pfx = T.u('prune');
    // 6a. 1050 old runs + 1050 run messages + 1 retained message
    await s.sql(
      `insert into agent_runs (id, conversation_id, agent_id, status, trigger, subject_kind, initiated_by, created_at, started_at, ended_at)
       select $5 || '_run_' || g::text, $1, $2, 'succeeded', 'chat', 'user', $3, $4::timestamptz, $4::timestamptz, $4::timestamptz
       from generate_series(1, 1050) g`,
      [convId, ag.id, T.admin, oldAt.toISOString(), pfx],
    );
    await s.sql(
      `insert into messages (id, conversation_id, role, sender_business_id, content, run_id, created_at)
       select $4 || '_rmsg_' || g::text, $1, 'assistant', $2, '{"type":"text","text":"old"}'::jsonb, $4 || '_run_' || g::text, $3::timestamptz
       from generate_series(1, 1050) g`,
      [convId, T.admin, oldAt.toISOString(), pfx],
    );
    await s.sql(
      `insert into messages (id, conversation_id, role, sender_business_id, content, run_id, created_at)
       values ($1, $2, 'assistant', $3, '{"type":"text","text":"keep"}'::jsonb, $5 || '_run_1', $4::timestamptz)`,
      [retainedMsgId, convId, T.admin, oldAt.toISOString(), pfx],
    );

    const prunedRuns = await repo.ops.pruneRuns(s.app.db, 3650, { retainedMessageIds: [retainedMsgId] });
    expect(prunedRuns).toEqual({ runs: 1050, messages: 1050 });
    const [keptMsg] = await s.sql<{ id: string; run_id: string | null }>(
      'select id, run_id from messages where id = $1',
      [retainedMsgId],
    );
    expect(keptMsg).toEqual({ id: retainedMsgId, run_id: null });

    // 6b. 1050 orphan messages (plus retainedMsgId still protected)
    await s.sql(
      `insert into messages (id, conversation_id, role, sender_business_id, content, run_id, created_at)
       select $4 || '_omsg_' || g::text, $1, 'user', $2, '{"type":"text","text":"orphan"}'::jsonb, null, $3::timestamptz
       from generate_series(1, 1050) g`,
      [convId, T.admin, oldAt.toISOString(), pfx],
    );
    const prunedOrphans = await repo.ops.pruneOrphanMessages(s.app.db, 3650, { retainedMessageIds: [retainedMsgId] });
    expect(prunedOrphans).toBe(1050);
    expect(await s.val<number>('select count(*)::int from messages where id = $1', [retainedMsgId])).toBe(1);

    // 6c. 1050 channel messages
    const chanId = newId('channel');
    await s.app.db.insert(schema.channels).values({ id: chanId, name: T.u('chan'), createdBy: T.admin });
    s.tr.channels.push(chanId);
    await s.sql(
      `insert into channel_messages (id, channel_id, kind, author_business_id, body, created_at)
       select $4 || '_chm_' || g::text, $1, 'human', $2, 'old body', $3::timestamptz
       from generate_series(1, 1050) g`,
      [chanId, T.admin, oldAt.toISOString(), pfx],
    );
    const prunedChan = await repo.ops.pruneChannelMessages(s.app.db, 3650);
    expect(prunedChan.filter((r) => r.channelId === chanId)).toHaveLength(1050);

    // 6d. 1050 provider request logs
    const prov = await repo.platform.createModelProvider(s.app.db, {
      name: T.u('prov'),
      protocol: 'anthropic',
      baseUrl: 'https://example.com',
      credentialEncrypted: 'enc',
      models: ['claude-sonnet'],
      priority: 100,
      enabled: true,
      monthlyBudgetUsd: null,
      alertRatio: 0.8,
    });
    providerIds.push(prov.id);
    await s.sql(
      `insert into provider_request_logs (id, run_id, provider_id, model, status_code, duration_ms, created_at)
       select $3 || '_prl_' || g::text, null, $1, 'claude-sonnet', 200, 10, $2::timestamptz
       from generate_series(1, 1050) g`,
      [prov.id, oldAt.toISOString(), pfx],
    );
    const prunedLogs = await repo.platform.pruneProviderRequestLogs(s.app.db, cutoffBefore);
    expect(prunedLogs).toBe(1050);
  });

  it('7. decodeValueCursor 允许空字符串文本值并拒绝空时间戳游标', async () => {
    const sEmpty = await repo.servers.createSkill(s.app.db, {
      slug: T.u('sk-empty'),
      name: '',
      description: '',
      body: '',
      license: null,
      compatibility: null,
      metadata: {},
      ownerBusinessId: T.admin,
    });
    const sZzz = await repo.servers.createSkill(s.app.db, {
      slug: T.u('sk-zzz'),
      name: 'zzz-skill',
      description: '',
      body: '',
      license: null,
      compatibility: null,
      metadata: {},
      ownerBusinessId: T.admin,
    });
    skillIds.push(sEmpty.id, sZzz.id);

    const p1 = await repo.servers.listSkills(s.app.db, { limit: 1 });
    expect(p1?.items[0]?.id).toBe(sEmpty.id);
    expect(p1?.nextCursor).toEqual(expect.any(String));

    const p2 = await repo.servers.listSkills(s.app.db, {
      cursor: p1!.nextCursor!,
      limit: 100,
    });
    expect(p2).not.toBeNull();
    expect(p2!.items.some((r) => r.id === sZzz.id)).toBe(true);

    const badTsCursor = Buffer.from(JSON.stringify({ v: '', id: 'bdl_1' }), 'utf8').toString('base64url');
    expect(await repo.governance.listBudgetStatuses(s.app.db, { cursor: badTsCursor, limit: 5 })).toBeNull();
  });

  it('8. updateSchedule 在 expectedUpdatedAt 过期时抛出 CONFLICT_STALE', async () => {
    const ag = await s.agent();
    const created = await s.post<{ id: string; updatedAt: string }>('schedules', {
      agentId: ag.id,
      name: T.u('sched'),
      cron: '*/15 * * * *',
      prompt: 'daily check',
    });
    s.tr.schedules.push(created.id);

    const updated = await repo.ops.updateSchedule(s.app.db, created.id, { prompt: 'updated check' }, created.updatedAt);
    expect(updated?.prompt).toBe('updated check');

    let caught: unknown;
    try {
      await repo.ops.updateSchedule(s.app.db, created.id, { prompt: 'stale write' }, created.updatedAt);
    } catch (err) {
      caught = err;
    }
    expect(isAppError(caught)).toBe(true);
    expect((caught as { code: string }).code).toBe('CONFLICT_STALE');

    expect(
      await repo.ops.updateSchedule(s.app.db, 'sch_nonexistent', { prompt: 'none' }, created.updatedAt),
    ).toBeNull();
    await s.prob('PATCH', `schedules/${created.id}`, 'CONFLICT_STALE', {
      prompt: 'http stale',
      expectedUpdatedAt: created.updatedAt,
    });
  });
});
