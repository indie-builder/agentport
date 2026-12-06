import { afterAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { lstat, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { newId, repo, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import { and, eq, ne } from 'drizzle-orm';

import { createSandboxEnvFactory } from '../src/handlers.js';
import { runIngest } from '../src/knowledge/ingestion.js';
import { persistRunMessages } from '../src/messages.js';
import { startModelProxy } from '../src/model-proxy.js';
import { finalizeRun } from '../src/run-finish.js';
import { runAgentJob } from '../src/runs/execute.js';
import type { SandboxCreateOptions } from '../src/sandbox/docker.js';
import { memoryMountFor } from '../src/sandbox/sessions.js';
import {
  EVAL_LOST_ERROR,
  LOST_RUN_ERROR,
  reconcileOrphanedEvalRuns,
  reconcileOrphanedRuns,
} from '../src/scheduling/reconcile.js';
import {
  processScheduleTrigger,
  type ScheduleTriggerJobLike,
  startScheduleScheduler,
} from '../src/scheduling/scheduler.js';
import { createReadyLifecycleHarness } from './fixtures/lifecycle-harness.js';

const T = schema;
const redisUrl = process.env.REDIS_URL ?? '';
const harness = await createReadyLifecycleHarness(redisUrl);
const mountOf = (mounts: NonNullable<SandboxCreateOptions['extraMounts']>, path: string) =>
  mounts.find((m) => m.containerPath === path);

describe.skipIf(harness === null)('worker run execution lifecycle', () => {
  if (harness === null) return;
  const h = harness;
  beforeEach(() => h.sbx.reset());
  afterAll(() => h.close());

  it('1. 认领 queued→running、拦截重复投递、重查执行主体权限并保证 CAS 终态只写一次', async () => {
    const user = await h.seedUser();
    await h.db.update(T.authUsers).set({ disabled: true }).where(eq(T.authUsers.id, user.userId));
    const denied = await h.seedRun({ businessId: user.businessId });
    await runAgentJob(denied.job, h.runDeps);

    expect(await h.runRow(denied.runId)).toMatchObject({ status: 'failed', errorKind: 'agent' });
    expect(h.sbx.started).toHaveLength(0);
    const auditWhere = and(eq(T.auditLog.target, denied.runId), eq(T.auditLog.action, 'agent.run.denied'));
    expect(await h.db.select().from(T.auditLog).where(auditWhere)).toHaveLength(1);

    await h.db.update(T.authUsers).set({ disabled: false }).where(eq(T.authUsers.id, user.userId));
    const claimed = await h.seedRun({
      businessId: user.businessId,
      agentId: denied.agentId,
      conversationId: denied.conversationId,
    });
    const started = Promise.withResolvers<void>();
    h.sbx.behavior = { holdUntilRelease: true, onStarted: started.resolve };
    const firstExec = runAgentJob(claimed.job, h.runDeps);
    await started.promise;

    expect(await h.runRow(claimed.runId)).toMatchObject({
      status: 'running',
      startedAt: expect.any(Date),
    });
    await runAgentJob(claimed.job, h.runDeps);
    expect(h.sbx.started).toEqual([claimed.runId]);

    const finBase = { db: h.db, logger: h.logger, runId: claimed.runId };
    expect(
      await finalizeRun({
        ...finBase,
        event: { type: 'run_finished', status: 'failed', error: 'external winner' },
        values: { error: 'external winner', errorKind: 'infra', turns: 4 },
        audit: { action: 'agent.run.finished', status: 'error' },
      }),
    ).toBe(true);
    expect(
      await finalizeRun({
        ...finBase,
        event: { type: 'run_finished', status: 'succeeded' },
        audit: { action: 'agent.run.finished', status: 'ok' },
      }),
    ).toBe(false);

    h.sbx.releaseHeld?.();
    await firstExec;
    expect(await h.runRow(claimed.runId)).toMatchObject({
      status: 'failed',
      error: 'external winner',
    });
  });

  it('2. 每轮渲染工作区（native_auto / proposal_only / 频道强制只读 / 禁用不挂）并清理已解绑旧文件', async () => {
    const user = await h.seedUser();
    const [oldSkillId, newSkillId] = [newId('skill'), newId('skill')];
    const [oldSlug, newSlug] = [`old-${oldSkillId.slice(4, 10)}`, `new-${newSkillId.slice(4, 10)}`];
    await h.db.insert(T.skills).values([
      { id: oldSkillId, slug: oldSlug, name: 'Old', description: 'old', body: 'old body' },
      { id: newSkillId, slug: newSlug, name: 'New', description: 'new', body: 'new body' },
    ]);

    const parent = await h.seedRun({
      businessId: user.businessId,
      memoryPolicy: { ...S.DEFAULT_MEMORY_POLICY, enabled: true, writeMode: 'native_auto' },
    });
    const child = await h.seedAgent(user.businessId, { parentId: parent.agentId });
    const subMount = `${S.SUBAGENT_MEMORY_CONTAINER_DIR}/${child.slug}`;
    await h.db.insert(T.agentSkills).values({ agentId: parent.agentId, skillId: oldSkillId });

    await runAgentJob(parent.job, h.runDeps);
    const opt1 = h.sbx.created.at(-1);
    const m1 = opt1?.extraMounts ?? [];
    expect(mountOf(m1, S.MEMORY_CONTAINER_DIR)?.readonly).toBe(false);
    expect(mountOf(m1, subMount)?.readonly).toBe(false);
    expect(mountOf(m1, S.INPUTS_CONTAINER_DIR)?.readonly).toBe(true);
    expect(mountOf(m1, S.USER_CONTAINER_DIR)?.readonly).toBe(true);
    expect(mountOf(m1, S.OUTPUTS_CONTAINER_DIR)?.readonly).not.toBe(true);

    const ws = opt1?.workspaceDir ?? '';
    expect(await readFile(join(ws, '.claude', 'skills', oldSlug, 'SKILL.md'), 'utf8')).toContain('old body');
    await expect(lstat(join(ws, '.mcp.json'))).rejects.toThrow(/ENOENT/);

    await h.db
      .delete(T.agentSkills)
      .where(and(eq(T.agentSkills.agentId, parent.agentId), eq(T.agentSkills.skillId, oldSkillId)));
    await h.db.insert(T.agentSkills).values({ agentId: parent.agentId, skillId: newSkillId });
    const setMode = (writeMode: 'native_auto' | 'proposal_only') =>
      h.db
        .update(T.agents)
        .set({ memoryPolicy: { ...S.DEFAULT_MEMORY_POLICY, enabled: true, writeMode } })
        .where(eq(T.agents.id, parent.agentId));
    await setMode('proposal_only');
    const r2 = await h.seedRun({
      businessId: user.businessId,
      agentId: parent.agentId,
      conversationId: parent.conversationId,
    });
    await runAgentJob(r2.job, h.runDeps);
    const m2 = h.sbx.created.at(-1)?.extraMounts ?? [];
    expect(mountOf(m2, S.MEMORY_CONTAINER_DIR)?.readonly).toBe(true);
    expect(mountOf(m2, subMount)?.readonly).toBe(true);
    await expect(lstat(join(ws, '.claude', 'skills', oldSlug))).rejects.toThrow(/ENOENT/);
    expect(await readFile(join(ws, '.claude', 'skills', newSlug, 'SKILL.md'), 'utf8')).toContain('new body');

    await setMode('native_auto');
    const lane = await h.seedChannelLane(user.businessId, parent.agentId);
    const r3 = await h.seedRun({
      businessId: user.businessId,
      agentId: parent.agentId,
      ...lane,
      trigger: 'channel',
    });
    await runAgentJob(r3.job, h.runDeps);
    const m3 = h.sbx.created.at(-1)?.extraMounts ?? [];
    expect(mountOf(m3, S.MEMORY_CONTAINER_DIR)?.readonly).toBe(true);
    expect(mountOf(m3, subMount)?.readonly).toBe(true);
    expect(mountOf(m3, S.USER_CONTAINER_DIR)).toBeUndefined();
    expect(memoryMountFor({ ...S.DEFAULT_MEMORY_POLICY, enabled: false, writeMode: 'native_auto' }, '/m')).toEqual({});
  });

  it('3. 持久化助手消息与工具调用（含脱敏与终态围栏）、发布交付物快照并写入带 TTL 的 Redis 流', async () => {
    const user = await h.seedUser();
    const fx = await h.seedRun({ businessId: user.businessId });
    const evs: S.ChatEvent[] = [
      {
        type: 'assistant_text',
        text: '结果含密钥 sk-ant-abcdefghijklmnopqrstuvwxyz012345',
        blockIndex: 0,
        sdkUuid: '11111111-2222-4333-8444-555555555555',
      },
      { type: 'tool_start', toolUseId: 'toolu_1', name: 'Write' },
      { type: 'tool_input', toolUseId: 'toolu_1', json: '{"path":"report/summary.md"}' },
      {
        type: 'tool_result',
        toolUseId: 'toolu_1',
        content: 'written',
        todos: [{ content: '交付报告', activeForm: '写入中', status: 'completed' }],
      },
      {
        type: 'run_finished',
        status: 'succeeded',
        costUsd: 0.12,
        turns: 2,
        sessionId: 'sdk-stream-session',
        inputTokens: 42,
        outputTokens: 18,
      },
    ];
    h.sbx.behavior = {
      events: evs,
      outputFile: { relativePath: 'report/summary.md', content: '# 最终报告\n' },
    };
    await runAgentJob(fx.job, h.runDeps);

    const saved = await h.db
      .select()
      .from(T.messages)
      .where(and(eq(T.messages.runId, fx.runId), ne(T.messages.role, 'user')));
    expect(saved).toHaveLength(3);
    expect(saved[0]?.content).toMatchObject({ type: 'text', text: '结果含密钥 sk-a***' });
    expect(saved[1]?.content).toMatchObject({ type: 'tool_use', id: 'toolu_1', name: 'Write' });
    expect(saved[2]?.content).toMatchObject({
      type: 'tool_result',
      toolUseId: 'toolu_1',
      todos: [{ content: '交付报告', status: 'completed' }],
    });
    expect((await repo.chat.getConversationSdkState(h.db, fx.conversationId))?.sdkSessionId).toBe('sdk-stream-session');
    const reWrite = await persistRunMessages(h.db, {
      agentId: fx.agentId,
      conversationId: fx.conversationId,
      runId: fx.runId,
      events: evs,
    });
    expect(reWrite.written).toBe(false);

    const outBase = join(h.workdir, fx.slug, 'conversation-outputs', fx.conversationId);
    const manifest = JSON.parse(await readFile(join(outBase, 'runs', fx.runId, 'manifest.json'), 'utf8')) as {
      status: string;
      files: Array<{ path: string }>;
    };
    expect(manifest.status).toBe('succeeded');
    expect(manifest.files.map((f) => f.path)).toEqual(['report/summary.md']);
    expect(await readFile(join(outBase, 'runs', fx.runId, 'files', 'report', 'summary.md'), 'utf8')).toBe(
      '# 最终报告\n',
    );
    await expect(lstat(join(outBase, 'drafts', fx.runId))).rejects.toThrow(/ENOENT/);

    const stream = await h.readStream(fx.runId);
    expect(stream.map((e) => e.type)).toEqual([
      'run_started',
      'assistant_text',
      'tool_start',
      'tool_input',
      'tool_result',
      'run_finished',
    ]);
    expect(JSON.stringify(stream)).not.toContain('sk-ant-abcdefghijklmnopqrstuvwxyz012345');
    const ttl = await h.withRedis((r) => r.ttl(S.runStreamKey(fx.runId)));
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(3600);
  });

  it('4. 模型代理短期 token 鉴权、撤销、外发拦截与脱敏（真实 key 不进入沙盒）', async () => {
    const realKey = 'sk-real-upstream-secret-key-999999';
    const seenKeys: Array<string | null> = [];
    const upstreamUrl = h.startHttpStub((req) => {
      seenKeys.push(req.headers.get('x-api-key'));
      return Response.json({ id: 'msg_ok', type: 'message' });
    });
    const proxy = await startModelProxy({
      logger: h.logger,
      upstreamBaseUrl: upstreamUrl,
      apiKey: realKey,
      resolveRun: async (t) => (t.startsWith('run_') ? { runId: t } : null),
      checkOutbound: async ({ body }) => ({
        blocked: body.toString('utf8').includes('FORBIDDEN_SECRET'),
        body,
      }),
    });
    if (!proxy) throw new Error('model proxy failed to start');
    try {
      const runId = newId('run');
      const env = createSandboxEnvFactory(h.config, proxy)(h.config.SANDBOX_API_URL, runId);
      expect(env).toMatchObject({
        ANTHROPIC_BASE_URL: proxy.url,
        ANTHROPIC_API_KEY: '',
        ANTHROPIC_AUTH_TOKEN: runId,
      });
      expect(JSON.stringify(env)).not.toContain(realKey);

      const post = async (token: string, body: Record<string, string>) => {
        const res = await fetch(`${proxy.localUrl}/v1/messages`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        await res.text();
        return res.status;
      };
      expect(await post('run_unissued', { model: 'claude-test' })).toBe(401);
      expect(await post(runId, { model: 'claude-test' })).toBe(200);
      expect(seenKeys).toEqual([realKey]);
      expect(await post(runId, { model: 'claude-test', content: 'FORBIDDEN_SECRET' })).toBe(403);
      proxy.revokeToken(runId);
      expect(await post(runId, { model: 'claude-test' })).toBe(401);
      expect(seenKeys).toHaveLength(1);
    } finally {
      await proxy.close();
    }
    expect(S.redactSecrets('Authorization: Bearer abcdefghijklmnop1234')).toBe('Authorization: Bearer abcd***');
    expect(S.redactSecrets('DATABASE_PASSWORD=hunter2 key=sk-projAbCdEf0123456789xyz')).toBe(
      'DATABASE_PASSWORD=hunt*** key=sk-p***',
    );
    expect(S.redactChatEvent({ type: 'run_finished', status: 'failed', error: `leaked ${realKey}` })).toMatchObject({
      error: 'leaked sk-r***',
    });

    const events: string[] = [];
    let failServed = false;
    const servedHold = Promise.withResolvers<void>();
    const sseTailHold = Promise.withResolvers<void>();
    const sseUpstream = h.startHttpStub(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            async start(ctrl) {
              const enc = new TextEncoder();
              ctrl.enqueue(enc.encode('event: content_block_start\ndata: {"type":"content_block_start"}\n\n'));
              if (!failServed) await sseTailHold.promise;
              ctrl.enqueue(enc.encode('event: message_stop\ndata: {"type":"message_stop"}\n\n'));
              ctrl.close();
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ),
    );
    const streamProxy = await startModelProxy({
      logger: h.logger,
      upstreamBaseUrl: sseUpstream,
      resolveRun: async (t) => ({ runId: t }),
      resolveProviders: async () => ({
        routed: true,
        blocked: false,
        providers: [{ providerId: 'prov_stream', baseUrl: new URL(sseUpstream), credential: 'k' }],
      }),
      recordProviderServed: async () => {
        events.push('served:start');
        if (failServed) throw new Error('db write failed');
        await servedHold.promise;
        events.push('served:done');
      },
      recordProviderResult: async () => {
        events.push('result');
      },
    });
    if (!streamProxy) throw new Error('stream proxy failed');
    try {
      const runId = newId('run');
      streamProxy.issueToken(runId);
      const res = await fetch(`${streamProxy.localUrl}/v1/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${runId}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'claude-test' }),
      });
      expect(res.status).toBe(200);
      expect(events).toEqual(['served:start']);
      const reader = res.body!.getReader();
      const firstChunk = await reader.read();
      expect(new TextDecoder().decode(firstChunk.value)).toContain('content_block_start');
      expect(events).toEqual(['served:start']);
      sseTailHold.resolve();
      const secondChunk = await reader.read();
      expect(new TextDecoder().decode(secondChunk.value)).toContain('message_stop');
      const tailRead = reader.read();
      await Bun.sleep(15);
      expect(events).toEqual(['served:start']);
      servedHold.resolve();
      expect((await tailRead).done).toBe(true);
      expect(events).toEqual(['served:start', 'served:done', 'result']);

      events.length = 0;
      failServed = true;
      const errRes = await fetch(`${streamProxy.localUrl}/v1/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${runId}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'claude-test' }),
      });
      expect(errRes.status).toBe(200);
      expect(await errRes.text()).toContain('message_stop');
      expect(events).toEqual(['served:start', 'result']);
    } finally {
      await streamProxy.close();
    }
  });

  it('5. 异常恢复与对账：收敛卡死 run、pendingFinish 停稳交接与评估孤儿对账', async () => {
    const user = await h.seedUser();
    const runsQ = await h.openTestQueue<S.AgentRunJob>(`rec-runs-${crypto.randomUUID()}`);
    const evalQ = await h.openTestQueue(`rec-evals-${crypto.randomUUID()}`);
    try {
      const stale = new Date(Date.now() - 20 * 60_000);
      const lost = await h.seedRun({ businessId: user.businessId });
      const kept = await h.seedRun({
        businessId: user.businessId,
        agentId: lost.agentId,
        conversationId: lost.conversationId,
      });
      for (const id of [lost.runId, kept.runId])
        await h.db.update(T.agentRuns).set({ createdAt: stale }).where(eq(T.agentRuns.id, id));
      await runsQ.queue.add(
        'run',
        {
          runId: kept.runId,
          agentId: lost.agentId,
          conversationId: lost.conversationId,
          prompt: 'w',
        },
        { jobId: kept.runId },
      );

      const cleanupRun = (i: { runId: string; conversationId: string; sandboxId: string }) =>
        h.sessionSandboxes.cleanup(i.conversationId, i.sandboxId, i.runId);
      expect(await reconcileOrphanedRuns(h.db, h.logger, 10_000, runsQ.queue, cleanupRun)).toBe(1);
      expect(await h.runRow(lost.runId)).toMatchObject({ status: 'failed', error: LOST_RUN_ERROR });
      expect((await h.runRow(kept.runId))?.status).toBe('queued');
      expect(await h.readStream(lost.runId)).toContainEqual({
        type: 'run_finished',
        status: 'failed',
        error: LOST_RUN_ERROR,
      });

      h.sbx.destroyFails = 2;
      const pending = await h.seedRun({ businessId: user.businessId });
      const started = Promise.withResolvers<void>();
      h.sbx.behavior = {
        unconfirmedCancel: true,
        events: [
          { type: 'assistant_text', text: 'partial', blockIndex: 0 },
          {
            type: 'run_finished',
            status: 'cancelled',
            failureKind: 'cancelled',
            costUsd: 0.25,
            turns: 1,
            sessionId: 'sdk-pending',
          },
        ],
        onStarted: started.resolve,
      };
      const running = runAgentJob(pending.job, h.runDeps);
      await started.promise;
      await h.cancelRun(pending.runId);
      await running;

      expect(await h.runRow(pending.runId)).toMatchObject({
        status: 'running',
        endedAt: null,
        pendingFinish: { status: 'cancelled', costUsd: 0.25 },
      });
      expect((await h.readStream(pending.runId)).filter((e) => e.type === 'run_finished')).toHaveLength(0);
      expect(await reconcileOrphanedRuns(h.db, h.logger, 10_000, runsQ.queue, cleanupRun)).toBe(0);
      expect(await reconcileOrphanedRuns(h.db, h.logger, 10_000, runsQ.queue, cleanupRun)).toBe(1);
      expect(await h.runRow(pending.runId)).toMatchObject({
        status: 'cancelled',
        pendingFinish: null,
      });
      expect((await h.readStream(pending.runId)).filter((e) => e.type === 'run_finished')).toHaveLength(1);

      const evalStale = new Date(Date.now() - 2 * 60 * 60_000);
      const [lostEvalId, keptEvalId] = [newId('evalRun'), newId('evalRun')];
      await h.db.insert(T.evalRuns).values([
        {
          id: lostEvalId,
          agentId: lost.agentId,
          status: 'running',
          createdAt: evalStale,
          claimedAt: evalStale,
          createdBy: user.businessId,
        },
        {
          id: keptEvalId,
          agentId: pending.agentId,
          status: 'running',
          createdAt: evalStale,
          claimedAt: evalStale,
          createdBy: user.businessId,
        },
      ]);
      await evalQ.queue.add('eval', { evalRunId: keptEvalId }, { jobId: keptEvalId });
      expect(await reconcileOrphanedEvalRuns(h.db, h.logger, evalQ.queue)).toBe(1);
      expect(await h.evalRow(lostEvalId)).toMatchObject({
        status: 'failed',
        error: EVAL_LOST_ERROR,
      });
      expect((await h.evalRow(keptEvalId))?.status).toBe('running');
    } finally {
      await Promise.all([runsQ.close(), evalQ.close()]);
    }
  });

  it('6. 定时任务调度同步与幂等触发 + 知识库文档摄取向量化与失败回落', async () => {
    const user = await h.seedUser([
      { id: 'agents.use', scope: 'authorized_agents' },
      { id: 'schedules.manage', scope: 'maintained_agents' },
    ]);
    const { agentId } = await h.seedAgent(user.businessId);
    const [enabledId, disabledId] = [newId('schedule'), newId('schedule')];
    const schedBase = { agentId, createdBy: user.businessId, executeAsBusinessId: user.businessId };
    await h.db.insert(T.agentSchedules).values([
      {
        ...schedBase,
        id: enabledId,
        name: 'daily',
        cron: '*/5 * * * *',
        prompt: '简报',
        enabled: true,
      },
      {
        ...schedBase,
        id: disabledId,
        name: 'paused',
        cron: '0 9 * * *',
        prompt: '跳过',
        enabled: false,
      },
    ]);

    const prefix = `sched-lc-${crypto.randomUUID().slice(0, 8)}`;
    const schedQ = await h.openTestQueue<S.ScheduleTriggerJob>(S.SCHEDULE_TRIGGERS_QUEUE, prefix);
    const runsQ = await h.openTestQueue<S.AgentRunJob>(`${S.RUNS_QUEUE}-lc-${crypto.randomUUID()}`);
    await schedQ.queue.upsertJobScheduler(...S.scheduleTriggerArgs('ghost-schedule', '* * * * *', 'Asia/Shanghai'));
    const scheduler = startScheduleScheduler({
      db: h.db,
      logger: h.logger,
      redisUrl,
      reconcileMs: 300_000,
      prefix,
    });
    const procDeps = { db: h.db, logger: h.logger, runsQueue: runsQ.queue };
    try {
      await scheduler.sync();
      expect((await schedQ.queue.getJobScheduler(enabledId))?.pattern).toBe('*/5 * * * *');
      expect(await schedQ.queue.getJobScheduler(disabledId)).toBeUndefined();
      expect(await schedQ.queue.getJobScheduler('ghost-schedule')).toBeUndefined();

      const plannedAt = Date.now();
      const job: ScheduleTriggerJobLike = {
        data: { scheduleId: enabledId },
        opts: { prevMillis: plannedAt },
        updateData: async (next) => {
          job.data = next;
        },
      };
      expect(await processScheduleTrigger(procDeps, job)).toBe('fired');
      expect(await processScheduleTrigger(procDeps, job)).toBe('fired');
      const runs = await h.db.select().from(T.agentRuns).where(eq(T.agentRuns.agentId, agentId));
      expect(runs).toHaveLength(1);
      expect(runs[0]?.trigger).toBe('schedule');
      expect(await runsQ.queue.getJob(runs[0]?.id ?? '')).toBeDefined();

      const trig = (prevMillis: number): ScheduleTriggerJobLike => ({
        data: { scheduleId: enabledId },
        opts: { prevMillis },
        updateData: async () => undefined,
      });
      expect(await processScheduleTrigger(procDeps, trig(plannedAt - 60_000))).toBe('duplicate');
      await h.db
        .delete(T.rolePermissions)
        .where(and(eq(T.rolePermissions.roleId, user.roleId), eq(T.rolePermissions.permissionId, 'schedules.manage')));
      expect(await processScheduleTrigger(procDeps, trig(plannedAt + 300_000))).toBe('skipped');
    } finally {
      await scheduler.close();
      await Promise.all([runsQ.close(), schedQ.close()]);
    }

    const kb = await h.seedKnowledgeFixture();
    const okDoc = await kb.upload('# 产品手册\n\n第一章：架构。\n\n第二章：部署。', 'ok.md');
    await runIngest(kb.deps, okDoc.job, new AbortController().signal);
    const stored = await repo.knowledge.getDocument(h.db, okDoc.documentId);
    expect(stored?.status).toBe('ready');
    const chunks = await repo.knowledge.listChunks(h.db, stored?.currentVersionId ?? '');
    expect(chunks?.items).toHaveLength(3);
    expect(chunks?.items[0]?.embedding).toHaveLength(1024);
    expect(chunks?.items[0]?.searchText).toContain('产品');
    const mdPath = join(kb.kbDir, 'docs', okDoc.documentId, stored?.currentVersionId ?? '', 'markdown.md');
    expect((await stat(mdPath)).size).toBeGreaterThan(0);

    const badDoc = await kb.upload('corrupt', 'bad.md');
    const badDeps = {
      ...kb.deps,
      parse: async () => {
        throw new Error('parser crashed');
      },
    };
    await expect(runIngest(badDeps, badDoc.job, new AbortController().signal)).rejects.toThrow('parser crashed');
    expect(await repo.knowledge.getDocument(h.db, badDoc.documentId)).toMatchObject({
      status: 'failed',
      currentVersionId: null,
    });
  });

  it('7. 同会话无 MCP 多轮复用生成一致 persistentKey 与会话级代理绑定，绑定 MCP 后回落 per-run token', async () => {
    const user = await h.seedUser();
    const bindSpy = spyOn(h.runDeps.modelProxy, 'bindSessionRun');
    const unbindSpy = spyOn(h.runDeps.modelProxy, 'unbindSessionRun');
    try {
      const r1 = await h.seedRun({ businessId: user.businessId });
      await runAgentJob(r1.job, h.runDeps);

      const r2 = await h.seedRun({
        businessId: user.businessId,
        agentId: r1.agentId,
        conversationId: r1.conversationId,
      });
      await runAgentJob(r2.job, h.runDeps);

      expect(h.sbx.created).toHaveLength(1);
      expect(h.sbx.startFrames).toHaveLength(2);
      const [f1, f2] = h.sbx.startFrames;
      expect(f1?.task.persistentKey ?? '').toMatch(/^[a-f0-9]{64}$/);
      expect(f2?.task.persistentKey).toBe(f1?.task.persistentKey);
      expect(f1?.env.ANTHROPIC_AUTH_TOKEN ?? '').toMatch(/^stok_/);
      expect(f2?.env.ANTHROPIC_AUTH_TOKEN).toBe(f1?.env.ANTHROPIC_AUTH_TOKEN);
      expect(f1?.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe('1');
      expect(bindSpy.mock.calls.map(([tok, b]) => [tok, b.runId])).toEqual([
        [f1?.env.ANTHROPIC_AUTH_TOKEN ?? '', r1.runId],
        [f1?.env.ANTHROPIC_AUTH_TOKEN ?? '', r2.runId],
      ]);
      expect(unbindSpy.mock.calls).toEqual([
        [f1?.env.ANTHROPIC_AUTH_TOKEN ?? '', r1.runId],
        [f1?.env.ANTHROPIC_AUTH_TOKEN ?? '', r2.runId],
      ]);

      const srvId = newId('server');
      await h.db.insert(T.servers).values({
        id: srvId,
        name: `mcp-${srvId.slice(4, 10)}`,
        kind: 'http',
        config: { url: 'https://mcp.example.com/sse', headers: {} },
      });
      await h.db.insert(T.agentServers).values({ agentId: r1.agentId, serverId: srvId });

      const r3 = await h.seedRun({
        businessId: user.businessId,
        agentId: r1.agentId,
        conversationId: r1.conversationId,
      });
      await runAgentJob(r3.job, h.runDeps);

      const f3 = h.sbx.startFrames[2];
      expect(f3?.task.persistentKey).toBeUndefined();
      expect(f3?.env.ANTHROPIC_AUTH_TOKEN).toBe(`tok-${r3.runId}`);
    } finally {
      bindSpy.mockRestore();
      unbindSpy.mockRestore();
    }
  });
});
