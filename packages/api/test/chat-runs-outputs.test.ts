import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  personalMemoryDir,
  prepareOutputDraft,
  publishOutputSnapshot,
  sdkSessionDir,
} from '@agentport/core';
import { newId, repo } from '@agentport/db';
import {
  type Agent,
  type OutputShare,
  outputShareSchema,
  RUN_CANCEL_PAYLOAD,
  runCancelKey,
  runStreamKey,
} from '@agentport/shared';
import { RedisClient } from 'bun';
import { createApprovalEvaluator } from '../src/modules/runs/approval-policy.js';
import { getQueue, publishRun } from '../src/queue/producer.js';
import {
  ADMIN_BUSINESS_ID,
  cleanup,
  createAgent,
  createServer,
  createTestAccount,
  expectProblem,
  infraReady,
  loginCookie,
  queueIdle,
  request,
  seedRun,
  startApp,
  type TestApp,
  testConfig,
  unique,
} from './helpers.js';
import { listen, type TestServer } from './server.js';

const ready = (await infraReady) && (await queueIdle);

const sha256 = (value: string | Buffer): string =>
  new Bun.CryptoHasher('sha256').update(value).digest('hex');

describe.skipIf(!ready)(
  'chat, runs, sse recovery, attachments, outputs, approvals and memory reviews',
  () => {
    let app: TestApp;
    let server: TestServer;
    let cookie: string;
    let redis: RedisClient;
    const agentSlugs: string[] = [];
    const serverNames: string[] = [];
    const runIds: string[] = [];
    const businessIds: string[] = [];
    const policyIds: string[] = [];

    beforeAll(async () => {
      app = await startApp();
      cookie = await loginCookie(app);
      server = await listen(app);
      redis = new RedisClient(testConfig().REDIS_URL);
    });

    afterAll(async () => {
      await server.close();
      for (const runId of runIds) {
        await getQueue()
          .getJob(runId)
          .then((job) => job?.remove())
          .catch(() => undefined);
        await redis.del(runStreamKey(runId), runCancelKey(runId)).catch(() => undefined);
      }
      for (const slug of agentSlugs) {
        await rm(join(app.config.WORKSPACES_DIR, slug), { recursive: true, force: true });
      }
      for (const bizId of businessIds) {
        await rm(personalMemoryDir(app.config.WORKSPACES_DIR, bizId), {
          recursive: true,
          force: true,
        });
      }
      if (businessIds.length > 0) {
        const ids = app.client.array(businessIds, 'TEXT');
        await app.client.unsafe('delete from memory_reviews where business_id = any($1::text[])', [
          ids,
        ]);
        await app.client.unsafe('delete from memory_changes where business_id = any($1::text[])', [
          ids,
        ]);
        await app.client.unsafe(
          'delete from user_preferences where business_id = any($1::text[])',
          [ids],
        );
        await app.client.unsafe('delete from user_roles where business_id = any($1::text[])', [
          ids,
        ]);
        await app.client.unsafe('delete from "user" where business_id = any($1::text[])', [ids]);
      }
      for (const policyId of policyIds) {
        await repo.toolApprovalPolicies.delete(app.db, policyId).catch(() => undefined);
      }
      await cleanup(app, { agentSlugs, serverNames, runIds });
      redis.close();
      await app.close();
    });

    const auth = () => ({ cookie });

    const newAgent = async (serverIds?: string[]): Promise<Agent> =>
      (
        await createAgent(app, cookie, {
          slug: unique('chat-agent'),
          ...(serverIds === undefined ? {} : { serverIds }),
          track: agentSlugs,
        })
      ).json<Agent>();

    it('1. 发起对话创建会话与 queued run 并入队，历史消息分页与跨专家搜索', async () => {
      const agentA = await newAgent();
      const agentB = await newAgent();

      const chatRes = await request(app, {
        method: 'POST',
        url: '/api/chat',
        headers: auth(),
        payload: { agentId: agentA.id, message: '你好，开始第一轮对话' },
      });
      expect(chatRes.statusCode, chatRes.body).toBe(202);
      const { runId, conversationId } = chatRes.json<{ runId: string; conversationId: string }>();
      runIds.push(runId);

      const job = await getQueue().getJob(runId);
      expect(job?.data).toMatchObject({
        runId,
        agentId: agentA.id,
        conversationId,
        prompt: '你好，开始第一轮对话',
      });

      const baseTime = Date.parse('2026-06-01T00:00:00.000Z');
      for (let i = 1; i <= 4; i += 1) {
        await app.client.unsafe(
          'insert into messages (id, conversation_id, role, content, created_at) values ($1, $2, $3, $4::jsonb, $5)',
          [
            `${conversationId}_m${i}`,
            conversationId,
            i % 2 === 1 ? 'assistant' : 'user',
            JSON.stringify({ type: 'text', text: `历史消息 ${i}` }),
            new Date(baseTime + i * 1_000).toISOString(),
          ],
        );
      }

      const page1 = await request(app, {
        method: 'GET',
        url: `/api/conversations/${conversationId}?limit=2`,
        headers: auth(),
      });
      expect(page1.statusCode, page1.body).toBe(200);
      const body1 = page1.json<{
        messages: Array<{ id: string }>;
        nextCursor: string | null;
      }>();
      expect(body1.messages).toHaveLength(2);
      expect(body1.nextCursor).not.toBeNull();

      const page2 = await request(app, {
        method: 'GET',
        url: `/api/conversations/${conversationId}?limit=2&cursor=${encodeURIComponent(body1.nextCursor ?? '')}`,
        headers: auth(),
      });
      expect(page2.statusCode, page2.body).toBe(200);
      const body2 = page2.json<{ messages: Array<{ id: string }> }>();
      expect(body2.messages).toHaveLength(2);
      const overlap = body1.messages.filter((m1) => body2.messages.some((m2) => m2.id === m1.id));
      expect(overlap).toHaveLength(0);

      const searchToken = unique('cross-token');
      const convB = newId('conversation');
      await repo.chat.createConversation(app.db, {
        id: convB,
        agentId: agentB.id,
        title: `跨专家会话 ${searchToken}`,
        subject: { kind: 'user', businessId: ADMIN_BUSINESS_ID },
      });
      await app.client.unsafe(
        'insert into messages (id, conversation_id, role, content) values ($1, $2, $3, $4::jsonb)',
        [
          newId('message'),
          conversationId,
          'assistant',
          JSON.stringify({ type: 'text', text: `正文命中 ${searchToken}` }),
        ],
      );

      const searched = await request(app, {
        method: 'GET',
        url: `/api/conversations/search?q=${encodeURIComponent(searchToken)}`,
        headers: auth(),
      });
      expect(searched.statusCode, searched.body).toBe(200);
      const hitIds = searched
        .json<{ items: Array<{ id: string; agentId: string }> }>()
        .items.map((item) => item.id);
      expect(hitIds).toEqual(expect.arrayContaining([conversationId, convB]));
    });

    it('2. 取消 queued run（CAS 终态 + 事件发布）与取消 running run（发取消信号）', async () => {
      const agent = await newAgent();

      const queuedChat = await request(app, {
        method: 'POST',
        url: '/api/chat',
        headers: auth(),
        payload: { agentId: agent.id, message: 'cancel queued' },
      });
      expect(queuedChat.statusCode, queuedChat.body).toBe(202);
      const queuedRunId = queuedChat.json<{ runId: string }>().runId;
      runIds.push(queuedRunId);

      const cancelQueued = await request(app, {
        method: 'POST',
        url: `/api/chat/${queuedRunId}/cancel`,
        headers: auth(),
      });
      expect(cancelQueued.statusCode, cancelQueued.body).toBe(202);
      expect(cancelQueued.json()).toEqual({ ok: true });

      const [queuedRow] = await app.client.unsafe<Array<{ status: string }>>(
        'select status from agent_runs where id = $1',
        [queuedRunId],
      );
      expect(queuedRow?.status).toBe('cancelled');
      expect(await getQueue().getJob(queuedRunId)).toBeUndefined();

      const streamEntries = (await redis.xrange(runStreamKey(queuedRunId), '-', '+')) as Array<
        [string, string[]]
      >;
      const payloads = streamEntries.map(([, fields]) => {
        const raw = fields[fields.indexOf('payload') + 1] ?? '{}';
        return JSON.parse(raw) as { type?: string; status?: string };
      });
      expect(payloads.some((e) => e.type === 'run_finished' && e.status === 'cancelled')).toBe(
        true,
      );

      const runningChat = await request(app, {
        method: 'POST',
        url: '/api/chat',
        headers: auth(),
        payload: { agentId: agent.id, message: 'cancel running' },
      });
      expect(runningChat.statusCode, runningChat.body).toBe(202);
      const runningRunId = runningChat.json<{ runId: string }>().runId;
      runIds.push(runningRunId);

      await app.client.unsafe("update agent_runs set status = 'running' where id = $1", [
        runningRunId,
      ]);

      const cancelRunning = await request(app, {
        method: 'POST',
        url: `/api/chat/${runningRunId}/cancel`,
        headers: auth(),
      });
      expect(cancelRunning.statusCode, cancelRunning.body).toBe(202);

      const [runningRow] = await app.client.unsafe<Array<{ status: string }>>(
        'select status from agent_runs where id = $1',
        [runningRunId],
      );
      expect(runningRow?.status).toBe('running');
      expect(await redis.get(runCancelKey(runningRunId))).toBe(RUN_CANCEL_PAYLOAD);
    });

    it('3. SSE 运行事件订阅回放与缺失终态的 DB 恢复', async () => {
      const agent = await newAgent();
      const { runId } = await seedRun(app, agent.id, { runId: unique('sse-run') });
      runIds.push(runId);

      await publishRun(runId, { type: 'text_delta', text: '流式回放正文' });
      await app.client.unsafe(
        "update agent_runs set status = 'succeeded', ended_at = now() where id = $1",
        [runId],
      );

      const res = await fetch(`${server.url}/api/chat/${runId}/events`, {
        headers: { cookie },
      });
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).toContain('"text":"流式回放正文"');
      expect(body).toContain('"type":"replay_truncated"');
      expect(body).toContain('"reason":"terminal_missing"');
      expect(body.match(/"type":"run_finished"/g)).toHaveLength(1);
      expect(body.indexOf('replay_truncated')).toBeLessThan(body.indexOf('run_finished'));
    });

    it('4. 附件上传与校验（合法文件通过、非法路径/类型拒绝）', async () => {
      const agent = await newAgent();
      const content = '# 附件内容\n第一行';
      const okRes = await request(app, {
        method: 'POST',
        url: '/api/chat',
        headers: auth(),
        payload: {
          agentId: agent.id,
          message: '请分析附件',
          attachments: [
            {
              filename: 'notes.md',
              dataBase64: Buffer.from(content).toString('base64'),
            },
          ],
        },
      });
      expect(okRes.statusCode, okRes.body).toBe(202);
      const { runId, conversationId, attachments } = okRes.json<{
        runId: string;
        conversationId: string;
        attachments: Array<{ id: string; filename: string; mimeType: string; size: number }>;
      }>();
      runIds.push(runId);
      expect(attachments).toHaveLength(1);
      expect(attachments[0]).toMatchObject({
        filename: 'notes.md',
        mimeType: 'text/markdown',
        size: Buffer.byteLength(content),
      });

      const storedPath = join(
        app.config.WORKSPACES_DIR,
        agent.slug,
        'conversation-inputs',
        conversationId,
        `${attachments[0]?.id}.md`,
      );
      expect((await stat(storedPath)).size).toBe(Buffer.byteLength(content));

      const badType = await request(app, {
        method: 'POST',
        url: '/api/chat',
        headers: auth(),
        payload: {
          agentId: agent.id,
          message: 'bad ext',
          attachments: [{ filename: 'evil.exe', dataBase64: Buffer.from('MZ').toString('base64') }],
        },
      });
      expectProblem(badType, 'INVALID_INPUT');

      const fakePng = await request(app, {
        method: 'POST',
        url: '/api/chat',
        headers: auth(),
        payload: {
          agentId: agent.id,
          message: 'fake png',
          attachments: [
            { filename: 'fake.png', dataBase64: Buffer.from('not-a-png').toString('base64') },
          ],
        },
      });
      expectProblem(fakePng, 'INVALID_INPUT');

      const badPath = await request(app, {
        method: 'GET',
        url: `/api/conversations/${conversationId}/attachments/${encodeURIComponent('../etc/passwd')}/download`,
        headers: auth(),
      });
      expectProblem(badPath, 'NOT_FOUND');
    });

    it('5. 交付物列表、下载与固定版本公开分享（share token 边界）', async () => {
      const agent = await newAgent();
      const conversationId = newId('conversation');
      await repo.chat.createConversation(app.db, {
        id: conversationId,
        agentId: agent.id,
        title: '交付物会话',
        subject: { kind: 'user', businessId: ADMIN_BUSINESS_ID },
      });
      const outputRunId = unique('out-run');
      const body = '# 季度总结\n\n固定版本内容 ✨\n';
      const draft = await prepareOutputDraft({
        root: app.config.WORKSPACES_DIR,
        slug: agent.slug,
        conversationId,
        runId: outputRunId,
      });
      await mkdir(draft, { recursive: true });
      await writeFile(join(draft, 'report.md'), body);
      await publishOutputSnapshot({
        root: app.config.WORKSPACES_DIR,
        slug: agent.slug,
        conversationId,
        runId: outputRunId,
        status: 'succeeded',
        userMessageId: newId('message'),
        afterMessageId: newId('message'),
      });

      const listed = await request(app, {
        method: 'GET',
        url: `/api/conversations/${conversationId}/outputs`,
        headers: auth(),
      });
      expect(listed.statusCode, listed.body).toBe(200);
      expect(listed.json<{ items: Array<{ runId: string; path: string }> }>().items).toMatchObject([
        { runId: outputRunId, path: 'report.md' },
      ]);

      const downloaded = await request(app, {
        method: 'GET',
        url: `/api/conversations/${conversationId}/outputs/${outputRunId}/download?path=report.md`,
        headers: auth(),
      });
      expect(downloaded.statusCode, downloaded.body).toBe(200);
      expect(downloaded.body).toBe(body);

      const createdShare = await request(app, {
        method: 'POST',
        url: `/api/conversations/${conversationId}/output-shares`,
        headers: auth(),
        payload: { runId: outputRunId, path: 'report.md' },
      });
      expect(createdShare.statusCode, createdShare.body).toBe(201);
      const share: OutputShare = outputShareSchema.parse(createdShare.json());
      const token = share.urlPath.split('#')[1] ?? '';
      expect(token.length).toBeGreaterThan(20);
      expect(share.sha256).toBe(sha256(body));

      expectProblem(
        await request(app, { method: 'GET', url: `/api/public/output-shares/${share.id}` }),
        'NOT_FOUND',
      );
      expectProblem(
        await request(app, {
          method: 'GET',
          url: `/api/public/output-shares/${share.id}`,
          headers: { authorization: 'Bearer wrong-token' },
        }),
        'NOT_FOUND',
      );

      const pubMeta = await request(app, {
        method: 'GET',
        url: `/api/public/output-shares/${share.id}`,
        headers: { authorization: `Bearer ${token}` },
      });
      expect(pubMeta.statusCode, pubMeta.body).toBe(200);
      expect(pubMeta.headers.get('cache-control')).toBe('no-store');
      expect(pubMeta.body).not.toContain(conversationId);

      const pubContent = await request(app, {
        method: 'GET',
        url: `/api/public/output-shares/${share.id}/content`,
        headers: { authorization: `Bearer ${token}` },
      });
      expect(pubContent.statusCode, pubContent.body).toBe(200);
      expect(pubContent.json<{ content: string }>().content).toBe(body);

      const revoked = await request(app, {
        method: 'DELETE',
        url: `/api/output-shares/${share.id}`,
        headers: auth(),
      });
      expect(revoked.statusCode, revoked.body).toBe(204);

      expectProblem(
        await request(app, {
          method: 'GET',
          url: `/api/public/output-shares/${share.id}`,
          headers: { authorization: `Bearer ${token}` },
        }),
        'NOT_FOUND',
      );
    });

    it('6. 工具审批（ask/approval）生命周期（挂起 → 批准/拒绝 → 收敛）', async () => {
      const srv = await createServer(app, cookie, { name: unique('appr-srv'), track: serverNames });
      const agent = await newAgent([srv.id]);

      const seedApproval = async (toolSuffix: string) => {
        const { runId } = await seedRun(app, agent.id, { runId: unique('appr-run') });
        runIds.push(runId);
        const tool = await repo.servers.createApiTool(app.db, {
          serverId: srv.id,
          name: unique(toolSuffix),
          description: '',
          method: 'GET',
          pathTemplate: '/',
          inputSchema: {},
          paramsIn: 'query',
          approvalMode: 'ask',
        });
        const { decisionHash } = await createApprovalEvaluator({
          db: app.db,
          runId,
          serverId: srv.id,
        })({ ...tool, method: 'GET' });
        const req = await app.db.transaction((tx) =>
          repo.runs.requestApproval(tx, {
            runId,
            serverId: srv.id,
            toolName: tool.name,
            decisionHash,
            expiresAt: new Date(Date.now() + 60_000),
          }),
        );
        return { runId, approvalId: req.id, toolName: tool.name };
      };

      const toApprove = await seedApproval('approve-tool');
      const pendingRes = await request(app, {
        method: 'GET',
        url: `/api/runs/${toApprove.runId}/approvals`,
        headers: auth(),
      });
      expect(pendingRes.statusCode, pendingRes.body).toBe(200);
      expect(
        pendingRes.json<{ items: Array<{ id: string; waiting: boolean }> }>().items,
      ).toMatchObject([{ id: toApprove.approvalId, waiting: true }]);

      const approved = await request(app, {
        method: 'POST',
        url: `/api/runs/${toApprove.runId}/approve`,
        headers: auth(),
        payload: { approvalId: toApprove.approvalId },
      });
      expect(approved.statusCode, approved.body).toBe(200);
      expect(approved.json<{ approvedAt: string }>().approvedAt).toEqual(expect.any(String));
      const afterApprove = await request(app, {
        method: 'GET',
        url: `/api/runs/${toApprove.runId}/approvals`,
        headers: auth(),
      });
      expect(
        afterApprove.json<{
          items: Array<{ id: string; approvedAt: string | null; waiting: boolean }>;
        }>().items,
      ).toMatchObject([
        { id: toApprove.approvalId, approvedAt: expect.any(String), waiting: false },
      ]);
      // 批准后再拒绝应冲突收敛
      expectProblem(
        await request(app, {
          method: 'POST',
          url: `/api/runs/${toApprove.runId}/deny`,
          headers: auth(),
          payload: { approvalId: toApprove.approvalId },
        }),
        'CONFLICT',
      );

      const toDeny = await seedApproval('deny-tool');
      const denied = await request(app, {
        method: 'POST',
        url: `/api/runs/${toDeny.runId}/deny`,
        headers: auth(),
        payload: { approvalId: toDeny.approvalId },
      });
      expect(denied.statusCode, denied.body).toBe(200);
      expect(denied.json<{ deniedAt: string }>().deniedAt).toEqual(expect.any(String));
      const afterDeny = await request(app, {
        method: 'GET',
        url: `/api/runs/${toDeny.runId}/approvals`,
        headers: auth(),
      });
      expect(
        afterDeny.json<{
          items: Array<{ id: string; deniedAt: string | null; waiting: boolean }>;
        }>().items,
      ).toMatchObject([{ id: toDeny.approvalId, deniedAt: expect.any(String), waiting: false }]);
      // 拒绝后再批准应冲突收敛
      expectProblem(
        await request(app, {
          method: 'POST',
          url: `/api/runs/${toDeny.runId}/approve`,
          headers: auth(),
          payload: { approvalId: toDeny.approvalId },
        }),
        'CONFLICT',
      );
    });

    it('7. 记忆提案（memory review）生成与采纳写回个人记忆', async () => {
      const reviewer = await createTestAccount(app, cookie, { systemKeys: ['admin'] });
      businessIds.push(reviewer.businessId);
      const agent = await newAgent();

      const conversationId = newId('conversation');
      await repo.chat.createConversation(app.db, {
        id: conversationId,
        agentId: agent.id,
        title: '偏好提取来源',
        subject: { kind: 'user', businessId: reviewer.businessId },
      });
      const msgId = newId('message');
      await app.client.unsafe(
        'insert into messages (id, conversation_id, role, content) values ($1, $2, $3, $4::jsonb)',
        [
          msgId,
          conversationId,
          'user',
          JSON.stringify({ type: 'text', text: '以后回答都保持简洁中文' }),
        ],
      );
      // 确保 sdkSessionDir 存在时不冲突
      expect(sdkSessionDir(app.config.WORKSPACES_DIR, agent.slug, conversationId)).toContain(
        conversationId,
      );

      const created = await request(app, {
        method: 'POST',
        url: '/api/memory-reviews',
        headers: { cookie: reviewer.cookie, 'idempotency-key': crypto.randomUUID() },
        payload: {
          modelAgentId: agent.id,
          target: { kind: 'personal' },
          sources: [{ conversationId }],
        },
      });
      expect(created.statusCode, created.body).toBe(202);
      const { runId } = created.json<{ runId: string }>();
      runIds.push(runId);

      const proposedContent = '- 回复始终使用简洁中文';
      await app.client.unsafe('update memory_reviews set proposal = $2::jsonb where run_id = $1', [
        runId,
        JSON.stringify({
          summary: '沉淀用户语言偏好',
          proposedContent,
          evidence: [{ messageId: msgId, quote: '以后回答都保持简洁中文', kind: 'user_fact' }],
        }),
      ]);
      await app.client.unsafe(
        "update agent_runs set status = 'succeeded', ended_at = now() where id = $1",
        [runId],
      );

      const applied = await request(app, {
        method: 'POST',
        url: `/api/memory-reviews/${runId}/apply`,
        headers: { cookie: reviewer.cookie },
      });
      expect(applied.statusCode, applied.body).toBe(200);

      const memoryRes = await request(app, {
        method: 'GET',
        url: '/api/me/memory',
        headers: { cookie: reviewer.cookie },
      });
      expect(memoryRes.statusCode, memoryRes.body).toBe(200);
      expect(memoryRes.json<{ content: string }>().content).toBe(proposedContent);
    });

    it('8. OpenUI 动作来源校验、段内声明工具校验与审批策略变更导致 decisionHash 失效', async () => {
      const srv = await createServer(app, cookie, {
        name: unique('openui-srv'),
        track: serverNames,
      });
      const declaredTool = await repo.servers.createApiTool(app.db, {
        serverId: srv.id,
        name: unique('declared_tool'),
        description: '',
        method: 'GET',
        pathTemplate: '/',
        inputSchema: {},
        paramsIn: 'query',
        approvalMode: 'ask',
      });
      const undeclaredTool = await repo.servers.createApiTool(app.db, {
        serverId: srv.id,
        name: unique('undeclared_tool'),
        description: '',
        method: 'GET',
        pathTemplate: '/',
        inputSchema: {},
        paramsIn: 'query',
        approvalMode: 'allow',
      });

      const slug = unique('openui-agent');
      agentSlugs.push(slug);
      const agentRes = await request(app, {
        method: 'POST',
        url: '/api/agents',
        headers: auth(),
        payload: {
          slug,
          name: `Agent ${slug}`,
          systemPrompt: 'You are helpful.',
          uiFormat: 'openui',
          serverIds: [srv.id],
        },
      });
      expect(agentRes.statusCode, agentRes.body).toBe(201);
      const agent = agentRes.json<Agent>();

      const missingSourceRes = await request(app, {
        method: 'POST',
        url: '/api/chat',
        headers: auth(),
        payload: {
          agentId: agent.id,
          message: 'go',
          openuiAction: { type: 'continue_conversation', message: 'go', params: {} },
        },
      });
      expectProblem(missingSourceRes, 'INVALID_INPUT');

      const conversationId = newId('conversation');
      await repo.chat.createConversation(app.db, {
        id: conversationId,
        agentId: agent.id,
        title: 'OpenUI 工具回归',
        subject: { kind: 'user', businessId: ADMIN_BUSINESS_ID },
      });

      const declaredToolName = `mcp__${srv.name}__${declaredTool.name}`;
      const undeclaredToolName = `mcp__${srv.name}__${undeclaredTool.name}`;
      const messageId = newId('message');
      const uiProgram = [
        '```openui-lang',
        'root = Card([q])',
        `q = Query(${JSON.stringify(declaredToolName)}, {}, {})`,
        '```',
      ].join('\n');
      await app.client.unsafe(
        'insert into messages (id, conversation_id, role, content, ui_format, ui_program) values ($1, $2, $3, $4::jsonb, $5, $6)',
        [
          messageId,
          conversationId,
          'assistant',
          JSON.stringify({ type: 'text', text: uiProgram }),
          'openui',
          uiProgram,
        ],
      );

      const undeclaredRes = await request(app, {
        method: 'POST',
        url: `/api/chat/${conversationId}/openui/tools/${encodeURIComponent(undeclaredToolName)}`,
        headers: auth(),
        payload: { messageId, blockKey: 's0', args: {} },
      });
      expectProblem(undeclaredRes, 'FORBIDDEN');
      expect(undeclaredRes.body).toContain('该界面段未声明此工具调用');

      const firstCall = await request(app, {
        method: 'POST',
        url: `/api/chat/${conversationId}/openui/tools/${encodeURIComponent(declaredToolName)}`,
        headers: auth(),
        payload: { messageId, blockKey: 's0', args: {} },
      });
      expect(firstCall.statusCode, firstCall.body).toBe(202);
      const firstBody = firstCall.json<{ status: string; approvalId: string }>();
      expect(firstBody.status).toBe('approval_required');
      expect(typeof firstBody.approvalId).toBe('string');
      expect(firstBody.approvalId.length).toBeGreaterThan(0);

      const approvedRes = await request(app, {
        method: 'POST',
        url: `/api/chat/${conversationId}/openui/approvals/${firstBody.approvalId}/approve`,
        headers: auth(),
      });
      expect(approvedRes.statusCode, approvedRes.body).toBe(200);

      const [firstApprovalRow] = await app.client.unsafe<Array<{ decision_hash: string }>>(
        'select decision_hash from approval_requests where id = $1',
        [firstBody.approvalId],
      );
      const firstDecisionHash = firstApprovalRow?.decision_hash ?? '';
      expect(firstDecisionHash.length).toBeGreaterThan(0);

      const cachedApproval = await repo.openui.getOpenUiApproval(
        app.db,
        conversationId,
        srv.id,
        declaredToolName,
        firstDecisionHash,
      );
      expect(cachedApproval).toMatchObject({
        id: firstBody.approvalId,
        approvedAt: expect.any(Date),
      });

      const policy = await repo.toolApprovalPolicies.create(
        app.db,
        {
          agentId: agent.id,
          serverId: srv.id,
          toolId: declaredTool.id,
          role: null,
          httpMethod: null,
          pathTemplate: null,
          approvalMode: 'ask',
          enabled: true,
        },
        ADMIN_BUSINESS_ID,
      );
      policyIds.push(policy.id);

      const secondCall = await request(app, {
        method: 'POST',
        url: `/api/chat/${conversationId}/openui/tools/${encodeURIComponent(declaredToolName)}`,
        headers: auth(),
        payload: { messageId, blockKey: 's0', args: {} },
      });
      expect(secondCall.statusCode, secondCall.body).toBe(202);
      const secondBody = secondCall.json<{ status: string; approvalId: string }>();
      expect(secondBody.status).toBe('approval_required');
      expect(secondBody.approvalId).not.toBe(firstBody.approvalId);

      const [secondApprovalRow] = await app.client.unsafe<Array<{ decision_hash: string }>>(
        'select decision_hash from approval_requests where id = $1',
        [secondBody.approvalId],
      );
      expect(secondApprovalRow?.decision_hash).not.toBe(firstDecisionHash);
    });
  },
);
