import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { encryptSecrets, isAppError } from '@agentport/core';
import { newId, repo, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import { createBunRedisClient, Worker } from 'bullmq';
import { RedisClient } from 'bun';
import { eq } from 'drizzle-orm';

import { enqueueRunJob, enqueueRunOrRollback } from '../../api/src/modules/runs/enqueue.js';
import { closeProducer, configureQueueProducer, getQueue } from '../../api/src/queue/producer.js';
import { startWebhookDeliveryReconciler } from '../src/integrations/deliver.js';
import { runShutdown, WORKER_RUNS_CLOSE_TIMEOUT_MS } from '../src/queue-worker.js';
import { runAgentJob } from '../src/runs/execute.js';
import { LOST_RUN_ERROR, reconcileOrphanedRuns } from '../src/scheduling/reconcile.js';
import { processScheduleTrigger, type ScheduleTriggerJobLike } from '../src/scheduling/scheduler.js';
import { createReadyLifecycleHarness } from './fixtures/lifecycle-harness.js';

const T = schema;
const redisUrl = process.env.REDIS_URL ?? '';
const harness = await createReadyLifecycleHarness(redisUrl);

async function makeTerminalBullJob(
  queue: Awaited<ReturnType<NonNullable<typeof harness>['openTestQueue']>>['queue'],
  queueName: string,
  runId: string,
  agentId: string,
  conversationId: string,
  mode: 'completed' | 'failed',
) {
  const conn = createBunRedisClient(new RedisClient(redisUrl));
  const settled = Promise.withResolvers<void>();
  const worker = new Worker(
    queueName,
    async (job) => {
      if (job.id === runId && mode === 'failed') throw new Error('simulated prior job failure');
      return 'ok';
    },
    { connection: conn, autorun: false },
  );
  if (mode === 'completed') {
    worker.on('completed', (job) => {
      if (job.id === runId) settled.resolve();
    });
  } else {
    worker.on('failed', (job) => {
      if (job?.id === runId) settled.resolve();
    });
  }
  try {
    await worker.waitUntilReady();
    await queue.add(
      'run',
      { runId, agentId, conversationId, prompt: 'seed-terminal' },
      { ...S.runEnqueueOptions(runId), attempts: 1 },
    );
    void worker.run();
    await Promise.race([
      settled.promise,
      Bun.sleep(5_000).then(() => {
        throw new Error(`timed out waiting for BullMQ job ${runId} to become ${mode}`);
      }),
    ]);
  } finally {
    await worker.close().catch(() => undefined);
    await conn.quit().catch(() => undefined);
  }
}

describe.skipIf(harness === null)(
  'enqueue resilience, cleanup, reconciler precision, shutdown & delivery fencing',
  () => {
    if (harness === null) return;
    const h = harness;

    beforeAll(() => {
      configureQueueProducer(redisUrl, h.logger);
    });

    afterAll(async () => {
      await closeProducer();
      await h.close();
    });

    it('1. scheduler retry removes stale failed BullMQ job and retries once if post-add race leaves job terminal', async () => {
      const user = await h.seedUser([
        { id: 'agents.use', scope: 'authorized_agents' },
        { id: 'schedules.manage', scope: 'maintained_agents' },
      ]);
      const { agentId } = await h.seedAgent(user.businessId);
      const scheduleId = newId('schedule');
      await h.db.insert(T.agentSchedules).values({
        id: scheduleId,
        agentId,
        name: 'sched-retry-resil',
        cron: '*/5 * * * *',
        prompt: 'daily check',
        enabled: true,
        createdBy: user.businessId,
        executeAsBusinessId: user.businessId,
      });

      const queueName = `sched-resil-${crypto.randomUUID()}`;
      const runsQ = await h.openTestQueue<S.AgentRunJob>(queueName);
      try {
        // 1a. neverStartedFailure run with stale failed BullMQ job in Redis.
        const fx1 = await h.seedRun({ businessId: user.businessId, agentId });
        await h.db
          .update(T.agentRuns)
          .set({ status: 'failed', errorKind: 'infra', error: 'prior enqueue err', startedAt: null })
          .where(eq(T.agentRuns.id, fx1.runId));
        await makeTerminalBullJob(runsQ.queue, queueName, fx1.runId, agentId, fx1.conversationId, 'failed');
        expect(await (await runsQ.queue.getJob(fx1.runId))?.getState()).toBe('failed');

        const trig1: ScheduleTriggerJobLike = {
          data: {
            scheduleId,
            runId: fx1.runId,
            conversationId: fx1.conversationId,
            messageId: newId('message'),
            triggerAt: Date.now(),
          },
          opts: {},
          updateData: async () => undefined,
        };
        expect(await processScheduleTrigger({ db: h.db, logger: h.logger, runsQueue: runsQ.queue }, trig1)).toBe(
          'fired',
        );
        expect(await (await runsQ.queue.getJob(fx1.runId))?.getState()).toBe('waiting');
        expect(await h.runRow(fx1.runId)).toMatchObject({ status: 'queued', errorKind: null, error: null });

        // 1b. Post-add race leaves a completed BullMQ job on 1st add; scheduler removes it, retries once, and verifies active.
        const fx2 = await h.seedRun({ businessId: user.businessId, agentId });
        await h.db
          .update(T.agentRuns)
          .set({ status: 'failed', errorKind: 'infra', error: 'prior enqueue err', startedAt: null })
          .where(eq(T.agentRuns.id, fx2.runId));

        const origAdd = runsQ.queue.add.bind(runsQ.queue);
        let addCount = 0;
        const raceQueue = {
          getWaitingCount: runsQ.queue.getWaitingCount.bind(runsQ.queue),
          getJob: runsQ.queue.getJob.bind(runsQ.queue),
          add: async (name: 'run', data: S.AgentRunJob, opts: { jobId: string }) => {
            addCount += 1;
            if (addCount === 1) {
              await makeTerminalBullJob(runsQ.queue, queueName, fx2.runId, agentId, fx2.conversationId, 'completed');
              return runsQ.queue.getJob(fx2.runId);
            }
            return origAdd(name, data, opts);
          },
        };
        const trig2: ScheduleTriggerJobLike = {
          data: {
            scheduleId,
            runId: fx2.runId,
            conversationId: fx2.conversationId,
            messageId: newId('message'),
            triggerAt: Date.now(),
          },
          opts: {},
          updateData: async () => undefined,
        };
        expect(await processScheduleTrigger({ db: h.db, logger: h.logger, runsQueue: raceQueue }, trig2)).toBe('fired');
        expect(addCount).toBe(2);
        expect(await (await runsQ.queue.getJob(fx2.runId))?.getState()).toBe('waiting');
        expect(await h.runRow(fx2.runId)).toMatchObject({ status: 'queued', errorKind: null });
      } finally {
        await runsQ.close();
      }
    });

    it('2. enqueueRunJob closes D-94 (post-add verification) and D-93 (rollback never clobbers completed/unknown queue)', async () => {
      const user = await h.seedUser();
      const queueName = `enq-resil-${crypto.randomUUID()}`;
      const isoQ = await h.openTestQueue<S.AgentRunJob>(queueName);
      const sharedQ = getQueue();
      const origGetJob = sharedQ.getJob.bind(sharedQ);
      const origAdd = sharedQ.add.bind(sharedQ);
      const isoAdd = isoQ.queue.add.bind(isoQ.queue);

      try {
        sharedQ.getJob = isoQ.queue.getJob.bind(isoQ.queue);
        sharedQ.add = isoAdd;

        // 2a. Pre-existing terminal failed job + neverStartedFailure -> removed, re-added, verified waiting, DB queued.
        const r1 = await h.seedRun({ businessId: user.businessId });
        await h.db
          .update(T.agentRuns)
          .set({ status: 'failed', errorKind: 'infra', error: 'down', startedAt: null })
          .where(eq(T.agentRuns.id, r1.runId));
        await makeTerminalBullJob(isoQ.queue, queueName, r1.runId, r1.agentId, r1.conversationId, 'failed');

        await enqueueRunJob(
          { db: h.db, log: h.logger, requestId: 'req-1' },
          { runId: r1.runId, agentId: r1.agentId, conversationId: r1.conversationId, prompt: 'retry' },
        );
        expect(await (await isoQ.queue.getJob(r1.runId))?.getState()).toBe('waiting');
        expect(await h.runRow(r1.runId)).toMatchObject({ status: 'queued', errorKind: null });

        // 2b. D-94 race during q.add leaves a completed job while DB is still queued -> post-add check removes & retries once.
        const r2 = await h.seedRun({
          businessId: user.businessId,
          agentId: r1.agentId,
          conversationId: r1.conversationId,
        });
        let r2AddCalls = 0;
        sharedQ.add = (async (name: string, data: S.AgentRunJob, opts?: Record<string, unknown>) => {
          r2AddCalls += 1;
          if (r2AddCalls === 1) {
            await makeTerminalBullJob(isoQ.queue, queueName, r2.runId, r2.agentId, r2.conversationId, 'completed');
            return (await isoQ.queue.getJob(r2.runId))!;
          }
          return isoAdd(name as 'run', data, opts);
        }) as typeof sharedQ.add;

        await enqueueRunJob(
          { db: h.db, log: h.logger, requestId: 'req-2' },
          { runId: r2.runId, agentId: r2.agentId, conversationId: r2.conversationId, prompt: 'race' },
        );
        expect(r2AddCalls).toBe(2);
        expect(await (await isoQ.queue.getJob(r2.runId))?.getState()).toBe('waiting');
        expect(await h.runRow(r2.runId)).toMatchObject({ status: 'queued' });

        // 2c. D-93: if q.add errors while a completed job exists and DB is queued, do NOT mark DB failed/infra.
        const r3 = await h.seedRun({
          businessId: user.businessId,
          agentId: r1.agentId,
          conversationId: r1.conversationId,
        });
        await makeTerminalBullJob(isoQ.queue, queueName, r3.runId, r3.agentId, r3.conversationId, 'completed');
        sharedQ.add = (async () => {
          throw new Error('simulated add error');
        }) as typeof sharedQ.add;
        let err3: unknown;
        try {
          await enqueueRunJob(
            { db: h.db, log: h.logger, requestId: 'req-3' },
            { runId: r3.runId, agentId: r3.agentId, conversationId: r3.conversationId, prompt: 'fresh' },
            { fresh: true },
          );
        } catch (e) {
          err3 = e;
        }
        expect(isAppError(err3)).toBe(true);
        if (isAppError(err3)) expect(err3.code).toBe('SERVICE_UNAVAILABLE');
        expect(await h.runRow(r3.runId)).toMatchObject({ status: 'queued', errorKind: null });

        // 2d. D-93: if getJob fails (unknown queue state), rollback MUST NOT mark DB failed/infra.
        const r4 = await h.seedRun({
          businessId: user.businessId,
          agentId: r1.agentId,
          conversationId: r1.conversationId,
        });
        sharedQ.getJob = (async () => {
          throw new Error('redis unreachable');
        }) as typeof sharedQ.getJob;
        await expect(
          enqueueRunJob(
            { db: h.db, log: h.logger, requestId: 'req-4' },
            { runId: r4.runId, agentId: r4.agentId, conversationId: r4.conversationId, prompt: 'unknown' },
            { fresh: true },
          ),
        ).rejects.toThrow();
        expect(await h.runRow(r4.runId)).toMatchObject({ status: 'queued', errorKind: null });

        // 2e. D-93: if run is already completed/succeeded in DB while completed job exists, rollback does not clobber it.
        const r5 = await h.seedRun({
          businessId: user.businessId,
          agentId: r1.agentId,
          conversationId: r1.conversationId,
        });
        await h.db
          .update(T.agentRuns)
          .set({ status: 'succeeded', startedAt: new Date(), endedAt: new Date() })
          .where(eq(T.agentRuns.id, r5.runId));
        sharedQ.getJob = isoQ.queue.getJob.bind(isoQ.queue);
        await makeTerminalBullJob(isoQ.queue, queueName, r5.runId, r5.agentId, r5.conversationId, 'completed');
        await expect(
          enqueueRunOrRollback(
            { db: h.db, log: h.logger },
            { runId: r5.runId, agentId: r5.agentId, conversationId: r5.conversationId, prompt: 'done' },
          ),
        ).resolves.toBeUndefined();
        expect(await h.runRow(r5.runId)).toMatchObject({ status: 'succeeded' });

        // 2f. D-93: when no active/completed job exists in BullMQ and q.add fails, DB CAS marks failed/infra.
        const r6 = await h.seedRun({
          businessId: user.businessId,
          agentId: r1.agentId,
          conversationId: r1.conversationId,
        });
        await expect(
          enqueueRunJob(
            { db: h.db, log: h.logger, requestId: 'req-6' },
            { runId: r6.runId, agentId: r6.agentId, conversationId: r6.conversationId, prompt: 'clean-fail' },
            { fresh: true },
          ),
        ).rejects.toThrow();
        expect(await h.runRow(r6.runId)).toMatchObject({ status: 'failed', errorKind: 'infra', startedAt: null });

        // 2g. D-93 recheck_active_2 race: pre-check sees null, DB CAS marks failed/infra, then afterMark sees active/completed -> reverts DB to queued!
        const r7 = await h.seedRun({
          businessId: user.businessId,
          agentId: r1.agentId,
          conversationId: r1.conversationId,
        });
        let r7GetCalls = 0;
        sharedQ.getJob = (async (id: string) => {
          r7GetCalls += 1;
          if (id === r7.runId && r7GetCalls === 1) return undefined;
          if (id === r7.runId && r7GetCalls === 2) {
            await isoAdd(
              'run',
              {
                runId: r7.runId,
                agentId: r1.agentId,
                conversationId: r7.conversationId,
                prompt: 'raced-active',
              },
              S.runEnqueueOptions(r7.runId),
            );
          }
          return isoQ.queue.getJob(id);
        }) as typeof sharedQ.getJob;
        await enqueueRunJob(
          { db: h.db, log: h.logger, requestId: 'req-7' },
          { runId: r7.runId, agentId: r1.agentId, conversationId: r7.conversationId, prompt: 'recheck-active' },
          { fresh: true },
        );
        expect(await h.runRow(r7.runId)).toMatchObject({ status: 'queued', errorKind: null });

        const r8 = await h.seedRun({
          businessId: user.businessId,
          agentId: r1.agentId,
          conversationId: r1.conversationId,
        });
        let r8GetCalls = 0;
        sharedQ.getJob = (async (id: string) => {
          r8GetCalls += 1;
          if (id === r8.runId && r8GetCalls === 1) return undefined;
          if (id === r8.runId && r8GetCalls === 2) {
            await makeTerminalBullJob(isoQ.queue, queueName, r8.runId, r1.agentId, r8.conversationId, 'completed');
          }
          return isoQ.queue.getJob(id);
        }) as typeof sharedQ.getJob;
        await expect(
          enqueueRunJob(
            { db: h.db, log: h.logger, requestId: 'req-8' },
            { runId: r8.runId, agentId: r1.agentId, conversationId: r8.conversationId, prompt: 'recheck-completed' },
            { fresh: true },
          ),
        ).rejects.toThrow();
        expect(await h.runRow(r8.runId)).toMatchObject({ status: 'queued', errorKind: null });
      } finally {
        sharedQ.getJob = origGetJob;
        sharedQ.add = origAdd;
        await isoQ.close();
      }
    });

    it('3. removes .mcp.json unconditionally even when sandbox settlement is unconfirmed', async () => {
      h.sbx.reset();
      const user = await h.seedUser();
      const fx = await h.seedRun({ businessId: user.businessId });
      const srvId = newId('server');
      await h.db.insert(T.servers).values({
        id: srvId,
        name: `mcp-unconf-${srvId.slice(4, 10)}`,
        kind: 'http',
        config: { url: 'https://mcp.example.com/mcp', headers: {} },
      });
      await h.db.insert(T.agentServers).values({ agentId: fx.agentId, serverId: srvId });

      h.sbx.destroyFails = 2;
      const started = Promise.withResolvers<void>();
      h.sbx.behavior = {
        unconfirmedCancel: true,
        events: [{ type: 'assistant_text', text: 'partial', blockIndex: 0 }],
        onStarted: async () => {
          const ws = h.sbx.created.at(-1)?.workspaceDir ?? '';
          const mcpRaw = await readFile(join(ws, '.mcp.json'), 'utf8');
          expect(mcpRaw).toContain(`mcp-unconf-${srvId.slice(4, 10)}`);
          started.resolve();
        },
      };

      const execPromise = runAgentJob(fx.job, h.runDeps);
      await started.promise;
      await h.cancelRun(fx.runId);
      await execPromise;

      const ws = h.sbx.created.at(-1)?.workspaceDir ?? '';
      await expect(lstat(join(ws, '.mcp.json'))).rejects.toThrow(/ENOENT/);
      expect(await h.runRow(fx.runId)).toMatchObject({ status: 'running', pendingFinish: { status: 'cancelled' } });
      await h.db
        .update(T.agentRuns)
        .set({ status: 'cancelled', pendingFinish: null })
        .where(eq(T.agentRuns.id, fx.runId));
      h.sbx.reset();
    });

    it('4. reconciler uses per-agent timeoutMs for queued runs and records errorKind=infra for orphaned running runs', async () => {
      const user = await h.seedUser();
      const shortAgent = await h.seedAgent(user.businessId, { timeoutMs: 1_000 });
      const longAgent = await h.seedAgent(user.businessId, { timeoutMs: 30 * 60_000 });
      const runsQ = await h.openTestQueue<S.AgentRunJob>(`rec-prec-${crypto.randomUUID()}`);

      try {
        const sixMinAgo = new Date(Date.now() - 6 * 60_000);
        const twentyMinAgo = new Date(Date.now() - 20 * 60_000);

        const qShort = await h.seedRun({ businessId: user.businessId, agentId: shortAgent.agentId });
        const qLong = await h.seedRun({ businessId: user.businessId, agentId: longAgent.agentId });
        const rLost = await h.seedRun({ businessId: user.businessId, agentId: shortAgent.agentId });

        await h.db.update(T.agentRuns).set({ createdAt: sixMinAgo }).where(eq(T.agentRuns.id, qShort.runId));
        await h.db.update(T.agentRuns).set({ createdAt: sixMinAgo }).where(eq(T.agentRuns.id, qLong.runId));
        await h.db
          .update(T.agentRuns)
          .set({ status: 'running', startedAt: twentyMinAgo, pendingFinish: null })
          .where(eq(T.agentRuns.id, rLost.runId));

        const cleanupRun = (i: { runId: string; conversationId: string; sandboxId: string }) =>
          h.sessionSandboxes.cleanup(i.conversationId, i.sandboxId, i.runId);

        // Global agentTimeoutMs=10_000 must NOT prematurely kill qLong (agent.timeoutMs=30m + 5m grace),
        // while qShort (agent.timeoutMs=1s + 5m grace < 6m) and rLost MUST be reconciled with errorKind='infra'.
        const count = await reconcileOrphanedRuns(h.db, h.logger, 10_000, runsQ.queue, cleanupRun);
        expect(count).toBe(2);

        expect(await h.runRow(qShort.runId)).toMatchObject({
          status: 'failed',
          error: LOST_RUN_ERROR,
          errorKind: 'infra',
        });
        expect(await h.runRow(qLong.runId)).toMatchObject({
          status: 'queued',
          errorKind: null,
        });
        expect(await h.runRow(rLost.runId)).toMatchObject({
          status: 'failed',
          error: LOST_RUN_ERROR,
          errorKind: 'infra',
        });
        await h.db.update(T.agentRuns).set({ status: 'cancelled' }).where(eq(T.agentRuns.id, qLong.runId));
      } finally {
        await runsQ.close();
      }
    });

    it('5. webhook delivery complete/fail reject stale attempts fencing tokens after lease re-claim', async () => {
      const user = await h.seedUser();
      const epId = newId('webhookEndpoint');
      const delId = newId('webhookDelivery');
      await h.db.insert(T.webhookEndpoints).values({
        id: epId,
        name: `wh-fence-${epId.slice(4, 10)}`,
        direction: 'outbound',
        url: 'https://93.184.216.34/hook',
        secretEncrypted: 'enc',
        events: ['run.completed'],
        enabled: true,
        ownerBusinessId: user.businessId,
      });
      await h.db.insert(T.webhookDeliveries).values({
        id: delId,
        endpointId: epId,
        eventType: 'run.completed',
        sourceId: `src-${delId}`,
        payload: '{}',
        status: 'pending',
        attempts: 0,
        nextAttemptAt: new Date(Date.now() - 1_000),
      });

      const claim1 = await repo.security.claimWebhookDeliveries(h.db, 10);
      const row1 = claim1.find((r) => r.id === delId);
      expect(row1?.attempts).toBe(1);

      // Expire lease (> 2 minutes) and let worker 2 re-claim (attempts becomes 2).
      await h.db
        .update(T.webhookDeliveries)
        .set({ updatedAt: new Date(Date.now() - 3 * 60_000) })
        .where(eq(T.webhookDeliveries.id, delId));

      const claim2 = await repo.security.claimWebhookDeliveries(h.db, 10);
      const row2 = claim2.find((r) => r.id === delId);
      expect(row2?.attempts).toBe(2);

      // Stale worker 1 (attempts=1) cannot fail or complete delivery owned by worker 2 (attempts=2).
      expect(await repo.security.failWebhookDelivery(h.db, delId, 1, 'HTTP 500', new Date())).toBe(false);
      expect(await repo.security.completeWebhookDelivery(h.db, delId, 1)).toBe(false);

      const [mid] = await h.db.select().from(T.webhookDeliveries).where(eq(T.webhookDeliveries.id, delId));
      expect(mid).toMatchObject({ status: 'delivering', attempts: 2, lastError: null, deliveredAt: null });

      // Current owner (attempts=2) can fail back to pending, be re-claimed (attempts=3), and complete.
      expect(await repo.security.failWebhookDelivery(h.db, delId, 2, 'HTTP 502', new Date(Date.now() - 1_000))).toBe(
        true,
      );
      const claim3 = await repo.security.claimWebhookDeliveries(h.db, 10);
      expect(claim3.find((r) => r.id === delId)?.attempts).toBe(3);
      expect(await repo.security.completeWebhookDelivery(h.db, delId, 3)).toBe(true);

      const [done] = await h.db.select().from(T.webhookDeliveries).where(eq(T.webhookDeliveries.id, delId));
      expect(done).toMatchObject({ status: 'succeeded', attempts: 3, lastError: null });
      expect(done?.deliveredAt).toBeInstanceOf(Date);

      // End-to-end deliver.ts tick: slow HTTP request gets fenced out when attempts advances concurrently.
      const slowHit = Promise.withResolvers<void>();
      const releaseSlow = Promise.withResolvers<void>();
      const slowUrl = h.startHttpStub(async () => {
        slowHit.resolve();
        await releaseSlow.promise;
        return new Response('ok', { status: 200 });
      });
      const ep2Id = newId('webhookEndpoint');
      const del2Id = newId('webhookDelivery');
      await h.db.insert(T.webhookEndpoints).values({
        id: ep2Id,
        name: `wh-deliver-e2e-${ep2Id.slice(4, 10)}`,
        direction: 'outbound',
        url: slowUrl,
        secretEncrypted: await encryptSecrets({ secret: 'whsec_test' }, h.config.APP_SECRET_KEY),
        events: ['run.completed'],
        enabled: true,
        ownerBusinessId: user.businessId,
      });
      await h.db.insert(T.webhookDeliveries).values({
        id: del2Id,
        endpointId: ep2Id,
        eventType: 'run.completed',
        sourceId: `src-${del2Id}`,
        payload: '{"hello":"world"}',
        status: 'pending',
        attempts: 0,
        nextAttemptAt: new Date(Date.now() - 1_000),
      });
      const stopReconciler = startWebhookDeliveryReconciler({
        db: h.db,
        logger: h.logger,
        secretKey: h.config.APP_SECRET_KEY,
        nodeEnv: 'development',
        allowlist: '127.0.0.1',
      });
      try {
        await Promise.race([
          slowHit.promise,
          Bun.sleep(5_000).then(() => {
            throw new Error('timed out waiting for webhook HTTP delivery');
          }),
        ]);
        // Simulate worker 2 stealing expired lease before worker 1 finishes HTTP fetch.
        await h.db
          .update(T.webhookDeliveries)
          .set({ attempts: 2, status: 'delivering', updatedAt: new Date() })
          .where(eq(T.webhookDeliveries.id, del2Id));
        releaseSlow.resolve();
        await Bun.sleep(100);
        const [fenced] = await h.db.select().from(T.webhookDeliveries).where(eq(T.webhookDeliveries.id, del2Id));
        expect(fenced).toMatchObject({ status: 'delivering', attempts: 2, deliveredAt: null });
      } finally {
        releaseSlow.resolve();
        await stopReconciler();
      }
    });

    it('6. graceful shutdown waits beyond CANCEL_GRACE_MS before tearing down sandbox provider and DB', async () => {
      expect(WORKER_RUNS_CLOSE_TIMEOUT_MS).toBeGreaterThan(S.SUPERVISOR_CANCEL_GRACE_MS + 2_000 + 5_000);
      expect(WORKER_RUNS_CLOSE_TIMEOUT_MS).toBeLessThan(30_000);

      const events: string[] = [];
      const code = await runShutdown({
        abort: () => events.push('abort'),
        logError: (label) => events.push(`error:${label}`),
        workers: [
          [
            'main worker',
            async () => {
              await Bun.sleep(40);
              events.push('worker:done');
            },
          ],
        ],
        provider: ['sandbox provider', async () => void events.push('provider:close')],
        steps: [['reconciler', async () => void events.push('steps:close')]],
        finalSteps: [['model proxy', async () => void events.push('final:close')]],
        database: ['postgres connections', async () => void events.push('db:close')],
        runsTimeoutMs: 200,
      });
      expect(code).toBe(0);
      expect(events.indexOf('worker:done')).toBeLessThan(events.indexOf('provider:close'));
      expect(events.indexOf('provider:close')).toBeLessThan(events.indexOf('final:close'));
      expect(events.indexOf('final:close')).toBeLessThan(events.indexOf('db:close'));
    });
  },
);
