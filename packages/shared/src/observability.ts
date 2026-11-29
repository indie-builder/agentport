import { z } from 'zod';
import { int, posInt } from './schema-helpers.js';

export const sloSettingsSchema = z.object({
  enabled: z.boolean(),
  windowMinutes: int.min(5).max(1440),
  runSuccessTarget: z.number().min(0).max(1),
  runP95LatencyMs: posInt,
  queueOldestWaitMs: posInt,
  providerErrorRateTarget: z.number().min(0).max(1),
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

export const queueSnapshotSchema = z.object({
  name: z.string(),
  waiting: int,
  active: int,
  completed: int,
  failed: int,
  delayed: int,
  oldestWaitingMs: int.nullable(),
});
export type QueueSnapshot = z.infer<typeof queueSnapshotSchema>;

export const providerMetricSchema = z.object({
  providerId: z.string(),
  name: z.string(),
  enabled: z.boolean(),
  priority: int,
  requests: int,
  errors: int,
  errorRate: z.number(),
  costUsd: z.number(),
  lastError: z.string().nullable(),
  lastErrorAt: z.string().nullable(),
});
export type ProviderMetric = z.infer<typeof providerMetricSchema>;

export const sloStatusSchema = z.object({
  key: z.enum(['run_success', 'run_p95_latency', 'queue_oldest_wait', 'provider_error_rate']),
  label: z.string(),
  target: z.number(),
  actual: z.number().nullable(),
  ok: z.boolean().nullable(),
  sampleSize: int,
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
  const { settings } = input;
  const runActual = input.finishedRuns > 0 ? input.successRate : null;
  const providerActual =
    input.providerRequests > 0 ? input.providerErrors / input.providerRequests : null;
  const check = (
    key: SloStatus['key'],
    label: string,
    target: number,
    actual: number | null,
    sampleSize: number,
    minTarget = false,
  ): SloStatus => ({
    key,
    label,
    target,
    actual,
    ok: actual === null ? null : minTarget ? actual >= target : actual <= target,
    sampleSize,
  });
  return [
    check(
      'run_success',
      '运行成功率',
      settings.runSuccessTarget,
      runActual,
      input.finishedRuns,
      true,
    ),
    check(
      'run_p95_latency',
      '运行 P95 延迟',
      settings.runP95LatencyMs,
      input.p95LatencyMs,
      input.latencySamples,
    ),
    check(
      'queue_oldest_wait',
      '队列最长等待',
      settings.queueOldestWaitMs,
      input.queueOldestWaitMs,
      input.queueSamples,
    ),
    check(
      'provider_error_rate',
      '模型供应商错误率',
      settings.providerErrorRateTarget,
      providerActual,
      input.providerRequests,
    ),
  ];
}

export const observabilitySnapshotSchema = z.object({
  window: z.object({ minutes: int, since: z.string() }),
  sloWindowMinutes: int,
  sloEnabled: z.boolean(),
  generatedAt: z.string(),
  runs: z.object({
    total: int,
    finished: int,
    succeeded: int,
    failed: int,
    timeout: int,
    cancelled: int,
    running: int,
    successRate: z.number(),
    errorRate: z.number(),
    p50LatencyMs: z.number().nullable(),
    p95LatencyMs: z.number().nullable(),
    p99LatencyMs: z.number().nullable(),
    costUsd: z.number(),
    inputTokens: z.number(),
    outputTokens: z.number(),
  }),
  queues: z.array(queueSnapshotSchema),
  providers: z.array(providerMetricSchema),
  slo: z.array(sloStatusSchema),
  alerts: z.object({ openViolations: int, pendingApprovals: int, recentOpsAlerts: int }),
});
export type ObservabilitySnapshot = z.infer<typeof observabilitySnapshotSchema>;
