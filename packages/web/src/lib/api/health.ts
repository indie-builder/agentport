import type { HealthMetrics } from '@agentport/shared';

export type { HealthMetrics };
export interface HealthLive {
  status: string;
}
export interface HealthReady {
  status: 'ok' | 'degraded';
  db: 'ok' | 'error';
  redis: 'ok' | 'error';
}
export interface HealthProbe<T> {
  reachable: boolean;
  httpStatus: number | null;
  body: T | null;
  error: string | null;
}

async function probeHealth<T>(path: string): Promise<HealthProbe<T>> {
  try {
    const res = await fetch(path, { credentials: 'include' });
    return {
      reachable: true,
      httpStatus: res.status,
      body: (await res.json().catch(() => null)) as T | null,
      error: null,
    };
  } catch {
    return {
      reachable: false,
      httpStatus: null,
      body: null,
      error: '连不上 API 服务：进程未启动、端口未发布，或被反向代理拦截。',
    };
  }
}

export default {
  healthMetrics: async () => {
    const probe = await probeHealth<HealthMetrics>('/health/metrics');
    return probe.reachable && probe.httpStatus === 200 ? probe.body : null;
  },
  healthLive: () => probeHealth<HealthLive>('/health/live'),
  healthReady: () => probeHealth<HealthReady>('/health/ready'),
};
