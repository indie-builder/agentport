import { outputMessageAnchors, removeChannelInputs } from '@agentport/core';
import { logEvent, type Logger } from '@agentport/core/logger';
import { createDb, type Database, repo, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import { Queue } from 'bullmq';
import { eq } from 'drizzle-orm';

import { createWorkerLogger, loadConfig } from './config.js';
import { createBullConnection, startRedisWorker, withQueue } from './queue-worker.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const OPS_ALERT_MS = 5 * 60 * 1000;
type Retention = { runDays: number; messageDays: number; agentVersions: number };

async function runOpsAlerts({ db, logger, redisUrl }: { db: Database; logger: Logger; redisUrl: string }) {
  const now = new Date();
  const [settings, slo] = await Promise.all([repo.governance.getAlertSettings(db), repo.governance.getSloSettings(db)]);
  const failedRuns = settings.runFailures.enabled
    ? await repo.governance.countRecentFailedRuns(
        db,
        new Date(now.getTime() - settings.runFailures.windowMinutes * 60_000),
      )
    : 0;
  let queueCounts: Array<{
    name: string;
    failed: number;
    waiting: number;
    oldestWaitingMs: number | null;
  }> = [];
  if (settings.queueFailed.enabled || settings.queueWaiting.enabled || slo.enabled) {
    const conn = createBullConnection(redisUrl);
    const queues = S.QUEUE_REGISTRY.map((q) => {
      const queue = new Queue(q.name, { connection: conn.connection });
      queue.on('error', (err) => logEvent(logger, 'queue error', { queue: q.name }, 'error', { err }));
      return queue;
    });
    try {
      await Promise.all(queues.map((q) => q.waitUntilReady()));
      queueCounts = await Promise.all(
        queues.map(async (q) => {
          const [c, oldest] = await Promise.all([
            q.getJobCounts('failed', 'waiting').catch(() => null),
            q.getWaiting(0, 0).catch(() => []),
          ]);
          return {
            name: q.name,
            failed: c?.failed ?? 0,
            waiting: c?.waiting ?? 0,
            oldestWaitingMs: oldest[0] ? Math.max(0, now.getTime() - oldest[0].timestamp) : null,
          };
        }),
      );
    } catch (err) {
      logger.error({ err }, 'ops alert queue counts failed');
    } finally {
      await Promise.all(queues.map((q) => q.close())).finally(() => conn.close());
    }
  }

  const failed = queueCounts.reduce((n, q) => n + q.failed, 0);
  const waiting = queueCounts.reduce((n, q) => n + q.waiting, 0);
  const bucket = Math.floor(now.getTime() / OPS_ALERT_MS);
  const fmt = (pick: (q: (typeof queueCounts)[number]) => number) =>
    queueCounts
      .filter((q) => pick(q) > 0)
      .map((q) => `${q.name}: ${pick(q)}`)
      .join('；');
  const alerts: Array<{ title: string; body: string; link: string; sourceId: string }> = [];
  if (settings.runFailures.enabled && failedRuns >= settings.runFailures.threshold) {
    alerts.push({
      title: '运行失败告警',
      body: `最近 ${settings.runFailures.windowMinutes} 分钟有 ${failedRuns} 次运行失败，达到 ${settings.runFailures.threshold} 次阈值`,
      link: '/operations',
      sourceId: `ops-alert:run_failures:${bucket}`,
    });
  }
  if (settings.queueFailed.enabled && failed >= settings.queueFailed.threshold) {
    alerts.push({
      title: '队列失败告警',
      body: `队列共有 ${failed} 个失败任务，达到 ${settings.queueFailed.threshold} 个阈值。${fmt((q) => q.failed)}`,
      link: '/operations',
      sourceId: `ops-alert:queue_failed:${bucket}`,
    });
  }
  if (settings.queueWaiting.enabled && waiting >= settings.queueWaiting.threshold) {
    alerts.push({
      title: '队列积压告警',
      body: `队列共有 ${waiting} 个等待任务，达到 ${settings.queueWaiting.threshold} 个阈值。${fmt((q) => q.waiting)}`,
      link: '/operations',
      sourceId: `ops-alert:queue_waiting:${bucket}`,
    });
  }
  if (slo.enabled) {
    const since = new Date(now.getTime() - slo.windowMinutes * 60_000);
    const [runs, pStats] = await Promise.all([
      repo.ops.runWindowStats(db, since),
      repo.ops.providerWindowStats(db, since),
    ]);
    const waits = queueCounts.flatMap((q) => (q.oldestWaitingMs === null ? [] : [q.oldestWaitingMs]));
    const statuses = S.evaluateSloStatuses({
      settings: slo,
      finishedRuns: runs.finished,
      successRate: runs.finished > 0 ? runs.succeeded / runs.finished : 0,
      p95LatencyMs: runs.p95LatencyMs,
      latencySamples: runs.latencySamples,
      queueOldestWaitMs: waits.length ? Math.max(...waits) : null,
      queueSamples: waits.length,
      providerRequests: pStats.reduce((n, r) => n + r.requests, 0),
      providerErrors: pStats.reduce((n, r) => n + r.errors, 0),
    });
    const sloBucket = Math.floor(now.getTime() / (slo.windowMinutes * 60_000));
    for (const s of statuses) {
      if (s.ok !== false) continue;
      alerts.push({
        title: `SLO 未达标：${s.label}`,
        body: `目标 ${s.target}，实际 ${s.actual}（样本 ${s.sampleSize}）`,
        link: '/operations?section=observability',
        sourceId: `slo:${s.key}:${sloBucket}`,
      });
    }
  }
  for (const p of await repo.platform.listModelProviders(db)) {
    if (!p.enabled || p.monthlyBudgetUsd === null) continue;
    const [budget, ratio] = [Number(p.monthlyBudgetUsd), Number(p.alertRatio)];
    if (budget <= 0 || p.usage.costUsd < budget * ratio) continue;
    alerts.push({
      title: `模型供应商预算告警：${p.name}`,
      body: `当月成本 $${p.usage.costUsd.toFixed(2)}，达到月预算 $${budget.toFixed(2)} 的 ${Math.round(ratio * 100)}%。`,
      link: '/models',
      sourceId: `provider-budget:${p.id}:${now.toISOString().slice(0, 7)}`,
    });
  }
  await (async () => {
    for (const r of await repo.runs.expireStaleApprovals(db, now)) {
      const target = r.runId ?? r.conversationId ?? undefined;
      await repo.audit.writeAudit(db, logger, {
        actor: 'worker',
        actorKind: 'service',
        action: r.runId === null ? 'openui.tool.approval.expired' : 'agent.run.approval.expired',
        ...(target === undefined ? {} : { target }),
        input: { approvalId: r.id, serverId: r.serverId, toolName: r.toolName },
        status: 'ok',
      });
      if (r.runId === null) continue;
      const sourceId = r.channelId === null ? `approval:${r.runId}:${r.id}` : `channel-approval:${r.id}`;
      await repo.notifications
        .markBySource(db, 'approval', sourceId)
        .catch((err: unknown) => logger.warn({ err, approvalId: r.id }, 'approval notification cleanup failed'));
    }
  })().catch((err) => logger.warn({ err }, 'approval expiry reconcile failed'));
  if (!alerts.length) return;
  const recipients = await repo.governance.listAlertRecipientBusinessIds(db);
  await Promise.all(
    alerts.flatMap((a) =>
      recipients.map((businessId) =>
        repo.notifications.createNotification(db, { businessId, kind: 'ops_alert', ...a }),
      ),
    ),
  );
  logger.info({ failedRuns, failed, waiting, alerts: alerts.length }, 'operations alerts checked');
}

async function runMaintenance(db: Database, logger: Logger, retain: Retention, workspacesDir: string) {
  const startedAt = Date.now();
  const s = await repo.ops.getRetentionSettings(db);
  const eff: Retention = {
    runDays: s?.runDays ?? retain.runDays,
    messageDays: s?.messageDays ?? retain.messageDays,
    agentVersions: s?.agentVersions ?? retain.agentVersions,
  };
  const agentVersionsDeleted = await repo.ops.pruneAgentVersions(db, eff.agentVersions);
  const providerLogsDeleted = await repo.platform.pruneProviderRequestLogs(
    db,
    new Date(Date.now() - eff.runDays * DAY_MS),
  );
  const expiredExternalKeysDeleted = await repo.security.pruneExpiredExternalRequestKeys(db);
  const convs = await db
    .select({ slug: schema.agents.slug, conversationId: schema.conversations.id })
    .from(schema.conversations)
    .innerJoin(schema.agents, eq(schema.agents.id, schema.conversations.agentId));
  const retained = new Set<string>();
  for (const c of convs) for (const id of await outputMessageAnchors({ root: workspacesDir, ...c })) retained.add(id);
  const pruneOpts = { retainedMessageIds: [...retained] };
  const runs = await repo.ops.pruneRuns(db, eff.runDays, pruneOpts);
  const openuiApprovalsDeleted = await repo.ops.pruneOpenUiApprovals(db, eff.runDays);
  const orphanMessagesDeleted = await repo.ops.pruneOrphanMessages(db, eff.messageDays, pruneOpts);
  const prunedChannel = await repo.ops.pruneChannelMessages(db, eff.messageDays);
  let channelInputsCleaned = 0;
  for (const m of prunedChannel) {
    try {
      await removeChannelInputs({ root: workspacesDir, channelId: m.channelId, messageId: m.id });
      channelInputsCleaned += 1;
    } catch (err) {
      logger.warn({ err, channelId: m.channelId, messageId: m.id }, 'channel inputs cleanup failed');
    }
  }
  const summary = {
    ...eff,
    agentVersionsDeleted,
    runsDeleted: runs.runs,
    runMessagesDeleted: runs.messages,
    openuiApprovalsDeleted,
    orphanMessagesDeleted,
    channelMessagesDeleted: prunedChannel.length,
    channelInputsCleaned,
    providerLogsDeleted,
    expiredExternalKeysDeleted,
    durationMs: Date.now() - startedAt,
  };
  await repo.audit.writeAudit(db, logger, {
    actor: 'worker',
    actorKind: 'service',
    action: 'maintenance.pruned',
    target: JSON.stringify(summary),
    status: 'ok',
    durationMs: summary.durationMs,
  });
  logger.info(summary, 'maintenance pruned');
}

export async function startMaintenanceWorker(input: {
  db: Database;
  logger: Logger;
  redisUrl: string;
  retain: Retention;
  workspacesDir: string;
}) {
  await withQueue(
    input.redisUrl,
    S.MAINTENANCE_QUEUE,
    (queue) =>
      Promise.all([
        queue.upsertJobScheduler('daily', { every: DAY_MS }, { name: 'daily' }),
        queue.upsertJobScheduler(
          'ops-alerts',
          { every: OPS_ALERT_MS },
          { name: 'ops-alerts', opts: S.DEFAULT_JOB_RETENTION },
        ),
      ]),
    (err) => logEvent(input.logger, 'queue error', { queue: S.MAINTENANCE_QUEUE }, 'error', { err }),
  );
  const worker = startRedisWorker({
    queue: S.MAINTENANCE_QUEUE,
    redisUrl: input.redisUrl,
    logger: input.logger,
    onFailed: (job, err) => input.logger.error({ jobId: job?.id, err }, 'maintenance job failed'),
    processor: () => (job) =>
      job.name === 'ops-alerts'
        ? runOpsAlerts(input)
        : runMaintenance(input.db, input.logger, input.retain, input.workspacesDir),
  });
  try {
    await worker.waitUntilReady();
  } catch (err) {
    await worker.close().catch(() => undefined);
    throw err;
  }
  return worker;
}

if (process.argv[1] && import.meta.url === Bun.pathToFileURL(process.argv[1]).href) {
  const cfg = loadConfig();
  const { db, client } = createDb(cfg.DATABASE_URL, { max: cfg.DB_POOL_MAX });
  try {
    await runMaintenance(
      db,
      createWorkerLogger(cfg),
      {
        runDays: cfg.RETAIN_RUN_DAYS,
        messageDays: cfg.RETAIN_MESSAGE_DAYS,
        agentVersions: cfg.RETAIN_AGENT_VERSIONS,
      },
      cfg.WORKSPACES_DIR,
    );
  } finally {
    await client.close();
  }
}
