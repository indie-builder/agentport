import { z } from 'zod';
import * as h from './schema-helpers.js';

const { cursorQuerySchema, DEFAULT_JOB_RETENTION, runErrorKindSchema, runStatusSchema } = h;

const { obj: o, str: s, bool: b, num: n, int: i, reqStr: rs, nullStr: ns, optStr: os } = h;
const { arr: a, en, lit, nonNegInt: nn, posInt: pi, sf, nsf, nf, intf, nnf } = h;

export const MAINTENANCE_QUEUE = 'maintenance';
export const SCHEDULE_TRIGGERS_QUEUE = 'schedule-triggers';
export const auditActorKindSchema = en(['user', 'service', 'anonymous', 'agent']);
export type AuditActorKind = z.infer<typeof auditActorKindSchema>;
export const auditStatusSchema = en(['ok', 'error', 'denied']);
export type AuditStatus = z.infer<typeof auditStatusSchema>;
export const scheduleMissedPolicySchema = en(['skip', 'run_once']);
export type ScheduleMissedPolicy = z.infer<typeof scheduleMissedPolicySchema>;
export const runTriggerSchema = en(['chat', 'mcp', 'schedule', 'event', 'review', 'channel']);
export type RunTrigger = z.infer<typeof runTriggerSchema>;

export const cronSchema = s
  .trim()
  .refine((v) => v.split(/\s+/).length === 5, 'cron 需要 5 段：分 时 日 月 周');
const ianaTimeZones = new Set(Intl.supportedValuesOf('timeZone'));
export const scheduleTimezoneSchema = s
  .trim()
  .min(1, '无效的时区')
  .refine((tz) => tz === 'UTC' || ianaTimeZones.has(tz), '无效的时区');
export const DEFAULT_TIMEZONE = 'Asia/Shanghai';

export const scheduleInputSchema = o({
  agentId: rs,
  name: rs.max(120),
  cron: cronSchema,
  timezone: scheduleTimezoneSchema.default(DEFAULT_TIMEZONE),
  missedPolicy: scheduleMissedPolicySchema.default('skip'),
  prompt: rs.max(8000),
  enabled: b.default(true),
});
export type ScheduleInput = z.infer<typeof scheduleInputSchema>;
export const scheduleSchema = o({
  ...h.entityMeta,
  ...sf('agentId name cron timezone description prompt'),
  ...nsf('agentName lastRunAt nextDueAt'),
  missedPolicy: scheduleMissedPolicySchema,
  enabled: b,
});
export type Schedule = z.infer<typeof scheduleSchema>;
export const schedulePatchSchema = h
  .patchSchema(scheduleInputSchema.omit({ agentId: true }))
  .extend({ expectedUpdatedAt: os });
export type SchedulePatch = z.infer<typeof schedulePatchSchema>;
export const scheduleRunSchema = o({
  ...sf('id createdAt'),
  ...nsf('startedAt endedAt error costUsd'),
  status: runStatusSchema,
  latencyMs: h.nullNum,
  errorKind: runErrorKindSchema.nullable(),
});
export type ScheduleRun = z.infer<typeof scheduleRunSchema>;
export const scheduleTriggerJobSchema = o({
  scheduleId: rs,
  runId: os,
  conversationId: os,
  messageId: os,
  triggerAt: i.optional(),
});
export type ScheduleTriggerJob = z.infer<typeof scheduleTriggerJobSchema>;

export const scheduleTriggerArgs = (scheduleId: string, cron: string, timezone: string) =>
  [
    scheduleId,
    { pattern: cron, tz: timezone },
    {
      name: 'trigger' as const,
      data: { scheduleId },
      opts: {
        attempts: 3,
        backoff: { type: 'exponential' as const, delay: 5_000 },
        ...DEFAULT_JOB_RETENTION,
      },
    },
  ] as const;

