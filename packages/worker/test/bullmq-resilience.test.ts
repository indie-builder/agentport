import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { type Database, newId, repo, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import { eq } from 'drizzle-orm';
import pino from 'pino';

import { closeEvalRunQueue, runEvalJob } from '../src/eval-runner.js';
import { startKnowledgeWorker } from '../src/knowledge/queue.js';
import { startKnowledgeScheduler } from '../src/knowledge/scheduler.js';
import { startMaintenanceWorker } from '../src/maintenance.js';
import { openQueue, startRedisWorker, withQueue } from '../src/queue-worker.js';
import { startScheduleScheduler } from '../src/scheduling/scheduler.js';
import { createReadyLifecycleHarness } from './fixtures/lifecycle-harness.js';

const redisUrl = process.env.REDIS_URL ?? '';
const harness = await createReadyLifecycleHarness(redisUrl);

function failingRedisStub() {
  const tcp = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      data(socket) {
        socket.end('-ERR simulated redis failure\r\n');
      },
    },
  });
  return {
    url: `redis://127.0.0.1:${tcp.port}`,
    close: () => tcp.stop(true),
  };
}

async function expectRejects(promise: Promise<unknown>) {
  let rejected = false;
  try {
    await promise;
  } catch (err) {
    rejected = true;
    expect(err).toBeInstanceOf(Error);
  }
  expect(rejected).toBe(true);
}

function captureLogger() {
  const logs: Array<Record<string, unknown>> = [];
  const logger = pino(
    { level: 'debug' },
    {
      write(chunk: string) {
        try {
          logs.push(JSON.parse(chunk) as Record<string, unknown>);
        } catch {}
      },
    },
  );
  return { logger, logs };
}

