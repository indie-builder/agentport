import { outputMessageAnchors, removeChannelInputs } from '@agentport/core';
import { logEvent, type Logger } from '@agentport/core/logger';
import { createDb, type Database, repo, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import { Queue } from 'bullmq';
import { asc, eq, gt } from 'drizzle-orm';

import { createWorkerLogger, loadConfig } from './config.js';
import { getSharedQueueConnection, startRedisWorker, withQueue } from './queue-worker.js';

const [DAY_MS, OPS_ALERT_MS, CONV_BATCH_SIZE] = [86_400_000, 300_000, 500];
type Retention = { runDays: number; messageDays: number; agentVersions: number };

async function runOpsAlerts({ db, logger: log, redisUrl }: { db: Database; logger: Logger; redisUrl: string }) {
  const now = new Date();
  const [G, O, P] = [repo.governance, repo.ops, repo.platform];
  const [st, slo] = await Promise.all([G.getAlertSettings(db), G.getSloSettings(db)]);
  const failedRuns = st.runFailures.enabled
    ? await G.countRecentFailedRuns(db, new Date(now.getTime() - st.runFailures.windowMinutes * 60_000))
    : 0;
  let qCounts: Array<{ name: string; failed: number; waiting: number; oldestWaitingMs: number | null }> = [];
  if (st.queueFailed.enabled || st.queueWaiting.enabled || slo.enabled) {
    const connection = getSharedQueueConnection(redisUrl);
    const queues = S.QUEUE_REGISTRY.map(({ name }) => {
      const q = new Queue(name, { connection });
      q.on('error', (err) => logEvent(log, 'queue error', { queue: name }, 'error', { err }));
      return q;
    });
    try {
      await Promise.all(queues.map((q) => q.waitUntilReady()));
      qCounts = await Promise.all(
        queues.map(async (q) => {
          const [c, [old]] = await Promise.all([
            q.getJobCounts('failed', 'waiting').catch(() => null),
            q.getWaiting(0, 0).catch(() => []),
          ]);
          return {
            name: q.name,
            failed: c?.failed ?? 0,
            waiting: c?.waiting ?? 0,
            oldestWaitingMs: old ? Math.max(0, now.getTime() - old.timestamp) : null,
          };
        }),
      );
    } catch (err) {
      log.error({ err }, 'ops alert queue counts failed');
    } finally {
      await Promise.allSettled(queues.map((q) => q.close()));
    }
  }

  const [failed, waiting] = [qCounts.reduce((n, q) => n + q.failed, 0), qCounts.reduce((n, q) => n + q.waiting, 0)];
  const bucket = Math.floor(now.getTime() / OPS_ALERT_MS);
  const fmt = (k: 'failed' | 'waiting') =>
    qCounts
      .filter((q) => q[k] > 0)
      .map((q) => `${q.name}: ${q[k]}`)
      .join('；');
  const alerts: Array<{ title: string; body: string; link: string; sourceId: string }> = [];
  const push = (title: string, body: string, sourceId: string, link = '/operations') =>
    alerts.push({ title, body, link, sourceId });

  if (st.runFailures.enabled && failedRuns >= st.runFailures.threshold) {
    push(
      '运行失败告警',
      `最近 ${st.runFailures.windowMinutes} 分钟有 ${failedRuns} 次运行失败，达到 ${st.runFailures.threshold} 次阈值`,
      `ops-alert:run_failures:${bucket}`,
    );
  }
  if (st.queueFailed.enabled && failed >= st.queueFailed.threshold) {
    push(
      '队列失败告警',
      `队列共有 ${failed} 个失败任务，达到 ${st.queueFailed.threshold} 个阈值。${fmt('failed')}`,
      `ops-alert:queue_failed:${bucket}`,
    );
  }
  if (st.queueWaiting.enabled && waiting >= st.queueWaiting.threshold) {
    push(
      '队列积压告警',
      `队列共有 ${waiting} 个等待任务，达到 ${st.queueWaiting.threshold} 个阈值。${fmt('waiting')}`,
      `ops-alert:queue_waiting:${bucket}`,
    );
  }
  if (slo.enabled) {
    const since = new Date(now.getTime() - slo.windowMinutes * 60_000);
    const [runs, ps] = await Promise.all([O.runWindowStats(db, since), O.providerWindowStats(db, since)]);
    const waits = qCounts.flatMap((q) => (q.oldestWaitingMs === null ? [] : [q.oldestWaitingMs]));
    const sloBucket = Math.floor(now.getTime() / (slo.windowMinutes * 60_000));
    const statuses = S.evaluateSloStatuses({
      settings: slo,
      finishedRuns: runs.finished,
      successRate: runs.finished > 0 ? runs.succeeded / runs.finished : 0,
      p95LatencyMs: runs.p95LatencyMs,
      latencySamples: runs.latencySamples,
      queueOldestWaitMs: waits.length ? Math.max(...waits) : null,
      queueSamples: waits.length,
      providerRequests: ps.reduce((n, r) => n + r.requests, 0),
      providerErrors: ps.reduce((n, r) => n + r.errors, 0),
    });
    for (const s of statuses) {
      if (s.ok === false) {
        push(
          `SLO 未达标：${s.label}`,
          `目标 ${s.target}，实际 ${s.actual}（样本 ${s.sampleSize}）`,
          `slo:${s.key}:${sloBucket}`,
          '/operations?section=observability',
        );
      }
    }
  }
  for (const p of await P.listModelProviders(db)) {
    if (!p.enabled || p.monthlyBudgetUsd === null) continue;
    const [budget, ratio] = [Number(p.monthlyBudgetUsd), Number(p.alertRatio)];
    if (budget > 0 && p.usage.costUsd >= budget * ratio) {
      push(
        `模型供应商预算告警：${p.name}`,
        `当月成本 $${p.usage.costUsd.toFixed(2)}，达到月预算 $${budget.toFixed(2)} 的 ${Math.round(ratio * 100)}%。`,
        `provider-budget:${p.id}:${now.toISOString().slice(0, 7)}`,
        '/models',
      );
    }
  }
  try {
    for (const r of await repo.runs.expireStaleApprovals(db, now)) {
      const target = r.runId ?? r.conversationId ?? undefined;
      await repo.audit.writeAudit(db, log, {
        actor: 'worker',
        actorKind: 'service',
        action: r.runId === null ? 'openui.tool.approval.expired' : 'agent.run.approval.expired',
        ...(target === undefined ? {} : { target }),
        input: { approvalId: r.id, serverId: r.serverId, toolName: r.toolName },
        status: 'ok',
      });
      if (r.runId === null) continue;
      const src = r.channelId === null ? `approval:${r.runId}:${r.id}` : `channel-approval:${r.id}`;
      await repo.notifications
        .markBySource(db, 'approval', src)
        .catch((err: unknown) => log.warn({ err, approvalId: r.id }, 'approval notification cleanup failed'));
    }
  } catch (err) {
    log.warn({ err }, 'approval expiry reconcile failed');
  }
  if (!alerts.length) return;
  const recipients = await G.listAlertRecipientBusinessIds(db);
  await Promise.all(
    alerts.flatMap((a) =>
      recipients.map((businessId) =>
        repo.notifications.createNotification(db, { businessId, kind: 'ops_alert', ...a }),
      ),
    ),
  );
  log.info({ failedRuns, failed, waiting, alerts: alerts.length }, 'operations alerts checked');
}

async function collectRetainedMessageIds(db: Database, workspacesDir: string): Promise<string[]> {
  const retained = new Set<string>();
  let lastId: string | undefined;
  for (;;) {
    const base = db
      .select({ slug: schema.agents.slug, conversationId: schema.conversations.id })
      .from(schema.conversations)
      .innerJoin(schema.agents, eq(schema.agents.id, schema.conversations.agentId));
    const batch = await (lastId === undefined ? base : base.where(gt(schema.conversations.id, lastId)))
      .orderBy(asc(schema.conversations.id))
      .limit(CONV_BATCH_SIZE);
    if (!batch.length) break;
    for (const c of batch) {
      for (const id of await outputMessageAnchors({ root: workspacesDir, ...c })) retained.add(id);
    }
    if (batch.length < CONV_BATCH_SIZE) break;
    lastId = batch.at(-1)?.conversationId;
  }
  return [...retained];
}

async function runMaintenance(db: Database, log: Logger, retain: Retention, workspacesDir: string) {
  const [startedAt, O] = [Date.now(), repo.ops];
  const s = await O.getRetentionSettings(db);
  const eff: Retention = {
    runDays: s?.runDays ?? retain.runDays,
    messageDays: s?.messageDays ?? retain.messageDays,
    agentVersions: s?.agentVersions ?? retain.agentVersions,
  };
  const [agentVersionsDeleted, providerLogsDeleted, expiredExternalKeysDeleted, retainedMessageIds] = await Promise.all(
    [
      O.pruneAgentVersions(db, eff.agentVersions),
      repo.platform.pruneProviderRequestLogs(db, new Date(Date.now() - eff.runDays * DAY_MS)),
      repo.security.pruneExpiredExternalRequestKeys(db),
      collectRetainedMessageIds(db, workspacesDir),
    ],
  );
  const pruneOpts = { retainedMessageIds };
  const runs = await O.pruneRuns(db, eff.runDays, pruneOpts);
  const [openuiApprovalsDeleted, orphanMessagesDeleted, prunedChannel] = await Promise.all([
    O.pruneOpenUiApprovals(db, eff.runDays),
    O.pruneOrphanMessages(db, eff.messageDays, pruneOpts),
    O.pruneChannelMessages(db, eff.messageDays),
  ]);
  let channelInputsCleaned = 0;
  for (const m of prunedChannel) {
    try {
      await removeChannelInputs({ root: workspacesDir, channelId: m.channelId, messageId: m.id });
      channelInputsCleaned += 1;
    } catch (err) {
      log.warn({ err, channelId: m.channelId, messageId: m.id }, 'channel inputs cleanup failed');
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
  await repo.audit.writeAudit(db, log, {
    actor: 'worker',
    actorKind: 'service',
    action: 'maintenance.pruned',
    target: JSON.stringify(summary),
    status: 'ok',
    durationMs: summary.durationMs,
  });
  log.info(summary, 'maintenance pruned');
}

export async function startMaintenanceWorker(i: {
  db: Database;
  logger: Logger;
  redisUrl: string;
  retain: Retention;
  workspacesDir: string;
}) {
  await withQueue(
    i.redisUrl,
    S.MAINTENANCE_QUEUE,
    (q) =>
      Promise.all([
        q.upsertJobScheduler('daily', { every: DAY_MS }, { name: 'daily', opts: S.SHORT_JOB_RETENTION }),
        q.upsertJobScheduler(
          'ops-alerts',
          { every: OPS_ALERT_MS },
          { name: 'ops-alerts', opts: S.DEFAULT_JOB_RETENTION },
        ),
      ]),
    (err) => logEvent(i.logger, 'queue error', { queue: S.MAINTENANCE_QUEUE }, 'error', { err }),
  );
  const worker = startRedisWorker({
    queue: S.MAINTENANCE_QUEUE,
    redisUrl: i.redisUrl,
    logger: i.logger,
    onFailed: (job, err) => i.logger.error({ jobId: job?.id, err }, 'maintenance job failed'),
    processor: () => (job) =>
      job.name === 'ops-alerts' ? runOpsAlerts(i) : runMaintenance(i.db, i.logger, i.retain, i.workspacesDir),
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
  const c = loadConfig();
  const { db, client } = createDb(c.DATABASE_URL, { max: c.DB_POOL_MAX });
  try {
    await runMaintenance(
      db,
      createWorkerLogger(c),
      { runDays: c.RETAIN_RUN_DAYS, messageDays: c.RETAIN_MESSAGE_DAYS, agentVersions: c.RETAIN_AGENT_VERSIONS },
      c.WORKSPACES_DIR,
    );
  } finally {
    await client.close();
  }
}
