import { afterAll, beforeEach, describe, expect, it } from 'bun:test';
import { lstat, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { newId, repo, schema } from '@agentport/db';
import {
  type AgentRunJob,
  type ChatEvent,
  DEFAULT_MEMORY_POLICY,
  INPUTS_CONTAINER_DIR,
  MEMORY_CONTAINER_DIR,
  OUTPUTS_CONTAINER_DIR,
  RUNS_QUEUE,
  redactChatEvent,
  redactSecrets,
  runCancelKey,
  runStreamKey,
  SCHEDULE_TRIGGERS_QUEUE,
  type ScheduleTriggerJob,
  SUBAGENT_MEMORY_CONTAINER_DIR,
  scheduleTriggerArgs,
  USER_CONTAINER_DIR,
} from '@agentport/shared';
import { Queue } from 'bullmq';
import { RedisClient } from 'bun';
import { and, eq, ne } from 'drizzle-orm';
import { createSandboxEnvFactory } from '../src/handlers.js';
import { runIngest } from '../src/knowledge/ingestion.js';
import { persistRunMessages } from '../src/messages.js';
import { startModelProxy } from '../src/model-proxy.js';
import { finalizeRun } from '../src/run-finish.js';
import { runAgentJob } from '../src/runs/execute.js';
import type { SandboxCreateOptions } from '../src/sandbox/provider.js';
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
import { bunRedisConnection, createReadyLifecycleHarness } from './fixtures/lifecycle-harness.js';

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
    await h.db
      .update(schema.authUsers)
      .set({ disabled: true })
      .where(eq(schema.authUsers.id, user.userId));
    const denied = await h.seedRun({ businessId: user.businessId });
    await runAgentJob(denied.job, h.runDeps);

    expect(await h.runRow(denied.runId)).toMatchObject({ status: 'failed', errorKind: 'agent' });
    expect(h.sbx.started).toHaveLength(0);
    expect(
      await h.db
        .select()
        .from(schema.auditLog)
        .where(
          and(
            eq(schema.auditLog.target, denied.runId),
            eq(schema.auditLog.action, 'agent.run.denied'),
          ),
        ),
    ).toHaveLength(1);

    await h.db
      .update(schema.authUsers)
      .set({ disabled: false })
      .where(eq(schema.authUsers.id, user.userId));
    const claimed = await h.seedRun({
      businessId: user.businessId,
      agentId: denied.agentId,
      conversationId: denied.conversationId,
    });
    let markStarted!: () => void;
    const started = new Promise<void>((r) => {
      markStarted = r;
    });
    h.sbx.behavior = { holdUntilRelease: true, onStarted: () => markStarted() };
    const firstExec = runAgentJob(claimed.job, h.runDeps);
    await started;

    expect(await h.runRow(claimed.runId)).toMatchObject({
      status: 'running',
      startedAt: expect.any(Date),
    });
    // 模拟 BullMQ 重复投递 running job：幂等拦截，不得重跑
    await runAgentJob(claimed.job, h.runDeps);
    expect(h.sbx.started).toEqual([claimed.runId]);

    // CAS 终态只允许首个胜者写入，重复调用与生产者落空均不覆写
    expect(
      await finalizeRun({
        db: h.db,
        logger: h.logger,
        runId: claimed.runId,
        event: { type: 'run_finished', status: 'failed', error: 'external winner' },
        values: { error: 'external winner', errorKind: 'infra', turns: 4 },
        audit: { action: 'agent.run.finished', status: 'error' },
      }),
    ).toBe(true);
    expect(
      await finalizeRun({
        db: h.db,
        logger: h.logger,
        runId: claimed.runId,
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
    const oldSkillId = newId('skill');
    const newSkillId = newId('skill');
    const oldSlug = `old-${oldSkillId.slice(4, 10)}`;
    const newSlug = `new-${newSkillId.slice(4, 10)}`;
    await h.db.insert(schema.skills).values([
      { id: oldSkillId, slug: oldSlug, name: 'Old', description: 'old', body: 'old body' },
      { id: newSkillId, slug: newSlug, name: 'New', description: 'new', body: 'new body' },
    ]);

    const parent = await h.seedRun({
      businessId: user.businessId,
      memoryPolicy: { ...DEFAULT_MEMORY_POLICY, enabled: true, writeMode: 'native_auto' },
    });
    const childId = newId('agent');
    const childSlug = `child-${childId.slice(4, 12)}`;
    await h.db.insert(schema.agents).values({
      id: childId,
      slug: childSlug,
      name: childSlug,
      model: 'claude-test',
      parentId: parent.agentId,
      createdBy: user.businessId,
      ownerBusinessId: user.businessId,
    });
    await h.db.insert(schema.agentSkills).values({ agentId: parent.agentId, skillId: oldSkillId });

    await runAgentJob(parent.job, h.runDeps);
    const opt1 = h.sbx.created.at(-1);
    const m1 = opt1?.extraMounts ?? [];
    expect(mountOf(m1, MEMORY_CONTAINER_DIR)?.readonly).toBe(false);
    expect(mountOf(m1, `${SUBAGENT_MEMORY_CONTAINER_DIR}/${childSlug}`)?.readonly).toBe(false);
    expect(mountOf(m1, INPUTS_CONTAINER_DIR)?.readonly).toBe(true);
    expect(mountOf(m1, USER_CONTAINER_DIR)?.readonly).toBe(true);
    expect(mountOf(m1, OUTPUTS_CONTAINER_DIR)?.readonly).not.toBe(true);

    const ws = opt1?.workspaceDir ?? '';
    expect(await readFile(join(ws, '.claude', 'skills', oldSlug, 'SKILL.md'), 'utf8')).toContain(
      'old body',
    );
    await expect(lstat(join(ws, '.mcp.json'))).rejects.toThrow(/ENOENT/);

    await h.db
      .delete(schema.agentSkills)
      .where(
        and(
          eq(schema.agentSkills.agentId, parent.agentId),
          eq(schema.agentSkills.skillId, oldSkillId),
        ),
      );
    await h.db.insert(schema.agentSkills).values({ agentId: parent.agentId, skillId: newSkillId });
    await h.db
      .update(schema.agents)
      .set({
        memoryPolicy: { ...DEFAULT_MEMORY_POLICY, enabled: true, writeMode: 'proposal_only' },
      })
      .where(eq(schema.agents.id, parent.agentId));
    const turn2 = await h.seedRun({
      businessId: user.businessId,
      agentId: parent.agentId,
      conversationId: parent.conversationId,
    });
    await runAgentJob(turn2.job, h.runDeps);
    const m2 = h.sbx.created.at(-1)?.extraMounts ?? [];
    expect(mountOf(m2, MEMORY_CONTAINER_DIR)?.readonly).toBe(true);
    expect(mountOf(m2, `${SUBAGENT_MEMORY_CONTAINER_DIR}/${childSlug}`)?.readonly).toBe(true);
    await expect(lstat(join(ws, '.claude', 'skills', oldSlug))).rejects.toThrow(/ENOENT/);
    expect(await readFile(join(ws, '.claude', 'skills', newSlug, 'SKILL.md'), 'utf8')).toContain(
      'new body',
    );

    // 频道 run 即使专家策略为 native_auto，也强制只读且不挂载个人记忆
    await h.db
      .update(schema.agents)
      .set({ memoryPolicy: { ...DEFAULT_MEMORY_POLICY, enabled: true, writeMode: 'native_auto' } })
      .where(eq(schema.agents.id, parent.agentId));
    const channelId = newId('channel');
    const laneConvId = newId('conversation');
    await h.db
      .insert(schema.channels)
      .values({ id: channelId, name: `ch-${channelId.slice(4, 10)}`, createdBy: user.businessId });
    await h.db
      .insert(schema.channelMembers)
      .values({ channelId, businessId: user.businessId, role: 'member' });
    await h.db.insert(schema.conversations).values({
      id: laneConvId,
      agentId: parent.agentId,
      channelId,
      title: 'lane',
      createdBy: user.businessId,
    });
    await h.db.insert(schema.channelAgentBindings).values({
      channelId,
      agentId: parent.agentId,
      conversationId: laneConvId,
      status: 'active',
      addedBy: user.businessId,
    });
    const chanTurn = await h.seedRun({
      businessId: user.businessId,
      agentId: parent.agentId,
      conversationId: laneConvId,
      channelId,
      trigger: 'channel',
    });
    await runAgentJob(chanTurn.job, h.runDeps);
    const m3 = h.sbx.created.at(-1)?.extraMounts ?? [];
    expect(mountOf(m3, MEMORY_CONTAINER_DIR)?.readonly).toBe(true);
    expect(mountOf(m3, `${SUBAGENT_MEMORY_CONTAINER_DIR}/${childSlug}`)?.readonly).toBe(true);
    expect(mountOf(m3, USER_CONTAINER_DIR)).toBeUndefined();
    expect(
      memoryMountFor({ ...DEFAULT_MEMORY_POLICY, enabled: false, writeMode: 'native_auto' }, '/m'),
    ).toEqual({});
  });

  it('3. 持久化助手消息与工具调用（含脱敏与终态围栏）、发布交付物快照并写入带 TTL 的 Redis 流', async () => {
    const user = await h.seedUser();
    const fx = await h.seedRun({ businessId: user.businessId });
    const evs: ChatEvent[] = [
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
      .from(schema.messages)
      .where(and(eq(schema.messages.runId, fx.runId), ne(schema.messages.role, 'user')));
    expect(saved).toHaveLength(3);
    expect(saved[0]?.content).toMatchObject({ type: 'text', text: '结果含密钥 sk-a***' });
    expect(saved[1]?.content).toMatchObject({ type: 'tool_use', id: 'toolu_1', name: 'Write' });
    expect(saved[2]?.content).toMatchObject({
      type: 'tool_result',
      toolUseId: 'toolu_1',
      todos: [{ content: '交付报告', status: 'completed' }],
    });
    expect((await repo.chat.getConversationSdkState(h.db, fx.conversationId))?.sdkSessionId).toBe(
      'sdk-stream-session',
    );
    expect(
      (
        await persistRunMessages(h.db, {
          agentId: fx.agentId,
          conversationId: fx.conversationId,
          runId: fx.runId,
          events: evs,
        })
      ).written,
    ).toBe(false);

    const outBase = join(h.workdir, fx.slug, 'conversation-outputs', fx.conversationId);
    const manifest = JSON.parse(
      await readFile(join(outBase, 'runs', fx.runId, 'manifest.json'), 'utf8'),
    ) as { status: string; files: Array<{ path: string }> };
    expect(manifest.status).toBe('succeeded');
    expect(manifest.files.map((f) => f.path)).toEqual(['report/summary.md']);
    expect(
      await readFile(join(outBase, 'runs', fx.runId, 'files', 'report', 'summary.md'), 'utf8'),
    ).toBe('# 最终报告\n');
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
    const r = new RedisClient(redisUrl);
    try {
      const ttl = await r.ttl(runStreamKey(fx.runId));
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(3600);
    } finally {
      r.close();
    }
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
      resolveRun: async (token) => (token.startsWith('run_') ? { runId: token } : null),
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
    expect(redactSecrets('Authorization: Bearer abcdefghijklmnop1234')).toBe(
      'Authorization: Bearer abcd***',
    );
    expect(redactSecrets('DATABASE_PASSWORD=hunter2 key=sk-projAbCdEf0123456789xyz')).toBe(
      'DATABASE_PASSWORD=hunt*** key=sk-p***',
    );
    expect(
      redactChatEvent({ type: 'run_finished', status: 'failed', error: `leaked ${realKey}` }),
    ).toMatchObject({ error: 'leaked sk-r***' });
  });

  it('5. 异常恢复与对账：收敛卡死 run、pendingFinish 停稳交接与评估孤儿对账', async () => {
    const user = await h.seedUser();
    const runsR = bunRedisConnection(redisUrl);
    const evalR = bunRedisConnection(redisUrl);
    const runsQueue = new Queue<AgentRunJob>(`rec-runs-${crypto.randomUUID()}`, {
      connection: runsR.connection,
    });
    const evalQueue = new Queue(`rec-evals-${crypto.randomUUID()}`, {
      connection: evalR.connection,
    });
    try {
      const stale = new Date(Date.now() - 20 * 60_000);
      const lost = await h.seedRun({ businessId: user.businessId });
      const kept = await h.seedRun({
        businessId: user.businessId,
        agentId: lost.agentId,
        conversationId: lost.conversationId,
      });
      for (const id of [lost.runId, kept.runId]) {
        await h.db
          .update(schema.agentRuns)
          .set({ createdAt: stale })
          .where(eq(schema.agentRuns.id, id));
      }
      await runsQueue.add(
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
      expect(await reconcileOrphanedRuns(h.db, h.logger, 10_000, runsQueue, cleanupRun)).toBe(1);
      expect(await h.runRow(lost.runId)).toMatchObject({ status: 'failed', error: LOST_RUN_ERROR });
      expect((await h.runRow(kept.runId))?.status).toBe('queued');
      expect(await h.readStream(lost.runId)).toContainEqual({
        type: 'run_finished',
        status: 'failed',
        error: LOST_RUN_ERROR,
      });

      h.sbx.destroyFails = 2;
      const pending = await h.seedRun({ businessId: user.businessId });
      let markStarted!: () => void;
      const started = new Promise<void>((r) => {
        markStarted = r;
      });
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
        onStarted: () => markStarted(),
      };
      const running = runAgentJob(pending.job, h.runDeps);
      await started;
      const c = new RedisClient(redisUrl);
      try {
        await c.set(runCancelKey(pending.runId), '1', 'EX', 60);
        await c.publish(runCancelKey(pending.runId), '1');
      } finally {
        c.close();
      }
      await running;

      expect(await h.runRow(pending.runId)).toMatchObject({
        status: 'running',
        endedAt: null,
        pendingFinish: { status: 'cancelled', costUsd: 0.25 },
      });
      expect(
        (await h.readStream(pending.runId)).filter((e) => e.type === 'run_finished'),
      ).toHaveLength(0);
      expect(await reconcileOrphanedRuns(h.db, h.logger, 10_000, runsQueue, cleanupRun)).toBe(0);
      expect(await reconcileOrphanedRuns(h.db, h.logger, 10_000, runsQueue, cleanupRun)).toBe(1);
      expect(await h.runRow(pending.runId)).toMatchObject({
        status: 'cancelled',
        pendingFinish: null,
      });
      expect(
        (await h.readStream(pending.runId)).filter((e) => e.type === 'run_finished'),
      ).toHaveLength(1);

      const evalStale = new Date(Date.now() - 2 * 60 * 60_000);
      const lostEvalId = newId('evalRun');
      const keptEvalId = newId('evalRun');
      await h.db.insert(schema.evalRuns).values([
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
      await evalQueue.add('eval', { evalRunId: keptEvalId }, { jobId: keptEvalId });
      expect(await reconcileOrphanedEvalRuns(h.db, h.logger, evalQueue)).toBe(1);
      expect(await h.evalRow(lostEvalId)).toMatchObject({
        status: 'failed',
        error: EVAL_LOST_ERROR,
      });
      expect((await h.evalRow(keptEvalId))?.status).toBe('running');
    } finally {
      await runsQueue.obliterate({ force: true }).catch(() => undefined);
      await evalQueue.obliterate({ force: true }).catch(() => undefined);
      await runsQueue.close();
      await evalQueue.close();
      await runsR.close();
      await evalR.close();
    }
  });

  it('6. 定时任务调度同步与幂等触发 + 知识库文档摄取向量化与失败回落', async () => {
    const user = await h.seedUser([
      { id: 'agents.use', scope: 'authorized_agents' },
      { id: 'schedules.manage', scope: 'maintained_agents' },
    ]);
    const agentId = newId('agent');
    await h.db.insert(schema.agents).values({
      id: agentId,
      slug: `sched-${agentId.slice(4, 12)}`,
      name: 'sched',
      model: 'claude-test',
      createdBy: user.businessId,
      ownerBusinessId: user.businessId,
    });
    await h.db
      .insert(schema.agentMembers)
      .values({ agentId, businessId: user.businessId, canUse: true, canMaintain: true });

    const enabledId = newId('schedule');
    const disabledId = newId('schedule');
    await h.db.insert(schema.agentSchedules).values([
      {
        id: enabledId,
        agentId,
        name: 'daily',
        createdBy: user.businessId,
        executeAsBusinessId: user.businessId,
        cron: '*/5 * * * *',
        prompt: '简报',
        enabled: true,
      },
      {
        id: disabledId,
        agentId,
        name: 'paused',
        createdBy: user.businessId,
        executeAsBusinessId: user.businessId,
        cron: '0 9 * * *',
        prompt: '跳过',
        enabled: false,
      },
    ]);

    const prefix = `sched-lc-${crypto.randomUUID().slice(0, 8)}`;
    const schedR = bunRedisConnection(redisUrl);
    const runsR = bunRedisConnection(redisUrl);
    const schedQueue = new Queue<ScheduleTriggerJob>(SCHEDULE_TRIGGERS_QUEUE, {
      connection: schedR.connection,
      prefix,
    });
    const runsQueue = new Queue<AgentRunJob>(`${RUNS_QUEUE}-lc-${crypto.randomUUID()}`, {
      connection: runsR.connection,
    });
    await schedQueue.upsertJobScheduler(
      ...scheduleTriggerArgs('ghost-schedule', '* * * * *', 'Asia/Shanghai'),
    );
    const scheduler = startScheduleScheduler({
      db: h.db,
      logger: h.logger,
      redisUrl,
      reconcileMs: 300_000,
      prefix,
    });
    try {
      await scheduler.sync();
      expect((await schedQueue.getJobScheduler(enabledId))?.pattern).toBe('*/5 * * * *');
      expect(await schedQueue.getJobScheduler(disabledId)).toBeUndefined();
      expect(await schedQueue.getJobScheduler('ghost-schedule')).toBeUndefined();

      const plannedAt = Date.now();
      const job: ScheduleTriggerJobLike = {
        data: { scheduleId: enabledId },
        opts: { prevMillis: plannedAt },
        updateData: async (next) => {
          job.data = next;
        },
      };
      expect(await processScheduleTrigger({ db: h.db, logger: h.logger, runsQueue }, job)).toBe(
        'fired',
      );
      expect(await processScheduleTrigger({ db: h.db, logger: h.logger, runsQueue }, job)).toBe(
        'fired',
      );
      const runs = await h.db
        .select()
        .from(schema.agentRuns)
        .where(eq(schema.agentRuns.agentId, agentId));
      expect(runs).toHaveLength(1);
      expect(runs[0]?.trigger).toBe('schedule');
      expect(await runsQueue.getJob(runs[0]?.id ?? '')).toBeDefined();

      const trigger = (prevMillis: number): ScheduleTriggerJobLike => ({
        data: { scheduleId: enabledId },
        opts: { prevMillis },
        updateData: async () => undefined,
      });
      expect(
        await processScheduleTrigger(
          { db: h.db, logger: h.logger, runsQueue },
          trigger(plannedAt - 60_000),
        ),
      ).toBe('duplicate');
      await h.db
        .delete(schema.rolePermissions)
        .where(
          and(
            eq(schema.rolePermissions.roleId, user.roleId),
            eq(schema.rolePermissions.permissionId, 'schedules.manage'),
          ),
        );
      expect(
        await processScheduleTrigger(
          { db: h.db, logger: h.logger, runsQueue },
          trigger(plannedAt + 300_000),
        ),
      ).toBe('skipped');
    } finally {
      await scheduler.close();
      await runsQueue.obliterate({ force: true }).catch(() => undefined);
      await schedQueue.obliterate({ force: true }).catch(() => undefined);
      await runsQueue.close();
      await schedQueue.close();
      await runsR.close();
      await schedR.close();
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
    const mdPath = join(
      kb.kbDir,
      'docs',
      okDoc.documentId,
      stored?.currentVersionId ?? '',
      'markdown.md',
    );
    expect((await stat(mdPath)).size).toBeGreaterThan(0);

    const badDoc = await kb.upload('corrupt', 'bad.md');
    await expect(
      runIngest(
        {
          ...kb.deps,
          parse: async () => {
            throw new Error('parser crashed');
          },
        },
        badDoc.job,
        new AbortController().signal,
      ),
    ).rejects.toThrow('parser crashed');
    expect(await repo.knowledge.getDocument(h.db, badDoc.documentId)).toMatchObject({
      status: 'failed',
      currentVersionId: null,
    });
  });
});
