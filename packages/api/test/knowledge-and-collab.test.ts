import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newId, repo } from '@agentport/db';
import type { Agent, Channel, KnowledgeFaq } from '@agentport/shared';
import { getEvalQueue, getQueue } from '../src/queue/producer.js';
import { getScheduleQueue } from '../src/queue/schedule.js';
import {
  ADMIN_BUSINESS_ID,
  cleanup,
  createAgent,
  createTestAccount,
  expectProblem,
  infraReady,
  loginCookie,
  queueIdle,
  request,
  setAgentMember,
  startApp,
  type TestApp,
  unique,
} from './helpers.js';

const ready = (await infraReady) && (await queueIdle);

function vectorFor(text: string): number[] {
  const vector = Array.from({ length: 1024 }, () => 0);
  vector[0] = text.includes('令牌') || text.includes('token') ? 1 : 0.01;
  return vector;
}

describe.skipIf(!ready)(
  'knowledge, channels, evals, schedules, notifications, health and openapi',
  () => {
    let app: TestApp;
    let cookie: string;
    let knowledgeDir: string;
    let embeddingServer: ReturnType<typeof Bun.serve>;
    const agentSlugs: string[] = [];
    const baseIds: string[] = [];
    const profileIds: string[] = [];
    const channelIds: string[] = [];
    const scheduleIds: string[] = [];
    const evalRunIds: string[] = [];
    const runIds: string[] = [];
    const businessIds: string[] = [];

    beforeAll(async () => {
      embeddingServer = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        async fetch(req) {
          const url = new URL(req.url);
          if (url.pathname !== '/embeddings') return new Response('not found', { status: 404 });
          const { input } = (await req.json()) as { input: string[] };
          return Response.json({ data: input.map((text) => ({ embedding: vectorFor(text) })) });
        },
      });
      knowledgeDir = await mkdtemp(join(tmpdir(), 'knowledge-collab-'));
      app = await startApp({ KNOWLEDGE_DIR: knowledgeDir });
      cookie = await loginCookie(app);
    });

    afterAll(async () => {
      const scheduleQueue = getScheduleQueue(app.config.REDIS_URL, app.config.NODE_ENV);
      for (const id of scheduleIds) {
        await scheduleQueue.removeJobScheduler(id).catch(() => undefined);
      }
      for (const id of evalRunIds) {
        await getEvalQueue()
          .getJob(id)
          .then((job) => job?.remove())
          .catch(() => undefined);
      }
      for (const id of runIds) {
        await getQueue()
          .getJob(id)
          .then((job) => job?.remove())
          .catch(() => undefined);
      }
      if (channelIds.length > 0) {
        const runs = await app.client
          .unsafe<Array<{ id: string }>>(
            'select id from agent_runs where channel_id = any($1::text[])',
            [app.client.array(channelIds, 'TEXT')],
          )
          .catch(() => []);
        for (const row of runs) {
          await getQueue()
            .getJob(row.id)
            .then((job) => job?.remove())
            .catch(() => undefined);
        }
        await app.client
          .unsafe('delete from channels where id = any($1::text[])', [
            app.client.array(channelIds, 'TEXT'),
          ])
          .catch(() => undefined);
      }
      if (scheduleIds.length > 0) {
        await app.client.unsafe('delete from agent_schedules where id = any($1::text[])', [
          app.client.array(scheduleIds, 'TEXT'),
        ]);
      }
      if (baseIds.length > 0) {
        await app.client.unsafe('delete from knowledge_bases where id = any($1::text[])', [
          app.client.array(baseIds, 'TEXT'),
        ]);
      }
      if (profileIds.length > 0) {
        await app.client.unsafe('delete from knowledge_model_profiles where id = any($1::text[])', [
          app.client.array(profileIds, 'TEXT'),
        ]);
      }
      if (businessIds.length > 0) {
        const ids = app.client.array(businessIds, 'TEXT');
        await app.client.unsafe('delete from notifications where business_id = any($1::text[])', [
          ids,
        ]);
        await app.client.unsafe('delete from user_roles where business_id = any($1::text[])', [
          ids,
        ]);
        await app.client.unsafe('delete from "user" where business_id = any($1::text[])', [ids]);
      }
      await cleanup(app, { agentSlugs, runIds });
      await app.close();
      await embeddingServer.stop(true);
      await rm(knowledgeDir, { recursive: true, force: true });
    });

    const auth = () => ({ cookie });

    const createEmbeddingProfile = async (): Promise<string> => {
      const res = await request(app, {
        method: 'POST',
        url: '/api/knowledge/model-profiles',
        headers: auth(),
        payload: {
          kind: 'embedding',
          name: unique('emb'),
          endpointUrl: `http://127.0.0.1:${embeddingServer.port}`,
          model: 'test-emb',
        },
      });
      expect(res.statusCode, res.body).toBe(201);
      const id = res.json<{ id: string }>().id;
      profileIds.push(id);
      return id;
    };

    const createKnowledgeBase = async (embeddingProfileId: string): Promise<string> => {
      const res = await request(app, {
        method: 'POST',
        url: '/api/knowledge/bases',
        headers: auth(),
        payload: {
          slug: unique('kb'),
          name: '测试知识库',
          embeddingProfileId,
        },
      });
      expect(res.statusCode, res.body).toBe(201);
      const id = res.json<{ id: string }>().id;
      baseIds.push(id);
      return id;
    };

    it('1. 知识库 CRUD、文档上传、检索与引用读取', async () => {
      const profileId = await createEmbeddingProfile();
      const baseId = await createKnowledgeBase(profileId);

      const patched = await request(app, {
        method: 'PATCH',
        url: `/api/knowledge/bases/${baseId}`,
        headers: auth(),
        payload: { name: '更新后知识库' },
      });
      expect(patched.statusCode, patched.body).toBe(200);
      expect(patched.json<{ name: string }>().name).toBe('更新后知识库');

      const content = '访问 令牌 必须 每周 轮换 以 保障 安全';
      const upload = await request(app, {
        method: 'PUT',
        url: `/api/knowledge/bases/${baseId}/documents/upload`,
        headers: auth(),
        payload: {
          filename: 'security.md',
          mimeType: 'text/markdown',
          dataBase64: Buffer.from(content, 'utf8').toString('base64'),
        },
      });
      expect(upload.statusCode, upload.body).toBe(202);
      const { documentId, jobId } = upload.json<{ documentId: string; jobId: string }>();

      await app.client.unsafe(
        "update knowledge_jobs set status = 'succeeded', ended_at = now() where id = $1",
        [jobId],
      );
      const versionId = `kdv_${documentId.slice(4)}`;
      const chunkId = `kchk_${documentId.slice(4)}`;
      await app.client.unsafe(
        `insert into knowledge_document_versions
         (id, document_id, version, blob_sha256, markdown_sha256, original_filename, mime_type,
          size_bytes, parse_status, page_map, images, embedding_profile_id)
       values ($1, $2, 1, $3, $3, 'security.md', 'text/markdown', $4, 'parsed', '[]', '[]', $5)`,
        [versionId, documentId, 'a'.repeat(64), Buffer.byteLength(content), profileId],
      );
      await app.client.unsafe(
        `insert into knowledge_chunks
         (id, base_id, document_id, version_id, ordinal, kind, content, search_text, embedding)
       values ($1, $2, $3, $4, 0, 'text', $5, $5, $6::vector)`,
        [chunkId, baseId, documentId, versionId, content, `[${vectorFor(content).join(',')}]`],
      );
      await app.client.unsafe(
        "update knowledge_documents set status = 'ready', current_version_id = $2 where id = $1",
        [documentId, versionId],
      );

      const search = await request(app, {
        method: 'GET',
        url: `/api/knowledge/bases/${baseId}/search?q=${encodeURIComponent('令牌')}`,
        headers: auth(),
      });
      expect(search.statusCode, search.body).toBe(200);
      const hits = search.json<{
        hits: Array<{ documentId: string; chunkId: string }>;
        degraded: boolean;
      }>();
      expect(hits.degraded).toBe(false);
      expect(hits.hits.some((h) => h.documentId === documentId && h.chunkId === chunkId)).toBe(
        true,
      );

      const chunks = await request(app, {
        method: 'GET',
        url: `/api/knowledge/documents/${documentId}/chunks`,
        headers: auth(),
      });
      expect(chunks.statusCode, chunks.body).toBe(200);
      expect(chunks.json<{ items: Array<{ id: string; content: string }> }>().items).toMatchObject([
        { id: chunkId, content },
      ]);

      const versionDetails = await request(app, {
        method: 'GET',
        url: `/api/knowledge/versions/${versionId}/details`,
        headers: auth(),
      });
      expect(versionDetails.statusCode, versionDetails.body).toBe(200);
      expect(versionDetails.json<{ originalFilename: string }>().originalFilename).toBe(
        'security.md',
      );

      const deleted = await request(app, {
        method: 'DELETE',
        url: `/api/knowledge/bases/${baseId}`,
        headers: auth(),
      });
      expect(deleted.statusCode, deleted.body).toBe(204);
    });

    it('2. 知识库 FAQ 与 Wiki 维护接口闭环', async () => {
      const profileId = await createEmbeddingProfile();
      const baseId = await createKnowledgeBase(profileId);

      const faqInput: KnowledgeFaq = {
        question: '如何申请沙盒权限？',
        similarQuestions: ['沙盒权限怎么开通'],
        negativeQuestions: ['如何注销账号'],
        answers: ['提交工单后由管理员审批开通。'],
        answerStrategy: 'all',
        isRecommended: true,
      };
      const createdFaq = await request(app, {
        method: 'POST',
        url: `/api/knowledge/bases/${baseId}/faqs`,
        headers: auth(),
        payload: { faq: faqInput },
      });
      expect(createdFaq.statusCode, createdFaq.body).toBe(202);
      const { documentId: faqDocId, jobId: faqJobId } = createdFaq.json<{
        documentId: string;
        jobId: string;
      }>();

      const faqDetail = await request(app, {
        method: 'GET',
        url: `/api/knowledge/faqs/${faqDocId}`,
        headers: auth(),
      });
      expect(faqDetail.statusCode, faqDetail.body).toBe(200);
      const draftVersionId = faqDetail.json<{ draftVersion: { id: string } | null }>().draftVersion
        ?.id;
      expect(draftVersionId).toBeTruthy();

      await app.client.unsafe(
        `insert into knowledge_chunks
         (id, base_id, document_id, version_id, ordinal, kind, content, search_text, metadata)
       values ($1, $2, $3, $4, 0, 'text', '沙盒权限申请说明', '沙盒权限申请说明', '{"answerOrdinal":0,"faqRole":"standard"}'::jsonb)`,
        [`kchk_${unique('faq')}`, baseId, faqDocId, draftVersionId],
      );
      await app.client.unsafe(
        "update knowledge_jobs set status = 'succeeded', ended_at = now() where id = $1",
        [faqJobId],
      );

      const pubFaq = await request(app, {
        method: 'POST',
        url: `/api/knowledge/faqs/${faqDocId}/publish`,
        headers: auth(),
        payload: { versionId: draftVersionId, expectedVersionId: null },
      });
      expect(pubFaq.statusCode, pubFaq.body).toBe(200);
      expect(pubFaq.json<{ status: string; currentVersionId: string }>()).toMatchObject({
        status: 'ready',
        currentVersionId: draftVersionId,
      });

      const pageRes = await request(app, {
        method: 'POST',
        url: `/api/knowledge/bases/${baseId}/wiki-pages`,
        headers: auth(),
        payload: { slug: unique('wiki'), title: '运维手册' },
      });
      expect(pageRes.statusCode, pageRes.body).toBe(201);
      const page = pageRes.json<{ id: string }>();

      const edited = await request(app, {
        method: 'PATCH',
        url: `/api/knowledge/wiki-pages/${page.id}`,
        headers: auth(),
        payload: { markdown: '# 运维手册 v1\n\n详细操作步骤' },
      });
      expect(edited.statusCode, edited.body).toBe(200);

      const pageDetail = await request(app, {
        method: 'GET',
        url: `/api/knowledge/wiki-pages/${page.id}`,
        headers: auth(),
      });
      const wikiVersionId = pageDetail.json<{ versions: Array<{ id: string }> }>().versions[0]?.id;
      expect(wikiVersionId).toBeTruthy();

      const pubWiki = await request(app, {
        method: 'POST',
        url: `/api/knowledge/wiki-pages/${page.id}/publish`,
        headers: auth(),
        payload: { versionId: wikiVersionId },
      });
      expect(pubWiki.statusCode, pubWiki.body).toBe(200);
      expect(pubWiki.json<{ status: string; currentVersionId: string }>()).toMatchObject({
        status: 'published',
        currentVersionId: wikiVersionId,
      });
    });

    it('3. 频道创建、绑定专家、普通消息不触发、@专家 触发运行与频道隔离', async () => {
      const owner = await createTestAccount(app, cookie, { systemKeys: ['user'] });
      const outsider = await createTestAccount(app, cookie, { systemKeys: ['user'] });
      businessIds.push(owner.businessId, outsider.businessId);

      const agent = (
        await createAgent(app, cookie, { slug: unique('chn-agent'), track: agentSlugs })
      ).json<Agent>();
      await setAgentMember(app, cookie, agent.id, owner.businessId, {
        canUse: true,
        canMaintain: false,
      });

      const created = await request(app, {
        method: 'POST',
        url: '/api/channels',
        headers: { cookie: owner.cookie },
        payload: { name: unique('channel') },
      });
      expect(created.statusCode, created.body).toBe(201);
      const channel = created.json<Channel>();
      channelIds.push(channel.id);

      const bound = await request(app, {
        method: 'POST',
        url: `/api/channels/${channel.id}/agents`,
        headers: { cookie: owner.cookie },
        payload: { agentId: agent.id, autoWakeOnAll: false },
      });
      expect(bound.statusCode, bound.body).toBe(201);

      const plainMsg = await request(app, {
        method: 'POST',
        url: `/api/channels/${channel.id}/messages`,
        headers: { cookie: owner.cookie },
        payload: { body: '普通讨论消息，不点名专家' },
      });
      expect(plainMsg.statusCode, plainMsg.body).toBe(201);

      const runsBefore = await app.client.unsafe<Array<{ id: string }>>(
        'select id from agent_runs where channel_id = $1',
        [channel.id],
      );
      expect(runsBefore).toHaveLength(0);

      const mentionMsg = await request(app, {
        method: 'POST',
        url: `/api/channels/${channel.id}/messages`,
        headers: { cookie: owner.cookie },
        payload: { body: '请协助排查', mentions: [agent.id] },
      });
      expect(mentionMsg.statusCode, mentionMsg.body).toBe(201);

      const runsAfter = await app.client.unsafe<Array<{ id: string; agent_id: string }>>(
        'select id, agent_id from agent_runs where channel_id = $1',
        [channel.id],
      );
      expect(runsAfter).toHaveLength(1);
      expect(runsAfter[0]?.agent_id).toBe(agent.id);

      // 非成员（含平台管理员）不可见频道
      for (const nonMemberCookie of [outsider.cookie, cookie]) {
        expectProblem(
          await request(app, {
            method: 'GET',
            url: `/api/channels/${channel.id}`,
            headers: { cookie: nonMemberCookie },
          }),
          'NOT_FOUND',
        );
      }
    });

    it('4. 评估（Eval）数据集/用例 CRUD、触发跑批、取消与结果导出', async () => {
      const agent = (
        await createAgent(app, cookie, { slug: unique('eval-agent'), track: agentSlugs })
      ).json<Agent>();
      const published = await request(app, {
        method: 'POST',
        url: `/api/agents/${agent.id}/publish`,
        headers: auth(),
        payload: { note: 'for eval' },
      });
      expect(published.statusCode, published.body).toBe(200);

      const createdCase = await request(app, {
        method: 'POST',
        url: '/api/eval/cases',
        headers: auth(),
        payload: {
          agentId: agent.id,
          name: '基础问答用例',
          prompt: '输出 OK',
          expectation: 'OK',
          judgeMode: 'contains',
        },
      });
      expect(createdCase.statusCode, createdCase.body).toBe(201);
      const evalCase = createdCase.json<{ id: string; name: string }>();

      const patchedCase = await request(app, {
        method: 'PATCH',
        url: `/api/eval/cases/${evalCase.id}`,
        headers: auth(),
        payload: { name: '基础问答用例-更新' },
      });
      expect(patchedCase.statusCode, patchedCase.body).toBe(200);
      expect(patchedCase.json<{ name: string }>().name).toBe('基础问答用例-更新');

      const started = await request(app, {
        method: 'POST',
        url: '/api/eval/runs',
        headers: auth(),
        payload: { agentId: agent.id },
      });
      expect(started.statusCode, started.body).toBe(202);
      const { evalRunId } = started.json<{ evalRunId: string }>();
      evalRunIds.push(evalRunId);

      const cancelled = await request(app, {
        method: 'POST',
        url: `/api/eval/runs/${evalRunId}/cancel`,
        headers: auth(),
      });
      expect(cancelled.statusCode, cancelled.body).toBe(202);
      expect(cancelled.json()).toEqual({ ok: true });

      const detail = await request(app, {
        method: 'GET',
        url: `/api/eval/runs/${evalRunId}`,
        headers: auth(),
      });
      expect(detail.statusCode, detail.body).toBe(200);
      expect(detail.json<{ evalRun: { status: string } }>().evalRun.status).toBe('cancelled');

      const exported = await request(app, {
        method: 'GET',
        url: `/api/eval/runs/${evalRunId}/export`,
        headers: auth(),
      });
      expect(exported.statusCode, exported.body).toBe(200);
      expect(exported.headers.get('content-disposition')).toContain('eval-result.json');
      expect(
        exported.json<{ format: string; evalRun: { id: string; status: string } }>(),
      ).toMatchObject({
        format: 'agentport/eval-run@1',
        evalRun: { id: evalRunId, status: 'cancelled' },
      });

      const delCase = await request(app, {
        method: 'DELETE',
        url: `/api/eval/cases/${evalCase.id}`,
        headers: auth(),
      });
      expect(delCase.statusCode, delCase.body).toBe(204);
    });

    it('5. 定时任务（Schedule）CRUD、触发与暂停/恢复', async () => {
      const agent = (
        await createAgent(app, cookie, { slug: unique('sched-agent'), track: agentSlugs })
      ).json<Agent>();

      const created = await request(app, {
        method: 'POST',
        url: '/api/schedules',
        headers: auth(),
        payload: {
          agentId: agent.id,
          name: unique('daily-digest'),
          cron: '*/10 * * * *',
          prompt: '生成巡检日报',
        },
      });
      expect(created.statusCode, created.body).toBe(201);
      const schedule = created.json<{ id: string; enabled: boolean; nextDueAt: string | null }>();
      scheduleIds.push(schedule.id);
      expect(schedule.enabled).toBe(true);
      expect(schedule.nextDueAt).toEqual(expect.any(String));

      const queue = getScheduleQueue(app.config.REDIS_URL, app.config.NODE_ENV);
      expect(await queue.getJobScheduler(schedule.id)).toBeDefined();

      // 暂停后移除调度器
      const paused = await request(app, {
        method: 'PATCH',
        url: `/api/schedules/${schedule.id}`,
        headers: auth(),
        payload: { enabled: false },
      });
      expect(paused.statusCode, paused.body).toBe(200);
      expect(paused.json<{ enabled: boolean; nextDueAt: string | null }>()).toMatchObject({
        enabled: false,
        nextDueAt: null,
      });
      expect(await queue.getJobScheduler(schedule.id)).toBeUndefined();

      // 恢复后重新注册调度器
      const resumed = await request(app, {
        method: 'PATCH',
        url: `/api/schedules/${schedule.id}`,
        headers: auth(),
        payload: { enabled: true },
      });
      expect(resumed.statusCode, resumed.body).toBe(200);
      expect(resumed.json<{ nextDueAt: string | null }>().nextDueAt).toEqual(expect.any(String));

      // 模拟一次失败触发并验证手动重试触发入队
      const failedConvId = newId('conversation');
      const failedRunId = newId('run');
      runIds.push(failedRunId);
      await app.client.unsafe(
        'insert into conversations (id, agent_id, created_by) values ($1, $2, $3)',
        [failedConvId, agent.id, ADMIN_BUSINESS_ID],
      );
      await app.client.unsafe(
        `insert into agent_runs
         (id, conversation_id, agent_id, status, trigger, schedule_id, subject_kind, initiated_by, ended_at)
       values ($1, $2, $3, 'failed', 'schedule', $4, 'user', $5, now())`,
        [failedRunId, failedConvId, agent.id, schedule.id, ADMIN_BUSINESS_ID],
      );

      const retried = await request(app, {
        method: 'POST',
        url: `/api/schedules/${schedule.id}/runs/${failedRunId}/retry`,
        headers: auth(),
      });
      expect(retried.statusCode, retried.body).toBe(201);
      const retriedRun = retried.json<{ id: string; status: string }>();
      runIds.push(retriedRun.id);
      expect(retriedRun.status).toBe('queued');

      const del = await request(app, {
        method: 'DELETE',
        url: `/api/schedules/${schedule.id}`,
        headers: auth(),
      });
      expect(del.statusCode, del.body).toBe(204);
      expect(await queue.getJobScheduler(schedule.id)).toBeUndefined();
    });

    it('6. 通知列表（按 businessId 隔离）、标为已读与全部已读', async () => {
      const userA = await createTestAccount(app, cookie, { systemKeys: ['user'] });
      const userB = await createTestAccount(app, cookie, { systemKeys: ['user'] });
      businessIds.push(userA.businessId, userB.businessId);

      await repo.notifications.createNotification(app.db, {
        businessId: userA.businessId,
        kind: 'schedule_failed',
        title: 'A 的通知 1',
        body: '详情 1',
        link: '/schedules',
        sourceId: unique('notif-a1'),
      });
      await repo.notifications.createNotification(app.db, {
        businessId: userA.businessId,
        kind: 'schedule_failed',
        title: 'A 的通知 2',
        body: '详情 2',
        link: '/schedules',
        sourceId: unique('notif-a2'),
      });
      await repo.notifications.createNotification(app.db, {
        businessId: userB.businessId,
        kind: 'schedule_failed',
        title: 'B 的私密通知',
        body: '详情 B',
        link: '/schedules',
        sourceId: unique('notif-b1'),
      });

      const listA = await request(app, {
        method: 'GET',
        url: '/api/notifications',
        headers: { cookie: userA.cookie },
      });
      expect(listA.statusCode, listA.body).toBe(200);
      const bodyA = listA.json<{
        items: Array<{ id: string; title: string }>;
        unreadCount: number;
      }>();
      expect(bodyA.unreadCount).toBe(2);
      expect(bodyA.items.map((n) => n.title).sort()).toEqual(['A 的通知 1', 'A 的通知 2']);

      const firstId = bodyA.items[0]?.id ?? '';
      expectProblem(
        await request(app, {
          method: 'POST',
          url: `/api/notifications/${firstId}/read`,
          headers: { cookie: userB.cookie },
        }),
        'NOT_FOUND',
      );

      const markOne = await request(app, {
        method: 'POST',
        url: `/api/notifications/${firstId}/read`,
        headers: { cookie: userA.cookie },
      });
      expect(markOne.statusCode, markOne.body).toBe(200);
      expect(markOne.json<{ unreadCount: number }>().unreadCount).toBe(1);

      const markAll = await request(app, {
        method: 'POST',
        url: '/api/notifications/read-all',
        headers: { cookie: userA.cookie },
      });
      expect(markAll.statusCode, markAll.body).toBe(200);
      expect(markAll.json<{ unreadCount: number }>().unreadCount).toBe(0);

      const unreadB = await request(app, {
        method: 'GET',
        url: '/api/notifications/unread-count',
        headers: { cookie: userB.cookie },
      });
      expect(unreadB.statusCode, unreadB.body).toBe(200);
      expect(unreadB.json<{ unreadCount: number }>().unreadCount).toBe(1);
    });

    it('7. 健康检查（/health）与 OpenAPI 契约文档（/api/openapi.json）', async () => {
      const live = await request(app, { method: 'GET', url: '/health/live' });
      expect(live.statusCode, live.body).toBe(200);
      expect(live.json()).toEqual({ status: 'ok' });

      const readyRes = await request(app, { method: 'GET', url: '/health/ready' });
      expect(readyRes.statusCode, readyRes.body).toBe(200);
      expect(readyRes.json()).toMatchObject({ status: 'ok', db: 'ok' });

      expectProblem(await request(app, { method: 'GET', url: '/health/metrics' }), 'UNAUTHORIZED');
      const metrics = await request(app, {
        method: 'GET',
        url: '/health/metrics',
        headers: auth(),
      });
      expect(metrics.statusCode, metrics.body).toBe(200);
      expect(metrics.json()).toMatchObject({
        db: { connected: true },
        redis: { pingMs: expect.any(Number) },
      });

      expectProblem(
        await request(app, { method: 'GET', url: '/api/openapi.json' }),
        'UNAUTHORIZED',
      );
      const spec = await request(app, {
        method: 'GET',
        url: '/api/openapi.json',
        headers: auth(),
      });
      expect(spec.statusCode, spec.body).toBe(200);
      const doc = spec.json<{
        openapi: string;
        paths: Record<string, unknown>;
        servers: Array<{ url: string }>;
      }>();
      expect(doc.openapi).toMatch(/^3\.1\./);
      expect(doc.servers).toEqual([{ url: '/api' }]);
      expect(doc.paths).toHaveProperty('/agents');
      expect(doc.paths).toHaveProperty('/servers');
    });
  },
);
