import type { RunTrigger } from '@agentport/shared';
import type { AuditStatus, EvalComparison, EvalRunStatus, RunStatus } from './api.js';

const dtf = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('zh-CN', o);
const dtOpts: Intl.DateTimeFormatOptions = {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
};
const dtFmt = dtf(dtOpts);
const utcFmt = dtf({ ...dtOpts, timeZone: 'UTC' });
const dateFmt = dtf({ year: 'numeric', month: '2-digit', day: '2-digit' });
const badgeFmt = dtf({
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  timeZoneName: 'short',
});
const numFmt = new Intl.NumberFormat('zh-CN');

const parseDate = (v: string | null | undefined) => {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};

export const formatDateTime = (v: string | null | undefined): string => {
  const d = parseDate(v);
  return d ? dtFmt.format(d) : '—';
};
export const formatLastUsed = (v: string | null | undefined): string | null => {
  const d = parseDate(v);
  return d ? dtFmt.format(d) : null;
};
export const badgeCreatedAt = (v: string | undefined): { label: string; iso: string | null } => {
  const d = parseDate(v);
  return d && v ? { label: badgeFmt.format(d), iso: v } : { label: '未记录', iso: null };
};
export const formatUtcDateTime = (v: string | null | undefined): string => {
  const d = parseDate(v);
  return d ? utcFmt.format(d) : '—';
};
export const formatZonedDateTime = (v: string | null | undefined, timeZone: string): string => {
  const d = parseDate(v);
  return d ? dtf({ ...dtOpts, timeZone }).format(d) : '—';
};
export const formatDate = (v: string | null | undefined): string => {
  const d = parseDate(v);
  return d ? dateFmt.format(d) : '—';
};
export function formatRelative(v: string | null | undefined): string {
  const d = parseDate(v);
  if (!d) return '—';
  const s = Math.round((Date.now() - d.getTime()) / 1000);
  if (s < 60) return '刚刚';
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86_400) return `${Math.floor(s / 3600)} 小时前`;
  return s < 604_800 ? `${Math.floor(s / 86_400)} 天前` : dtFmt.format(d);
}
export const formatTokenCount = (v: number): string => numFmt.format(v);
export function formatTimestamp(ms: number, withHours: boolean): string {
  const pad = (n: number, s = 2) => String(n).padStart(s, '0');
  const tail = `${pad(Math.floor((ms % 3_600_000) / 60_000))}:${pad(Math.floor((ms % 60_000) / 1000))}.${pad(ms % 1000, 3)}`;
  return withHours ? `${pad(Math.floor(ms / 3_600_000))}:${tail}` : tail;
}
export function formatUptime(sec: number): string {
  const d = Math.floor(sec / 86_400);
  const h = Math.floor((sec % 86_400) / 3_600);
  const m = Math.floor((sec % 3_600) / 60);
  return d > 0 ? `${d} 天 ${h} 小时` : h > 0 ? `${h} 小时 ${m} 分` : `${m} 分 ${sec % 60} 秒`;
}
export const formatDuration = (ms: number | null | undefined): string =>
  ms == null || !Number.isFinite(ms)
    ? '—'
    : ms < 1000
      ? `${Math.round(ms)} ms`
      : `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
export const formatPercent = (r: number | null | undefined): string =>
  r == null || !Number.isFinite(r) ? '—' : `${(r * 100).toFixed(r === 0 ? 0 : 1)}%`;
export const formatTokens = (v: number | null | undefined): string =>
  v == null || !Number.isFinite(v)
    ? '—'
    : v >= 1_000_000
      ? `${(v / 1_000_000).toFixed(1)}M`
      : v >= 1000
        ? `${(v / 1000).toFixed(1)}k`
        : String(v);
export function formatCost(v: number | string | null | undefined): string {
  if (v == null || v === '') return '—';
  const n = typeof v === 'string' ? Number(v) : v;
  return Number.isFinite(n) ? (n === 0 ? '$0' : `$${n.toFixed(4)}`) : '—';
}
export const formatBytes = (b: number): string =>
  b < 1024
    ? `${b} B`
    : b < 1024 * 1024
      ? `${(b / 1024).toFixed(0)} KB`
      : `${(b / 1024 / 1024).toFixed(0)} MB`;
export const shortId = (id: string): string => {
  const i = id.indexOf('_');
  const body = i > 0 ? id.slice(i + 1) : id;
  return body.length > 8 ? body.slice(-8) : body;
};
export const runtimeEnvironmentOptions = (
  envs: readonly { id: string; name: string; isDefault: boolean }[],
): { value: string; label: string }[] => [
  { value: 'default', label: envs.find((e) => e.isDefault)?.name ?? '平台默认环境' },
  ...envs.filter((e) => !e.isDefault).map((e) => ({ value: e.id, label: e.name })),
];

export const timeRangeOptions = [
  { value: 'all', label: '全部时间' },
  { value: '7', label: '近 7 天' },
  { value: '30', label: '近 30 天' },
  { value: '90', label: '近 90 天' },
] as const;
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
type EvalCmpStatus = EvalComparison['rows'][number]['status'];
export const evalComparisonStatusLabel: Record<EvalCmpStatus, string> = {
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
} as const satisfies Record<EvalCmpStatus, 'success' | 'danger' | 'default' | 'warn' | 'outline'>;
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