export function describeScheduleCron(cron: string) {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return '自定义计划';
  const [minute = '', hour = '', day = '', month = '', weekday = ''] = parts;
  if (month !== '*') return '自定义计划';
  if (hour === '*' && day === '*' && weekday === '*') {
    const interval = /^\*\/([1-9]\d*)$/.exec(minute);
    if (interval && Number(interval[1]) <= 59) return `每 ${Number(interval[1])} 分钟`;
    if (/^\d+$/.test(minute) && Number(minute) <= 59) return `每小时第 ${Number(minute)} 分`;
  }
  if (!/^\d+$/.test(minute) || Number(minute) > 59 || !/^\d+$/.test(hour) || Number(hour) > 23)
    return '自定义计划';
  const time = `${String(Number(hour)).padStart(2, '0')}:${String(Number(minute)).padStart(2, '0')}`;
  if (day === '*' && weekday === '*') return `每天 ${time}`;
  if (day === '*' && /^[0-7](,[0-7])*$/.test(weekday)) {
    const names = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    return `每${weekday
      .split(',')
      .map((v) => names[Number(v) % 7])
      .join('、')} ${time}`;
  }
  return weekday === '*' && /^\d+$/.test(day) && Number(day) >= 1 && Number(day) <= 31
    ? `每月 ${Number(day)} 日 ${time}`
    : '自定义计划';
}

export const memoryFileSchema = o({ name: s, size: n, updatedAt: ns });
export type MemoryFile = z.infer<typeof memoryFileSchema>;
export const memoryFileListSchema = o({ files: a(memoryFileSchema), initialized: b });
export type MemoryFileList = z.infer<typeof memoryFileListSchema>;
export const memoryFileContentSchema = o({ name: s, content: s, updatedAt: ns });
export type MemoryFileContent = z.infer<typeof memoryFileContentSchema>;

export const attentionItemSchema = z.discriminatedUnion('kind', [
  o({
    kind: lit('approval'),
    ...sf('runId agentId serverId toolName createdAt'),
    ...nsf('agentName expiresAt'),
  }),
  o({ kind: lit('failed_run'), ...sf('runId agentId'), ...nsf('agentName error endedAt') }),
]);
export const attentionSchema = o({
  approvals: a(attentionItemSchema),
  failedRuns: a(attentionItemSchema),
  total: n,
});
export type Attention = z.infer<typeof attentionSchema>;

const DAY_MS = 86_400_000;
export const utcWindowStart = (days: number, now = new Date()) =>
  new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - (days - 1) * DAY_MS,
  );
export const utcMonthStart = (now = new Date()) =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

export const RETENTION_DEFAULTS = { runDays: 90, messageDays: 30, agentVersions: 50 } as const;
export const ALERT_DEFAULTS = {
  runFailures: { enabled: true, threshold: 5, windowMinutes: 30 },
  queueFailed: { enabled: true, threshold: 1 },
  queueWaiting: { enabled: true, threshold: 100 },
} as const;
export const retentionSettingsSchema = o({
  ...nnf('runDays messageDays agentVersions'),
  ...nsf('updatedAt updatedBy'),
});
export const retentionUpdateSchema = o({
  runDays: pi.max(3650).optional(),
  messageDays: pi.max(3650).optional(),
  agentVersions: pi.max(1000).optional(),
});
export type RetentionSettings = z.infer<typeof retentionSettingsSchema>;
export type RetentionUpdate = z.infer<typeof retentionUpdateSchema>;

export const agentStatsSchema = o({
  agentId: s,
  ...nf('runCount running failed succeeded totalCost totalTokens errorRate'),
  ...h.nmf('latencyP50 latencyP99'),
  lastRunStartTime: ns,
  daily: a(o({ day: s, runs: n, cost: n })),
});
export const queueCountsSchema = o({
  ...intf('waiting active completed failed delayed'),
  oldestWaitingMs: i.nullable(),
});
export type QueueCounts = z.infer<typeof queueCountsSchema>;
export const healthMetricsSchema = o({
  process: o({ uptimeSeconds: n, memoryRssBytes: n, bunVersion: s }),
  queue: queueCountsSchema.nullable(),
  knowledgeQueue: queueCountsSchema.nullable(),
  db: o({ connected: b, pingMs: h.nullNum, maxConnections: i.nullable() }),
  redis: o({ pingMs: n }).nullable(),
});
export type HealthMetrics = z.infer<typeof healthMetricsSchema>;

