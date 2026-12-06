import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { lstat, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { encryptSecrets, prepareOutputDraft, publishOutputSnapshot } from '@agentport/core';
import { newId, repo, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import { eq } from 'drizzle-orm';

import { startWebhookDeliveryReconciler } from '../src/integrations/deliver.js';
import { startMaintenanceWorker } from '../src/maintenance.js';
import { openQueue } from '../src/queue-worker.js';
import { createReadyLifecycleHarness } from './fixtures/lifecycle-harness.js';
import { acquireTestRedisSlots } from './global-setup.js';

const T = schema;
const DAY_MS = 24 * 60 * 60 * 1000;
const OPS_ALERT_MS = 5 * 60 * 1000;
const redisUrl = process.env.REDIS_URL ?? '';
const harness = await createReadyLifecycleHarness(redisUrl);

async function waitFor<V>(
  read: () => Promise<V>,
  pred: (v: V) => boolean,
  timeoutMs = 5_000,
  label = 'condition',
): Promise<V> {
  const deadline = Date.now() + timeoutMs;
  let last: V;
  while (true) {
    last = await read();
    if (pred(last)) return last;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}: ${JSON.stringify(last)}`);
    await Bun.sleep(20);
  }
}

describe.skipIf(harness === null)('outbound webhook delivery & worker maintenance', () => {
  if (harness === null) return;
  const h = harness;
  let maintRedis: Awaited<ReturnType<typeof acquireTestRedisSlots>> = null;

  beforeAll(async () => {
    maintRedis = await acquireTestRedisSlots(1);
  });

  afterAll(async () => {
    await maintRedis?.release().catch(() => undefined);
    await h.close();
  });

  async function seedWebhook(opts: {
    businessId: string;
    url: string | null;
    secret?: string;
    enabled?: boolean;
    attempts?: number;
    payload?: string;
    eventType?: S.WebhookEventType;
  }) {
    const epId = newId('webhookEndpoint');
    const delId = newId('webhookDelivery');
    const secret = opts.secret ?? 'whsec_deliver_test_secret';
    await h.db.insert(T.webhookEndpoints).values({
      id: epId,
      name: `wh-${epId.slice(4, 10)}`,
      direction: 'outbound',
      url: opts.url,
      secretEncrypted: await encryptSecrets({ secret }, h.config.APP_SECRET_KEY),
      events: [opts.eventType ?? 'run.completed'],
      enabled: opts.enabled ?? true,
      ownerBusinessId: opts.businessId,
    });
    await h.db.insert(T.webhookDeliveries).values({
      id: delId,
      endpointId: epId,
      eventType: opts.eventType ?? 'run.completed',
      sourceId: `src-${delId}`,
      payload: opts.payload ?? '{"hello":"webhook"}',
      status: 'pending',
      attempts: opts.attempts ?? 0,
      nextAttemptAt: new Date(Date.now() - 1_000),
    });
    return { epId, delId, secret };
  }

  const getDelivery = async (id: string) =>
    (await h.db.select().from(T.webhookDeliveries).where(eq(T.webhookDeliveries.id, id)))[0];

  const startDeliver = (overrides: { nodeEnv?: string | undefined; allowlist?: string } = {}) =>
    startWebhookDeliveryReconciler({
      db: h.db,
      logger: h.logger,
      secretKey: h.config.APP_SECRET_KEY,
      nodeEnv: overrides.nodeEnv ?? 'development',
      allowlist: overrides.allowlist ?? '127.0.0.1',
    });

  it('1. 合法出站投递携带 HMAC-SHA256 签名头与完整载荷并推进状态至 succeeded', async () => {
    const user = await h.seedUser();
    const secret = 'whsec_hmac_verify_123';
    const payload = JSON.stringify({ runId: 'run_ok', status: 'succeeded' });
    let captured:
      | {
          method: string;
          body: string;
          event: string | null;
          delivery: string | null;
          timestamp: string | null;
          signature: string | null;
          contentType: string | null;
        }
      | undefined;

    const url = h.startHttpStub(async (req) => {
      captured = {
        method: req.method,
        body: await req.text(),
        event: req.headers.get('x-agentport-event'),
        delivery: req.headers.get('x-agentport-delivery'),
        timestamp: req.headers.get('x-agentport-timestamp'),
        signature: req.headers.get('x-agentport-signature'),
        contentType: req.headers.get('content-type'),
      };
      return new Response('ok', { status: 200 });
    });

    const { delId } = await seedWebhook({ businessId: user.businessId, url, secret, payload });
    const stop = startDeliver();
    try {
      const row = await waitFor(
        () => getDelivery(delId),
        (r) => r?.status === 'succeeded',
        5_000,
        'webhook succeeded',
      );
      expect(row).toMatchObject({ status: 'succeeded', attempts: 1, lastError: null });
      expect(row?.deliveredAt).toBeInstanceOf(Date);

      expect(captured).toBeDefined();
      expect(captured).toMatchObject({
        method: 'POST',
        body: payload,
        event: 'run.completed',
        delivery: delId,
        contentType: 'application/json',
      });
      const ts = captured?.timestamp ?? '';
      expect(Number.isFinite(Number(ts))).toBe(true);
      const expectedMac = new Bun.CryptoHasher('sha256', secret).update(`${ts}.${payload}`).digest('hex');
      expect(captured?.signature).toBe(`sha256=${expectedMac}`);
    } finally {
      await stop();
    }
  });

  it('2. HTTP 5xx 与网络异常按指数退避调度重试，达到最大次数后终态 failed', async () => {
    const user = await h.seedUser();
    const url503 = h.startHttpStub(() => new Response('unavailable', { status: 503 }));
    const url502 = h.startHttpStub(() => new Response('bad gateway', { status: 502 }));
    const url500 = h.startHttpStub(() => new Response('internal err', { status: 500 }));

    // Closed ephemeral port to trigger real fetch network failure.
    const tmpSrv = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('ok') });
    const closedUrl = `http://127.0.0.1:${tmpSrv.port}/hook`;
    await tmpSrv.stop(true);

    const beforeMs = Date.now();
    const dAttempt1 = await seedWebhook({ businessId: user.businessId, url: url503, attempts: 0 });
    const dAttempt3 = await seedWebhook({ businessId: user.businessId, url: url502, attempts: 2 });
    const dNetwork = await seedWebhook({ businessId: user.businessId, url: closedUrl, attempts: 0 });
    const dTerminal = await seedWebhook({ businessId: user.businessId, url: url500, attempts: 4 });

    const stop = startDeliver();
    try {
      const [r1, r3, rNet, rTerm] = await Promise.all([
        waitFor(
          () => getDelivery(dAttempt1.delId),
          (r) => r?.status === 'pending' && r.attempts === 1,
        ),
        waitFor(
          () => getDelivery(dAttempt3.delId),
          (r) => r?.status === 'pending' && r.attempts === 3,
        ),
        waitFor(
          () => getDelivery(dNetwork.delId),
          (r) => r?.status === 'pending' && r.attempts === 1,
        ),
        waitFor(
          () => getDelivery(dTerminal.delId),
          (r) => r?.status === 'failed' && r.attempts === 5,
        ),
      ]);

      expect(r1).toMatchObject({ status: 'pending', attempts: 1, lastError: 'HTTP 503', deliveredAt: null });
      expect(r3).toMatchObject({ status: 'pending', attempts: 3, lastError: 'HTTP 502', deliveredAt: null });
      const delay1 = r1!.nextAttemptAt.getTime() - beforeMs;
      const delay3 = r3!.nextAttemptAt.getTime() - beforeMs;
      // Exponential backoff: 2^1*1000=2000ms vs 2^3*1000=8000ms.
      expect(delay1).toBeGreaterThanOrEqual(1_500);
      expect(delay3).toBeGreaterThan(delay1 + 4_000);

      expect(rNet).toMatchObject({ status: 'pending', attempts: 1, deliveredAt: null });
      expect(rNet?.lastError).toBeTruthy();
      expect(rNet?.nextAttemptAt.getTime()).toBeGreaterThan(beforeMs + 1_500);

      expect(rTerm).toMatchObject({ status: 'failed', attempts: 5, lastError: 'HTTP 500', deliveredAt: null });
    } finally {
      await stop();
      // Mark scheduled retry rows failed so later delivery tests do not pick them up after backoff expires.
      for (const id of [dAttempt1.delId, dAttempt3.delId, dNetwork.delId]) {
        await h.db.update(T.webhookDeliveries).set({ status: 'failed' }).where(eq(T.webhookDeliveries.id, id));
      }
    }
  });

  it('3. 停用端点直接短路失败且不发起出站 HTTP 请求', async () => {
    const user = await h.seedUser();
    let hits = 0;
    const url = h.startHttpStub(() => {
      hits += 1;
      return new Response('should-not-be-called', { status: 200 });
    });
    const { delId } = await seedWebhook({ businessId: user.businessId, url, enabled: false });

    const stop = startDeliver();
    try {
      const row = await waitFor(
        () => getDelivery(delId),
        (r) => r?.status === 'failed',
        5_000,
        'disabled failed',
      );
      expect(row).toMatchObject({ status: 'failed', attempts: 1, lastError: 'endpoint disabled', deliveredAt: null });
      expect(hits).toBe(0);
    } finally {
      await stop();
    }
  });

  it('4. 二次 SSRF 校验在 fetch 前拦截未放行回环与内网地址', async () => {
    const user = await h.seedUser();
    let hits = 0;
    const loopbackUrl = h.startHttpStub(() => {
      hits += 1;
      return new Response('ssrf-bypassed', { status: 200 });
    });
    const dLoop = await seedWebhook({ businessId: user.businessId, url: loopbackUrl });
    const dPrivate = await seedWebhook({ businessId: user.businessId, url: 'http://10.0.0.1/hook' });
    const dMetadata = await seedWebhook({
      businessId: user.businessId,
      url: 'http://169.254.169.254/latest/meta-data',
    });

    // Even with nodeEnv='development', deliver.ts passes allowDevLocal:false; without allowlist all are rejected.
    const stop = startDeliver({ nodeEnv: 'development', allowlist: '' });
    try {
      const [rLoop, rPriv, rMeta] = await Promise.all([
        waitFor(
          () => getDelivery(dLoop.delId),
          (r) => r?.status === 'failed',
        ),
        waitFor(
          () => getDelivery(dPrivate.delId),
          (r) => r?.status === 'failed',
        ),
        waitFor(
          () => getDelivery(dMetadata.delId),
          (r) => r?.status === 'failed',
        ),
      ]);
      for (const r of [rLoop, rPriv, rMeta]) {
        expect(r).toMatchObject({
          status: 'failed',
          attempts: 1,
          lastError: 'endpoint url rejected',
          deliveredAt: null,
        });
      }
      expect(hits).toBe(0);
    } finally {
      await stop();
    }
  });

  it('5. attempts fencing token 阻止陈旧投递在租约被重领后覆盖新尝试（成功与失败均拦截）', async () => {
    const user = await h.seedUser();
    const mkSlow = (status: number) => {
      const hit = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const url = h.startHttpStub(async () => {
        hit.resolve();
        await release.promise;
        return new Response('done', { status });
      });
      return { hit, release, url };
    };
    const okStub = mkSlow(200);
    const errStub = mkSlow(500);
    const dOk = await seedWebhook({ businessId: user.businessId, url: okStub.url });
    const dErr = await seedWebhook({ businessId: user.businessId, url: errStub.url });

    const stop = startDeliver();
    try {
      await Promise.all([okStub.hit.promise, errStub.hit.promise]);
      // Simulate newer worker stealing expired leases and incrementing attempts to 2.
      for (const id of [dOk.delId, dErr.delId]) {
        await h.db
          .update(T.webhookDeliveries)
          .set({ attempts: 2, status: 'delivering', updatedAt: new Date() })
          .where(eq(T.webhookDeliveries.id, id));
      }
      okStub.release.resolve();
      errStub.release.resolve();
      await stop();

      expect(await getDelivery(dOk.delId)).toMatchObject({
        status: 'delivering',
        attempts: 2,
        deliveredAt: null,
        lastError: null,
      });
      expect(await getDelivery(dErr.delId)).toMatchObject({
        status: 'delivering',
        attempts: 2,
        deliveredAt: null,
        lastError: null,
      });
    } finally {
      okStub.release.resolve();
      errStub.release.resolve();
      await stop();
      for (const id of [dOk.delId, dErr.delId]) {
        await h.db.update(T.webhookDeliveries).set({ status: 'failed' }).where(eq(T.webhookDeliveries.id, id));
      }
    }
  });

  it('6. maintenance worker runOpsAlerts 准确触发并去重告警、runMaintenance 按保留策略清理陈旧数据与文件', async () => {
    const maintRedisUrl = maintRedis?.urls[0] ?? redisUrl;
    const worker = await startMaintenanceWorker({
      db: h.db,
      logger: h.logger,
      redisUrl: maintRedisUrl,
      retain: { runDays: 30, messageDays: 30, agentVersions: 5 },
      workspacesDir: h.workdir,
    });
    const mq = openQueue(maintRedisUrl, S.MAINTENANCE_QUEUE, { logger: h.logger });
    const rq = openQueue(maintRedisUrl, S.RUNS_QUEUE, { logger: h.logger });

    const runJob = async (name: 'ops-alerts' | 'daily') => {
      const job = await mq.queue.add(name, {}, { removeOnComplete: false, removeOnFail: false });
      const state = await waitFor(
        async () => (await mq.queue.getJob(job.id!))?.getState(),
        (s) => s === 'completed' || s === 'failed',
        10_000,
        `maintenance job ${name}`,
      );
      if (state === 'failed') {
        const failed = await mq.queue.getJob(job.id!);
        throw new Error(`maintenance job ${name} failed: ${failed?.failedReason}`);
      }
    };

    try {
      await mq.queue.waitUntilReady();
      // Wait for initial scheduler-triggered startup jobs (delay=0) to complete and schedule future delayed slots.
      await waitFor(
        () => mq.queue.getJobCounts('wait', 'active', 'delayed'),
        (c) => (c.wait ?? 0) === 0 && (c.active ?? 0) === 0 && (c.delayed ?? 0) >= 2,
        10_000,
        'initial maintenance schedulers drained',
      );

      // Avoid crossing a 5-minute bucket boundary between the two ops-alerts runs in the dedupe check.
      if (Date.now() % OPS_ALERT_MS > OPS_ALERT_MS - 3_000) await Bun.sleep(3_200);

      // Seed active admin recipient, disabled admin (must NOT receive), and non-admin user (must NOT receive).
      const adminRoleId = newId('role');
      await h.db
        .insert(T.roles)
        .values({ id: adminRoleId, name: `maint-adm-${adminRoleId.slice(4, 10)}`, systemKey: 'admin' });
      const [activeAdmin, disabledAdmin, normalUser] = await Promise.all([h.seedUser(), h.seedUser(), h.seedUser()]);
      await h.db.insert(T.userRoles).values([
        { businessId: activeAdmin.businessId, roleId: adminRoleId },
        { businessId: disabledAdmin.businessId, roleId: adminRoleId },
      ]);
      await h.db
        .update(T.authUsers)
        .set({ disabled: true })
        .where(eq(T.authUsers.businessId, disabledAdmin.businessId));

      await repo.governance.updateAlertSettings(
        h.db,
        {
          runFailures: { enabled: true, threshold: 2, windowMinutes: 30 },
          queueFailed: { enabled: true, threshold: 1 },
          queueWaiting: { enabled: true, threshold: 1 },
          updatedAt: new Date().toISOString(),
        },
        activeAdmin.businessId,
      );

      const prov = await repo.platform.createModelProvider(h.db, {
        name: `ops-prov-${crypto.randomUUID().slice(0, 6)}`,
        protocol: 'anthropic',
        baseUrl: 'https://93.184.216.34/v1',
        credentialEncrypted: 'enc',
        models: ['claude-sonnet-4-5'],
        priority: 1,
        enabled: true,
        monthlyBudgetUsd: 10,
        alertRatio: 0.8,
      });

      const ag = await h.seedAgent(activeAdmin.businessId);
      const r1 = await h.seedRun({ businessId: activeAdmin.businessId, agentId: ag.agentId });
      const r2 = await h.seedRun({ businessId: activeAdmin.businessId, agentId: ag.agentId });
      const now = new Date();
      await h.db
        .update(T.agentRuns)
        .set({
          status: 'failed',
          errorKind: 'agent',
          error: 'boom-1',
          startedAt: now,
          endedAt: now,
          servedProviderId: prov.id,
          costUsd: '8.5000',
        })
        .where(eq(T.agentRuns.id, r1.runId));
      await h.db
        .update(T.agentRuns)
        .set({ status: 'failed', errorKind: 'agent', error: 'boom-2', startedAt: now, endedAt: now })
        .where(eq(T.agentRuns.id, r2.runId));

      // Leave 1 waiting job on RUNS_QUEUE in isolated maintRedis to trigger queue_waiting alert.
      const waitJob = await rq.queue.add('run', { runId: 'wait-alert-probe' });

      await runJob('ops-alerts');
      const alerts1 = await h.db
        .select()
        .from(T.notifications)
        .where(eq(T.notifications.businessId, activeAdmin.businessId));
      const sources1 = alerts1.filter((n) => n.kind === 'ops_alert').map((n) => n.sourceId);
      expect(sources1.some((id) => id.startsWith('ops-alert:run_failures:'))).toBe(true);
      expect(sources1.some((id) => id.startsWith('ops-alert:queue_waiting:'))).toBe(true);
      expect(sources1.some((id) => id.startsWith('slo:run_success:'))).toBe(true);
      expect(sources1.some((id) => id.startsWith(`provider-budget:${prov.id}:`))).toBe(true);
      expect(
        await h.db.select().from(T.notifications).where(eq(T.notifications.businessId, disabledAdmin.businessId)),
      ).toEqual([]);
      expect(
        await h.db.select().from(T.notifications).where(eq(T.notifications.businessId, normalUser.businessId)),
      ).toEqual([]);

      // Running ops-alerts again in same window must dedupe without duplicate notifications.
      await runJob('ops-alerts');
      const alerts2 = await h.db
        .select()
        .from(T.notifications)
        .where(eq(T.notifications.businessId, activeAdmin.businessId));
      expect(alerts2).toHaveLength(alerts1.length);
      await waitJob.remove().catch(() => undefined);

      // ── Part 2: runMaintenance retention pruning ──
      await repo.ops.upsertRetentionSettings(
        h.db,
        { runDays: 7, messageDays: 7, agentVersions: 2 },
        activeAdmin.businessId,
      );

      const oldAt = new Date(Date.now() - 45 * DAY_MS);
      const recentAt = new Date(Date.now() - 1 * DAY_MS);

      // 1) Agent versions: v1 (published), v2 (non-published -> pruned), v3, v4 (latest 2 kept).
      const snap = { id: ag.agentId, slug: ag.slug, name: ag.slug } as unknown as S.Agent;
      const vIds: Record<number, string> = {};
      for (const ver of [1, 2, 3, 4]) {
        const vid = newId('agentVersion');
        vIds[ver] = vid;
        await h.db.insert(T.agentVersions).values({ id: vid, agentId: ag.agentId, version: ver, snapshot: snap });
      }
      await h.db.update(T.agents).set({ publishedVersion: 1 }).where(eq(T.agents.id, ag.agentId));

      // 2) Runs, messages, and output message anchor retention.
      const convId = newId('conversation');
      await h.db.insert(T.conversations).values({
        id: convId,
        agentId: ag.agentId,
        title: 'retention-conv',
        createdBy: activeAdmin.businessId,
      });

      const oldRunId = newId('run');
      const oldMsgId = newId('message');
      const recentRunId = newId('run');
      const recentMsgId = newId('message');
      const anchoredRunId = newId('run');
      const anchorUserMsgId = newId('message');
      const anchorAfterMsgId = newId('message');
      const oldOrphanMsgId = newId('message');
      const recentOrphanMsgId = newId('message');

      await h.db.insert(T.agentRuns).values([
        {
          id: oldRunId,
          conversationId: convId,
          agentId: ag.agentId,
          status: 'succeeded',
          subjectKind: 'user',
          initiatedBy: activeAdmin.businessId,
          startedAt: oldAt,
          endedAt: oldAt,
        },
        {
          id: recentRunId,
          conversationId: convId,
          agentId: ag.agentId,
          status: 'succeeded',
          subjectKind: 'user',
          initiatedBy: activeAdmin.businessId,
          startedAt: recentAt,
          endedAt: recentAt,
        },
        {
          id: anchoredRunId,
          conversationId: convId,
          agentId: ag.agentId,
          status: 'succeeded',
          subjectKind: 'user',
          initiatedBy: activeAdmin.businessId,
          startedAt: oldAt,
          endedAt: oldAt,
        },
      ]);
      await h.db.insert(T.messages).values([
        {
          id: oldMsgId,
          conversationId: convId,
          role: 'assistant',
          content: { type: 'text', text: 'old-msg' },
          runId: oldRunId,
          createdAt: oldAt,
        },
        {
          id: recentMsgId,
          conversationId: convId,
          role: 'assistant',
          content: { type: 'text', text: 'recent-msg' },
          runId: recentRunId,
          createdAt: recentAt,
        },
        {
          id: anchorUserMsgId,
          conversationId: convId,
          role: 'user',
          content: { type: 'text', text: 'anchor-user' },
          runId: anchoredRunId,
          createdAt: oldAt,
        },
        {
          id: anchorAfterMsgId,
          conversationId: convId,
          role: 'assistant',
          content: { type: 'text', text: 'anchor-after' },
          runId: anchoredRunId,
          createdAt: oldAt,
        },
        {
          id: oldOrphanMsgId,
          conversationId: convId,
          role: 'assistant',
          content: { type: 'text', text: 'old-orphan' },
          runId: null,
          createdAt: oldAt,
        },
        {
          id: recentOrphanMsgId,
          conversationId: convId,
          role: 'assistant',
          content: { type: 'text', text: 'recent-orphan' },
          runId: null,
          createdAt: recentAt,
        },
      ]);

      const draftBase = { root: h.workdir, slug: ag.slug, conversationId: convId, runId: anchoredRunId };
      const draftDir = await prepareOutputDraft(draftBase);
      await writeFile(join(draftDir, 'artifact.txt'), 'keep my anchor messages');
      await publishOutputSnapshot({
        ...draftBase,
        status: 'succeeded',
        userMessageId: anchorUserMsgId,
        afterMessageId: anchorAfterMsgId,
      });

      // 3) Provider request logs.
      const oldProvLogId = newId('modelProviderRequest');
      const recentProvLogId = newId('modelProviderRequest');
      await h.db.insert(T.providerRequestLogs).values([
        { id: oldProvLogId, providerId: prov.id, statusCode: 200, durationMs: 25, createdAt: oldAt },
        { id: recentProvLogId, providerId: prov.id, statusCode: 200, durationMs: 25, createdAt: recentAt },
      ]);

      // 4) Channel messages + workspace _channel-inputs directories.
      const { channelId } = await h.seedChannelLane(activeAdmin.businessId, ag.agentId);
      const oldChanMsgId = newId('channelMessage');
      const recentChanMsgId = newId('channelMessage');
      await h.db.insert(T.channelMessages).values([
        {
          id: oldChanMsgId,
          channelId,
          kind: 'human',
          authorBusinessId: activeAdmin.businessId,
          body: 'old chan msg',
          createdAt: oldAt,
        },
        {
          id: recentChanMsgId,
          channelId,
          kind: 'human',
          authorBusinessId: activeAdmin.businessId,
          body: 'recent chan msg',
          createdAt: recentAt,
        },
      ]);
      const oldChanDir = join(h.workdir, '_channel-inputs', channelId, oldChanMsgId);
      const recentChanDir = join(h.workdir, '_channel-inputs', channelId, recentChanMsgId);
      await mkdir(oldChanDir, { recursive: true });
      await mkdir(recentChanDir, { recursive: true });
      await writeFile(join(oldChanDir, 'old.txt'), 'old');
      await writeFile(join(recentChanDir, 'recent.txt'), 'recent');

      const auditsBefore = await repo.audit.listAudit(h.db, { action: 'maintenance.pruned' });
      await runJob('daily');

      // Agent versions assertions.
      const remainingVersions = (
        await h.db
          .select({ version: T.agentVersions.version })
          .from(T.agentVersions)
          .where(eq(T.agentVersions.agentId, ag.agentId))
      ).map((v) => v.version);
      expect(remainingVersions.sort((a, b) => a - b)).toEqual([1, 3, 4]);

      // Runs & messages assertions (anchored messages detached and retained).
      expect(await h.runRow(oldRunId)).toBeUndefined();
      expect(await h.runRow(anchoredRunId)).toBeUndefined();
      expect(await h.runRow(recentRunId)).toBeDefined();

      const msgRow = async (id: string) => (await h.db.select().from(T.messages).where(eq(T.messages.id, id)))[0];
      expect(await msgRow(oldMsgId)).toBeUndefined();
      expect(await msgRow(oldOrphanMsgId)).toBeUndefined();
      expect(await msgRow(recentMsgId)).toBeDefined();
      expect(await msgRow(recentOrphanMsgId)).toBeDefined();
      expect(await msgRow(anchorUserMsgId)).toMatchObject({ id: anchorUserMsgId, runId: null });
      expect(await msgRow(anchorAfterMsgId)).toMatchObject({ id: anchorAfterMsgId, runId: null });

      // Provider logs assertions.
      expect(await h.db.select().from(T.providerRequestLogs).where(eq(T.providerRequestLogs.id, oldProvLogId))).toEqual(
        [],
      );
      expect(
        await h.db.select().from(T.providerRequestLogs).where(eq(T.providerRequestLogs.id, recentProvLogId)),
      ).toHaveLength(1);

      // Channel messages & disk inputs assertions.
      expect(await h.db.select().from(T.channelMessages).where(eq(T.channelMessages.id, oldChanMsgId))).toEqual([]);
      expect(await h.db.select().from(T.channelMessages).where(eq(T.channelMessages.id, recentChanMsgId))).toHaveLength(
        1,
      );
      expect(lstat(oldChanDir)).rejects.toThrow(/ENOENT/);
      expect((await lstat(join(recentChanDir, 'recent.txt'))).isFile()).toBe(true);

      // Maintenance audit summary recorded.
      const auditsAfter = await repo.audit.listAudit(h.db, { action: 'maintenance.pruned' });
      expect(auditsAfter.length).toBe(auditsBefore.length + 1);
      const summary = JSON.parse(auditsAfter[0]?.target ?? '{}') as Record<string, number>;
      expect(summary).toMatchObject({
        runDays: 7,
        messageDays: 7,
        agentVersions: 2,
        agentVersionsDeleted: 1,
        runsDeleted: 2,
        orphanMessagesDeleted: 1,
        channelMessagesDeleted: 1,
        channelInputsCleaned: 1,
        providerLogsDeleted: 1,
      });
    } finally {
      await Promise.allSettled([rq.close(), mq.close(), worker.close()]);
    }
  });
});