describe('BullMQ error handlers and D-90 startup readiness', () => {
  afterAll(async () => {
    await closeEvalRunQueue();
    await harness?.close();
  });

  it('binds error listeners on openQueue and startRedisWorker so emitted errors log without crashing', async () => {
    const stub = failingRedisStub();
    const { logger, logs } = captureLogger();

    try {
      const qh = openQueue(stub.url, `err-q-${crypto.randomUUID().slice(0, 8)}`, { logger });
      expect(qh.queue.listenerCount('error')).toBeGreaterThan(0);
      qh.queue.emit('error', new Error('synthetic queue error'));
      await qh.close();

      const w = startRedisWorker({
        queue: `err-w-${crypto.randomUUID().slice(0, 8)}`,
        redisUrl: stub.url,
        logger,
        processor: () => async () => undefined,
      });
      await expectRejects(w.waitUntilReady());
      await w.close().catch(() => undefined);

      expect(logs.some((l) => l.msg === 'queue error')).toBe(true);
    } finally {
      stub.close();
    }
  });

  it('fails fast on waitUntilReady() across withQueue, schedulers, knowledge worker, maintenance, and eval runner when Redis is unreachable', async () => {
    const stub = failingRedisStub();
    const { logger, logs } = captureLogger();
    const fakeDb = {} as Database;
    const kbDir = await mkdtemp(join(tmpdir(), 'kb-bad-redis-'));

    try {
      await expectRejects(withQueue(stub.url, 'bad-with-q', async () => 'ok'));

      const sched = startScheduleScheduler({
        db: fakeDb,
        logger,
        redisUrl: stub.url,
        reconcileMs: 60_000,
      });
      await expectRejects(sched.waitUntilReady());
      await sched.close().catch(() => undefined);

      const kbSched = startKnowledgeScheduler({
        db: fakeDb,
        logger,
        redisUrl: stub.url,
      });
      await expectRejects(kbSched.waitUntilReady());
      await kbSched.close().catch(() => undefined);

      await expectRejects(
        startKnowledgeWorker({
          db: fakeDb,
          logger,
          redisUrl: stub.url,
          knowledgeDir: kbDir,
          decrypt: () => ({}),
          anthropicBaseUrl: undefined,
        }),
      );

      await expectRejects(
        startMaintenanceWorker({
          db: fakeDb,
          logger,
          redisUrl: stub.url,
          retain: { runDays: 30, messageDays: 30, agentVersions: 5 },
          workspacesDir: kbDir,
        }),
      );

      expect(logs.some((l) => l.msg === 'queue error')).toBe(true);
    } finally {
      stub.close();
      await rm(kbDir, { recursive: true, force: true });
    }
  });

  it.skipIf(harness === null)(
    'readies schedulers/maintenance/knowledge worker with live Redis and recovers eval queue after failed init',
    async () => {
      if (harness === null) return;
      const h = harness;
      const { logger } = captureLogger();
      const prefix = `d90-${crypto.randomUUID().slice(0, 8)}`;

      const sched = startScheduleScheduler({
        db: h.db,
        logger,
        redisUrl,
        reconcileMs: 300_000,
        prefix,
      });
      const kbSched = startKnowledgeScheduler({ db: h.db, logger, redisUrl, prefix });
      const kbDir = await mkdtemp(join(tmpdir(), 'kb-live-redis-'));
      let kbW: Awaited<ReturnType<typeof startKnowledgeWorker>> | undefined;
      let maintW: Awaited<ReturnType<typeof startMaintenanceWorker>> | undefined;
      try {
        await expect(sched.waitUntilReady()).resolves.toBeUndefined();
        await expect(kbSched.waitUntilReady()).resolves.toBeUndefined();
        kbW = await startKnowledgeWorker({
          db: h.db,
          logger,
          redisUrl,
          knowledgeDir: kbDir,
          decrypt: () => ({}),
          anthropicBaseUrl: undefined,
          prefix,
        });
        maintW = await startMaintenanceWorker({
          db: h.db,
          logger,
          redisUrl,
          retain: { runDays: 30, messageDays: 30, agentVersions: 5 },
          workspacesDir: kbDir,
        });
      } finally {
        await Promise.allSettled([sched.close(), kbSched.close(), kbW?.close(), maintW?.close()]);
        await rm(kbDir, { recursive: true, force: true });
      }

      // eval-runner: 首次 Redis 不可达失败后必须清理缓存单例，后续使用有效 Redis 时可恢复正常入队。
      const user = await h.seedUser([
        { id: 'agents.use', scope: 'authorized_agents' },
        { id: 'eval.execute', scope: 'authorized_agents' },
        { id: 'eval.read', scope: 'authorized_agents' },
      ]);
      const { agentId } = await h.seedAgent(user.businessId, { timeoutMs: 250 });
      const caseId = newId('evalCase');
      await h.db.insert(schema.evalCases).values({
        id: caseId,
        agentId,
        name: 'c1',
        prompt: 'hi',
        expectation: 'hi',
        judgeMode: 'contains',
        createdBy: user.businessId,
      });
      const snapshot = [{ id: caseId, name: 'c1', prompt: 'hi', expectation: 'hi', judgeMode: 'contains' as const }];

      const eval1Id = newId('evalRun');
      await h.db.insert(schema.evalRuns).values({
        id: eval1Id,
        agentId,
        status: 'running',
        total: 1,
        createdBy: user.businessId,
        caseSnapshot: snapshot,
      });
      const badStub = failingRedisStub();
      try {
        await runEvalJob({ db: h.db, logger, redisUrl: badStub.url, job: { data: { evalRunId: eval1Id } } });
      } finally {
        badStub.close();
      }
      const detail1 = await repo.evalRepo.getRunDetail(h.db, eval1Id);
      expect(detail1?.evalRun.status).toBe('failed');
      expect(detail1?.results[0]?.passed).toBe(false);

      const eval2Id = newId('evalRun');
      await h.db.insert(schema.evalRuns).values({
        id: eval2Id,
        agentId,
        status: 'running',
        total: 1,
        createdBy: user.businessId,
        caseSnapshot: snapshot,
      });
      const runPromise = runEvalJob({ db: h.db, logger, redisUrl, job: { data: { evalRunId: eval2Id } } });
      let childRunId: string | undefined;
      for (let i = 0; i < 60; i += 1) {
        const [hit] = await h.db
          .select({ id: schema.agentRuns.id })
          .from(schema.agentRuns)
          .where(eq(schema.agentRuns.evalRunId, eval2Id))
          .limit(1);
        if (hit) {
          childRunId = hit.id;
          break;
        }
        await Bun.sleep(25);
      }
      expect(childRunId).toBeDefined();
      const q = openQueue(redisUrl, S.RUNS_QUEUE);
      try {
        let jobFound = false;
        for (let i = 0; i < 60; i += 1) {
          const j = childRunId ? await q.queue.getJob(childRunId) : undefined;
          if (j) {
            jobFound = true;
            await j.remove().catch(() => undefined);
            break;
          }
          await Bun.sleep(25);
        }
        expect(jobFound).toBe(true);
      } finally {
        await q.close();
      }
      await runPromise;
      await closeEvalRunQueue();
    },
  );
});