export const sloSettingsSchema = o({
  enabled: b,
  windowMinutes: i.min(5).max(1440),
  runSuccessTarget: n.min(0).max(1),
  runP95LatencyMs: pi,
  queueOldestWaitMs: pi,
  providerErrorRateTarget: n.min(0).max(1),
});
export type SloSettings = z.infer<typeof sloSettingsSchema>;
export const SLO_DEFAULTS = {
  enabled: true,
  windowMinutes: 60,
  runSuccessTarget: 0.95,
  runP95LatencyMs: 120_000,
  queueOldestWaitMs: 60_000,
  providerErrorRateTarget: 0.05,
} as const satisfies SloSettings;
export const queueSnapshotSchema = queueCountsSchema.extend({ name: s });
export type QueueSnapshot = z.infer<typeof queueSnapshotSchema>;
export const providerMetricSchema = o({
  ...sf('providerId name'),
  enabled: b,
  ...intf('priority requests errors'),
  ...nf('errorRate costUsd'),
  ...nsf('lastError lastErrorAt'),
});
export type ProviderMetric = z.infer<typeof providerMetricSchema>;
export const sloStatusSchema = o({
  key: en(['run_success', 'run_p95_latency', 'queue_oldest_wait', 'provider_error_rate']),
  label: s,
  target: n,
  actual: h.nullNum,
  ok: b.nullable(),
  sampleSize: i,
});
export type SloStatus = z.infer<typeof sloStatusSchema>;

export function evaluateSloStatuses(input: {
  settings: SloSettings;
  finishedRuns: number;
  successRate: number;
  p95LatencyMs: number | null;
  latencySamples: number;
  queueOldestWaitMs: number | null;
  queueSamples: number;
  providerRequests: number;
  providerErrors: number;
}): SloStatus[] {
  const st = input.settings;
  const row = (
    key: SloStatus['key'],
    label: string,
    target: number,
    actual: number | null,
    sampleSize: number,
    min = false,
  ): SloStatus => ({
    key,
    label,
    target,
    actual,
    ok: actual === null ? null : min ? actual >= target : actual <= target,
    sampleSize,
  });
  return [
    row(
      'run_success',
      '运行成功率',
      st.runSuccessTarget,
      input.finishedRuns > 0 ? input.successRate : null,
      input.finishedRuns,
      true,
    ),
    row(
      'run_p95_latency',
      '运行 P95 延迟',
      st.runP95LatencyMs,
      input.p95LatencyMs,
      input.latencySamples,
    ),
    row(
      'queue_oldest_wait',
      '队列最长等待',
      st.queueOldestWaitMs,
      input.queueOldestWaitMs,
      input.queueSamples,
    ),
    row(
      'provider_error_rate',
      '模型供应商错误率',
      st.providerErrorRateTarget,
      input.providerRequests > 0 ? input.providerErrors / input.providerRequests : null,
      input.providerRequests,
    ),
  ];
}

export const observabilitySnapshotSchema = o({
  window: o({ minutes: i, since: s }),
  sloWindowMinutes: i,
  sloEnabled: b,
  generatedAt: s,
  runs: o({
    ...intf('total finished succeeded failed timeout cancelled running'),
    ...nf('successRate errorRate costUsd inputTokens outputTokens'),
    ...h.nmf('p50LatencyMs p95LatencyMs p99LatencyMs'),
  }),
  queues: a(queueSnapshotSchema),
  providers: a(providerMetricSchema),
  slo: a(sloStatusSchema),
  alerts: o(intf('openViolations pendingApprovals recentOpsAlerts')),
});
export type ObservabilitySnapshot = z.infer<typeof observabilitySnapshotSchema>;

const notifA = ['approval', 'question', 'run_failed', 'schedule_failed'] as const;
const notifB = ['budget_alert', 'ops_alert', 'policy_approval', 'policy_violation'] as const;
export const notificationKindSchema = en([...notifA, ...notifB]);
export type NotificationKind = z.infer<typeof notificationKindSchema>;
export const notificationSchema = o({
  ...sf('id title body link'),
  kind: notificationKindSchema,
  readAt: h.isoTimestamp.nullable(),
  createdAt: h.isoTimestamp,
});
export type Notification = z.infer<typeof notificationSchema>;
export const notificationListQuerySchema = cursorQuerySchema({ default: 30 }).extend({
  unreadOnly: h.boolQuery('false'),
});
export const notificationListSchema = o({
  items: a(notificationSchema),
  nextCursor: ns,
  unreadCount: nn,
});
export type NotificationList = z.infer<typeof notificationListSchema>;
export const notificationUnreadCountSchema = o({ unreadCount: nn });
export type NotificationUnreadCount = z.infer<typeof notificationUnreadCountSchema>;
