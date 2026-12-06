import { afterAll, describe, expect, it } from 'bun:test';

import { createDb, type Database, newId, repo, schema } from '@agentport/db';
import { eq, sql } from 'drizzle-orm';

import { createIsolatedDatabase } from './isolated-db.js';

const T = schema;

async function setupIsolatedDb() {
  const envUrl = process.env.DATABASE_URL?.trim();
  if (process.env.AGENTPORT_ISOLATED_DB === '1' && envUrl) {
    const conn = createDb(envUrl, { max: 12 });
    try {
      await conn.client.unsafe('select 1');
      return { ...conn, closeAll: () => conn.client.close() };
    } catch {
      await conn.client.close().catch(() => undefined);
      return null;
    }
  }
  const isolated = await createIsolatedDatabase('worker_schedule_lock');
  if (!isolated) return null;
  const conn = createDb(isolated.url, { max: 12 });
  return {
    ...conn,
    closeAll: async () => {
      await conn.client.close().catch(() => undefined);
      await isolated.close();
    },
  };
}

const h = await setupIsolatedDb();

type LockRow = { pid: number; mode: string; granted: boolean };

async function queryAdvisoryLocks(db: Database, key: string): Promise<LockRow[]> {
  return (await db.execute(sql`
    select l.pid, l.mode, l.granted
    from pg_locks l
    where l.locktype = 'advisory'
      and l.database = (select oid from pg_database where datname = current_database())
      and l.objsubid = 1
      and ((l.classid::bigint << 32) | l.objid::bigint) = hashtext(${key})::bigint
  `)) as unknown as LockRow[];
}

async function waitFor<V>(fn: () => Promise<V | null>, label: string, timeoutMs = 5_000): Promise<V> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const val = await fn();
    if (val !== null) return val;
    await Bun.sleep(10);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function waitForAdvisoryWaiter(db: Database, key: string): Promise<number> {
  return waitFor(async () => {
    const rows = await queryAdvisoryLocks(db, key);
    return rows.find((r) => !r.granted)?.pid ?? null;
  }, `advisory lock waiter on ${key}`);
}

async function waitForRowWaiter(db: Database, holderPid: number): Promise<number> {
  return waitFor(async () => {
    const rows = (await db.execute(sql`
      select w.pid
      from pg_locks w
      where not w.granted
        and w.locktype in ('tuple', 'transactionid')
        and ${holderPid} = any(pg_blocking_pids(w.pid))
    `)) as unknown as Array<{ pid: number }>;
    return rows[0]?.pid ?? null;
  }, 'row lock waiter');
}

async function pidHasGrantedAdvisory(db: Database, pid: number, key: string): Promise<boolean> {
  const rows = await queryAdvisoryLocks(db, key);
  return rows.some((r) => r.pid === pid && r.granted && r.mode === 'ShareLock');
}

async function pidHasAnyAdvisory(db: Database, pid: number, key: string): Promise<boolean> {
  const rows = await queryAdvisoryLocks(db, key);
  return rows.some((r) => r.pid === pid);
}

async function pidHoldsScheduleWriteLock(db: Database, pid: number): Promise<boolean> {
  const rows = (await db.execute(sql`
    select l.pid
    from pg_locks l
    where l.pid = ${pid}
      and l.locktype = 'relation'
      and l.relation = 'agent_schedules'::regclass
      and l.mode = 'RowExclusiveLock'
  `)) as unknown as Array<{ pid: number }>;
  return rows.length > 0;
}

