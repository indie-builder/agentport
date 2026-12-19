import type * as S from '@agentport/shared';

export const FAILOVER_WINDOW_MINUTES = 15;
export const FAILOVER_OPEN_FAILURE_THRESHOLD = 3;
export const FAILOVER_COOLDOWN_MS = 5 * 60_000;

export interface ProviderFailoverComputeInput {
  providerId: string;
  name: string;
  enabled: boolean;
  priority: number;
  lastError: string | null;
  lastErrorAt: Date | null;
  lastSuccessAt: Date | null;
  recentRequests: number;
  recentErrors: number;
  consecutiveFailures: number;
  now: Date;
}

export function computeProviderFailoverItem(input: ProviderFailoverComputeInput): S.ModelProviderFailoverItem {
  const errorRate = input.recentRequests > 0 ? Number((input.recentErrors / input.recentRequests).toFixed(4)) : 0;
  let state: S.ModelProviderFailoverState = 'closed';
  let cooldownUntil: string | null = null;

  if (input.enabled) {
    const lastErrMs = input.lastErrorAt?.getTime() ?? null;
    const nowMs = input.now.getTime();
    if (input.consecutiveFailures >= FAILOVER_OPEN_FAILURE_THRESHOLD) {
      if (lastErrMs !== null && nowMs - lastErrMs < FAILOVER_COOLDOWN_MS) {
        state = 'open';
        cooldownUntil = new Date(lastErrMs + FAILOVER_COOLDOWN_MS).toISOString();
      } else {
        state = 'half_open';
      }
    } else if (input.recentRequests >= 5 && errorRate >= 0.5) {
      state = 'half_open';
    }
  }

  return {
    providerId: input.providerId,
    name: input.name,
    enabled: input.enabled,
    priority: input.priority,
    state,
    consecutiveFailures: input.consecutiveFailures,
    recentRequests: input.recentRequests,
    recentErrors: input.recentErrors,
    errorRate,
    lastError: input.lastError,
    lastErrorAt: input.lastErrorAt?.toISOString() ?? null,
    lastSuccessAt: input.lastSuccessAt?.toISOString() ?? null,
    cooldownUntil,
  };
}

export function countConsecutiveFailures(
  latestLogsDesc: ReadonlyArray<{ statusCode: number | null; errorKind: string | null }>,
): number {
  let count = 0;
  for (const log of latestLogsDesc) {
    const ok = log.errorKind === null && log.statusCode !== null && log.statusCode >= 200 && log.statusCode < 300;
    if (ok) break;
    count += 1;
  }
  return count;
}
