import type { RunTrigger } from '@agentport/shared';
import type { AuditStatus, EvalComparison, EvalRunStatus, RunStatus } from './api.js';

const BASE_TIME: Intl.DateTimeFormatOptions = {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
};

const dateFormatter = new Intl.DateTimeFormat('zh-CN', BASE_TIME);
const utcDateTimeFormatter = new Intl.DateTimeFormat('zh-CN', { ...BASE_TIME, timeZone: 'UTC' });
const badgeTimeFormatter = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  timeZoneName: 'short',
});
const dateOnlyFormatter = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
const tokenCountFormatter = new Intl.NumberFormat('zh-CN');

function parseDate(value: string | null | undefined): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

const formatWith = (
  value: string | null | undefined,
  formatter: Intl.DateTimeFormat,
  fallback = '—',
) => {
  const date = parseDate(value);
  return date ? formatter.format(date) : fallback;
};

export const formatDateTime = (value: string | null | undefined) =>
  formatWith(value, dateFormatter);
export const formatLastUsed = (value: string | null | undefined): string | null => {
  const date = parseDate(value);
  return date ? dateFormatter.format(date) : null;
};
export const formatUtcDateTime = (value: string | null | undefined) =>
  formatWith(value, utcDateTimeFormatter);
export const formatDate = (value: string | null | undefined) =>
  formatWith(value, dateOnlyFormatter);

export function badgeCreatedAt(value: string | undefined): { label: string; iso: string | null } {
  const date = parseDate(value);
  return date && value
    ? { label: badgeTimeFormatter.format(date), iso: value }
    : { label: '未记录', iso: null };
}

export function formatZonedDateTime(value: string | null | undefined, timeZone: string): string {
  const date = parseDate(value);
  return date ? new Intl.DateTimeFormat('zh-CN', { ...BASE_TIME, timeZone }).format(date) : '—';
}

const RELATIVE_UNITS = [
  [86_400, '天前'],
  [3_600, '小时前'],
  [60, '分钟前'],
] as const;

export function formatRelative(value: string | null | undefined): string {
  const date = parseDate(value);
  if (!date) return '—';
  const seconds = Math.round((Date.now() - date.getTime()) / 1000);
  if (seconds >= 604_800) return dateFormatter.format(date);
  const match = RELATIVE_UNITS.find(([size]) => seconds >= size);
  return match ? `${Math.floor(seconds / match[0])} ${match[1]}` : '刚刚';
}

export const formatTokenCount = (value: number): string => tokenCountFormatter.format(value);

export function formatTimestamp(ms: number, withHours: boolean): string {
  const pad = (value: number, size = 2) => String(value).padStart(size, '0');
  const tail = `${pad(Math.floor((ms % 3_600_000) / 60_000))}:${pad(Math.floor((ms % 60_000) / 1000))}.${pad(ms % 1000, 3)}`;
  return withHours ? `${pad(Math.floor(ms / 3_600_000))}:${tail}` : tail;
}

export function formatUptime(seconds: number): string {
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  if (days > 0) return `${days} 天 ${hours} 小时`;
  if (hours > 0) return `${hours} 小时 ${minutes} 分`;
  return `${minutes} 分 ${seconds % 60} 秒`;
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
}

export function formatPercent(ratio: number | null | undefined): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return '—';
  return `${(ratio * 100).toFixed(ratio === 0 ? 0 : 1)}%`;
}

const scaleUnits = (
  value: number,
  units: readonly (readonly [number, string, number])[],
  fallback: string,
) => {
  const match = units.find(([limit]) => value >= limit);
  return match ? `${(value / match[0]).toFixed(match[2])}${match[1]}` : fallback;
};

export function formatTokens(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return scaleUnits(
    value,
    [
      [1_000_000, 'M', 1],
      [1000, 'k', 1],
    ],
    String(value),
  );
}

export function formatCost(value: number | string | null | undefined): string {
  if (value === null || value === undefined || value === '') return '—';
  const number = typeof value === 'string' ? Number(value) : value;
  if (!Number.isFinite(number)) return '—';
  return number === 0 ? '$0' : `$${number.toFixed(4)}`;
}

export const formatBytes = (bytes: number): string =>
  scaleUnits(
    bytes,
    [
      [1024 * 1024, ' MB', 0],
      [1024, ' KB', 0],
    ],
    `${bytes} B`,
  );

export const runStatusLabel: Record<RunStatus, string> = {
  queued: '排队中',
  running: '运行中',
  succeeded: '成功',
  failed: '失败',
  cancelled: '已取消',
  timeout: '超时',
};

export const runTriggerLabel: Record<RunTrigger, string> = {
  chat: '对话',
  mcp: '连接器',
  schedule: '定时任务',
  event: '事件',
  review: '记忆提案',
  channel: '频道',
};

export const timeRangeOptions = [
  { value: 'all', label: '全部时间' },
  { value: '7', label: '近 7 天' },
  { value: '30', label: '近 30 天' },
  { value: '90', label: '近 90 天' },
] as const;

export function runtimeEnvironmentOptions(
  environments: readonly { id: string; name: string; isDefault: boolean }[],
): { value: string; label: string }[] {
  const def = environments.find((env) => env.isDefault);
  return [
    { value: 'default', label: def?.name ?? '平台默认环境' },
    ...environments
      .filter((env) => !env.isDefault)
      .map((env) => ({ value: env.id, label: env.name })),
  ];
}

export const runStatusVariant = {
  queued: 'default',
  running: 'brand',
  succeeded: 'success',
  failed: 'danger',
  cancelled: 'outline',
  timeout: 'danger',
} as const satisfies Record<
  RunStatus,
  'default' | 'warn' | 'brand' | 'success' | 'danger' | 'outline'
>;

export function shortId(id: string): string {
  const underscore = id.indexOf('_');
  const body = underscore > 0 ? id.slice(underscore + 1) : id;
  return body.length > 8 ? body.slice(-8) : body;
}

export const evalStatusLabel: Record<EvalRunStatus, string> = {
  running: '运行中',
  succeeded: '全部通过',
  failed: '有失败',
  cancelled: '已取消',
};

export const evalStatusVariant = {
  running: 'brand',
  succeeded: 'success',
  failed: 'danger',
  cancelled: 'outline',
} as const satisfies Record<EvalRunStatus, 'brand' | 'success' | 'danger' | 'outline'>;

type EvalComparisonStatus = EvalComparison['rows'][number]['status'];

export const evalComparisonStatusLabel: Record<EvalComparisonStatus, string> = {
  improved: '改善',
  regressed: '退步',
  unchanged: '无变化',
  changed_inputs: '输入已变更',
  base_only: '仅基准',
  head_only: '仅对比',
  unverified: '无法核对历史输入',
};

export const evalComparisonStatusVariant = {
  improved: 'success',
  regressed: 'danger',
  unchanged: 'default',
  changed_inputs: 'warn',
  base_only: 'outline',
  head_only: 'outline',
  unverified: 'warn',
} as const satisfies Record<
  EvalComparisonStatus,
  'success' | 'danger' | 'default' | 'warn' | 'outline'
>;

export const auditStatusLabel: Record<AuditStatus, string> = {
  ok: '成功',
  error: '错误',
  denied: '拒绝',
};

export const auditStatusVariant = {
  ok: 'success',
  error: 'danger',
  denied: 'warn',
} as const satisfies Record<AuditStatus, 'success' | 'danger' | 'warn'>;