describe.skipIf(h === null)('schedule admission advisory lock ordering and sub-agent race safety', () => {
  if (h === null) return;
  const { db, client } = h;
  afterAll(() => h.closeAll());

  async function holdAdvisoryLock(key: string) {
    const ready = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const done = repo.locks.withAdvisoryLock(client, key, async () => {
      ready.resolve();
      await gate.promise;
    });
    await ready.promise;
    return async () => {
      gate.resolve();
      await done;
    };
  }

  async function seedUser(tag: string) {
    const businessId = `sched-lock-${tag}-${crypto.randomUUID().slice(0, 8)}`;
    await db.insert(T.authUsers).values({
      id: `auth-${businessId}`,
      businessId,
      name: businessId,
      email: `${businessId}@test.local`,
    });
    return businessId;
  }

  async function seedPublishedAgent(businessId: string, label: string, subAgentIds: string[] = []) {
    const suffix = crypto.randomUUID().slice(0, 8);
    return repo.agents.createAgent(
      db,
      {
        slug: `${label}-${suffix}`,
        name: `${label}-${suffix}`,
        role: '助手',
        model: 'claude-test',
        description: '',
        systemPromptMd: 'test',
        allowedTools: [],
        disallowedTools: [],
        permissionMode: 'default',
        uiFormat: 'markdown',
        effort: null,
        enabled: true,
        visibility: 'private',
        tags: [],
        maxTurns: 5,
        maxBudgetUsd: '1',
        monthlyBudgetUsd: null,
        budgetAlertRatio: '0.8',
        timeoutMs: 60_000,
        createdBy: businessId,
        ownerBusinessId: businessId,
      },
      [],
      [],
      subAgentIds,
    );
  }

  async function createSchedule(agentId: string, businessId: string, name: string) {
    return repo.ops.createSchedule(db, {
      agentId,
      name,
      cron: '*/5 * * * *',
      timezone: 'Asia/Shanghai',
      missedPolicy: 'skip',
      prompt: 'run check',
      enabled: true,
      createdBy: businessId,
      executeAsBusinessId: businessId,
    });
  }

  async function runPublishRace(opts: {
    parentId: string;
    nextSubIds: string[];
    newSubId: string;
    note: string;
    expectedVersion: number;
    admit: (runId: string) => Promise<'claimed' | 'duplicate' | 'agent_disabled' | 'budget_exceeded'>;
  }) {
    const pubReady = Promise.withResolvers<void>();
    const pubProceed = Promise.withResolvers<void>();
    const pubTx = db.transaction(async (tx) => {
      await repo.lockAgentBindings(tx);
      pubReady.resolve();
      await pubProceed.promise;
      await repo.agents.updateAgentTx(tx, opts.parentId, {}, undefined, undefined, opts.note, opts.nextSubIds);
      await repo.agents.markLatestPublishedTx(tx, opts.parentId);
    });
    await pubReady.promise;

    const releaseMem = await holdAdvisoryLock(`agent:${opts.newSubId}`);
    let pubCommitted = false;
    let memReleased = false;
    try {
      const runId = newId('run');
      let settled = false;
      const admitPromise = opts.admit(runId).finally(() => {
        settled = true;
      });

      await waitForAdvisoryWaiter(db, repo.locks.AGENT_BINDINGS_LOCK_KEY);
      expect(settled).toBe(false);

      pubProceed.resolve();
      await pubTx;
      pubCommitted = true;

      await waitForAdvisoryWaiter(db, `agent:${opts.newSubId}`);
      expect(settled).toBe(false);
      expect(await repo.agents.hasActiveRunUsingAgents(db, [opts.newSubId, opts.parentId])).toBe(false);

      await releaseMem();
      memReleased = true;
      expect(await admitPromise).toBe('claimed');

      const [run] = await db.select().from(T.agentRuns).where(eq(T.agentRuns.id, runId));
      expect(run?.agentVersion).toBe(opts.expectedVersion);
      return runId;
    } finally {
      if (!pubCommitted) {
        pubProceed.resolve();
        await pubTx.catch(() => undefined);
      }
      if (!memReleased) await releaseMem().catch(() => undefined);
    }
  }

  it('1. trigger 与 retry 均在绑定锁下读取最新版本并锁住并发新绑定的子智能体 S2，防止与记忆写锁竞态', async () => {
    const biz = await seedUser('race');
    const [s1, s2, s3] = await Promise.all([
      seedPublishedAgent(biz, 'sub1'),
      seedPublishedAgent(biz, 'sub2'),
      seedPublishedAgent(biz, 'sub3'),
    ]);
    const parent = await seedPublishedAgent(biz, 'parent', [s1.id]);
    const schedule = await createSchedule(parent.id, biz, 'race-sched');

    const run1Id = await runPublishRace({
      parentId: parent.id,
      nextSubIds: [s1.id, s2.id],
      newSubId: s2.id,
      note: 'bind s2',
      expectedVersion: 2,
      admit: (runId) =>
        repo.ops.claimScheduleTrigger(db, {
          scheduleId: schedule.id,
          runId,
          conversationId: newId('conversation'),
          messageId: newId('message'),
          prompt: 'run check',
          triggerAt: Date.now(),
        }),
    });

    await db.update(T.agentRuns).set({ status: 'failed', endedAt: new Date() }).where(eq(T.agentRuns.id, run1Id));

    await runPublishRace({
      parentId: parent.id,
      nextSubIds: [s1.id, s2.id, s3.id],
      newSubId: s3.id,
      note: 'bind s3',
      expectedVersion: 3,
      admit: (runId) =>
        repo.ops.claimScheduleRetry(db, {
          scheduleId: schedule.id,
          previousRunId: run1Id,
          runId,
          conversationId: newId('conversation'),
          messageId: newId('message'),
          prompt: 'run check',
        }),
    });
  });

  it('2. 严格遵守「绑定锁 → 排序后 agent 锁 → 行锁」并忽略停用子智能体、支持未发布草稿子智能体', async () => {
    const biz = await seedUser('order');
    const [subA, subB, subDisabled] = await Promise.all([
      seedPublishedAgent(biz, 'subA'),
      seedPublishedAgent(biz, 'subB'),
      seedPublishedAgent(biz, 'subDisabled'),
    ]);
    const parent = await seedPublishedAgent(biz, 'parent', [subA.id, subB.id, subDisabled.id]);
    await repo.agents.setAgentEnabled(db, subDisabled.id, false);
    const schedule = await createSchedule(parent.id, biz, 'order-sched');

    const [id0, id1, id2] = [parent.id, subA.id, subB.id].sort() as [string, string, string];
    const releaseDis = await holdAdvisoryLock(`agent:${subDisabled.id}`);
    try {
      const releaseMid = await holdAdvisoryLock(`agent:${id1}`);
      let midReleased = false;
      const triggerAt = Date.now();
      try {
        const claim1 = repo.ops.claimScheduleTrigger(db, {
          scheduleId: schedule.id,
          runId: newId('run'),
          conversationId: newId('conversation'),
          messageId: newId('message'),
          prompt: 'order check',
          triggerAt,
        });

        const waiterPid = await waitForAdvisoryWaiter(db, `agent:${id1}`);
        expect(await pidHasGrantedAdvisory(db, waiterPid, repo.locks.AGENT_BINDINGS_LOCK_KEY)).toBe(true);
        expect(await pidHasGrantedAdvisory(db, waiterPid, `agent:${id0}`)).toBe(true);
        expect(await pidHasAnyAdvisory(db, waiterPid, `agent:${id2}`)).toBe(false);
        expect(await pidHoldsScheduleWriteLock(db, waiterPid)).toBe(false);

        await releaseMid();
        midReleased = true;
        expect(await claim1).toBe('claimed');
      } finally {
        if (!midReleased) await releaseMid().catch(() => undefined);
      }

      const rowReady = Promise.withResolvers<number>();
      const rowRelease = Promise.withResolvers<void>();
      const rowTx = db.transaction(async (tx) => {
        const [row] = (await tx.execute(sql`select pg_backend_pid() as pid`)) as unknown as Array<{ pid: number }>;
        if (!row) throw new Error('missing pg_backend_pid');
        await tx.execute(sql`select id from agent_schedules where id = ${schedule.id} for update`);
        rowReady.resolve(row.pid);
        await rowRelease.promise;
      });
      const holderPid = await rowReady.promise;
      let rowReleased = false;
      try {
        const claim2 = repo.ops.claimScheduleTrigger(db, {
          scheduleId: schedule.id,
          runId: newId('run'),
          conversationId: newId('conversation'),
          messageId: newId('message'),
          prompt: 'row order check',
          triggerAt: triggerAt + 60_000,
        });

        const rowWaiterPid = await waitForRowWaiter(db, holderPid);
        expect(await pidHasGrantedAdvisory(db, rowWaiterPid, repo.locks.AGENT_BINDINGS_LOCK_KEY)).toBe(true);
        expect(await pidHasGrantedAdvisory(db, rowWaiterPid, `agent:${id0}`)).toBe(true);
        expect(await pidHasGrantedAdvisory(db, rowWaiterPid, `agent:${id1}`)).toBe(true);
        expect(await pidHasGrantedAdvisory(db, rowWaiterPid, `agent:${id2}`)).toBe(true);

        rowRelease.resolve();
        await rowTx;
        rowReleased = true;
        expect(await claim2).toBe('claimed');
      } finally {
        if (!rowReleased) {
          rowRelease.resolve();
          await rowTx.catch(() => undefined);
        }
      }
    } finally {
      await releaseDis().catch(() => undefined);
    }

    const draftChild = await seedPublishedAgent(biz, 'draftChild');
    const draftParent = await seedPublishedAgent(biz, 'draftParent', [draftChild.id]);
    await db.update(T.agents).set({ publishedVersion: null, publishedAt: null }).where(eq(T.agents.id, draftParent.id));
    const draftSched = await createSchedule(draftParent.id, biz, 'draft-sched');

    const releaseChild = await holdAdvisoryLock(`agent:${draftChild.id}`);
    let childReleased = false;
    try {
      let draftSettled = false;
      const draftClaim = repo.ops
        .claimScheduleTrigger(db, {
          scheduleId: draftSched.id,
          runId: newId('run'),
          conversationId: newId('conversation'),
          messageId: newId('message'),
          prompt: 'draft check',
          triggerAt: Date.now(),
        })
        .finally(() => {
          draftSettled = true;
        });

      await waitForAdvisoryWaiter(db, `agent:${draftChild.id}`);
      expect(draftSettled).toBe(false);

      await releaseChild();
      childReleased = true;
      expect(await draftClaim).toBe('claimed');
    } finally {
      if (!childReleased) await releaseChild().catch(() => undefined);
    }
  });
});
