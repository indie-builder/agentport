import { auditStatusSchema } from '@agentport/shared';
import type { DataColumn } from '../../components/data-table.js';
import { StatusBadge } from '../../components/status-badge.js';
import { type AuditEntry, type AuditStatus, api } from '../../lib/api.js';
import { downloadBlob, downloadJson } from '../../lib/browser-files.js';
import { toCsv } from '../../lib/csv.js';
import { auditStatusLabel, formatDateTime, formatDuration } from '../../lib/format.js';
import { col } from '../../lib/table-columns.js';
import { ACTOR_KIND_LABEL, AUDIT_STATUS_MAP } from './audit-sheet.js';

export const auditStatusOptions: Array<{ value: AuditStatus | 'all'; label: string }> = [
  { value: 'all', label: '全部状态' },
  ...auditStatusSchema.options.map((v) => ({ value: v, label: auditStatusLabel[v] })),
];

export const auditActorKindOptions: Array<{
  value: AuditEntry['actorKind'] | 'all';
  label: string;
}> = [
  { value: 'all', label: '全部主体类型' },
  ...(['user', 'service', 'anonymous', 'agent'] as const).map((kind) => ({
    value: kind,
    label: ACTOR_KIND_LABEL[kind],
  })),
];

export const auditColumns: DataColumn<AuditEntry>[] = [
  col.date('createdAt', '时间', (r) => r.createdAt, { locked: true, width: '132px' }),
  {
    id: 'actor',
    header: '操作者',
    locked: true,
    width: 'minmax(140px,1fr)',
    cell: (row) => (
      <div className="flex min-w-0 items-center gap-1.5">
        <span className="min-w-0 max-w-[160px] truncate font-mono text-fg" title={row.actor}>
          {row.actor}
        </span>
        <StatusBadge className="shrink-0">{ACTOR_KIND_LABEL[row.actorKind]}</StatusBadge>
      </div>
    ),
  },
  col.mono('action', '动作', (r) => r.action, {
    locked: true,
    width: 'minmax(160px,1.2fr)',
    sortable: false,
  }),
  col.mono('target', '目标', (r) => r.target, {
    width: 'minmax(120px,180px)',
    sortable: false,
  }),
  col.status('status', '状态', (r) => r.status, AUDIT_STATUS_MAP, {
    width: '88px',
    sortable: false,
  }),
  {
    id: 'durationMs',
    header: '耗时',
    numeric: true,
    width: '76px',
    sortValue: (row) => row.durationMs,
    cell: (row) => formatDuration(row.durationMs),
  },
  col.mono('requestId', '请求 ID', (r) => r.requestId, {
    width: 'minmax(140px,1fr)',
    hiddenByDefault: true,
    sortable: false,
  }),
];

export async function downloadAuditExport(
  query: Parameters<typeof api.exportAudit>[0],
  asCsv: boolean,
): Promise<void> {
  const data = await api.exportAudit(query);
  if (!asCsv) {
    downloadJson(data, 'audit.json');
    return;
  }
  const csv = toCsv(
    ['时间', '动作', '目标', '状态', '操作者', '主体类型', '耗时ms', '请求ID', '变更明细'],
    data.items.map((r) => [
      formatDateTime(r.createdAt),
      r.action,
      r.target ?? '',
      auditStatusLabel[r.status],
      r.actor,
      ACTOR_KIND_LABEL[r.actorKind],
      r.durationMs ?? '',
      r.requestId ?? '',
      Object.entries(r.detail ?? {})
        .map(([k, v]) => `${k}=${v ?? ''}`)
        .join('; '),
    ]),
  );
  downloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }), 'audit.csv');
}

export async function verifyAuditChain(): Promise<number> {
  let afterSeq: number | undefined;
  let checked = 0;
  let complete = false;
  for (let i = 0; i < 200; i += 1) {
    const result = await api.verifyAudit({
      limit: 5000,
      ...(afterSeq === undefined ? {} : { afterSeq }),
    });
    checked += result.checked;
    if (!result.ok) {
      throw new Error(
        `审计链校验失败：seq ${result.brokenSeq ?? '未知'} 处断链（已校验 ${checked} 条）`,
      );
    }
    if (result.complete || result.nextAfterSeq === null) {
      complete = true;
      break;
    }
    afterSeq = result.nextAfterSeq;
  }
  if (!complete) throw new Error(`校验未完成，已校验 ${checked} 条，请重试`);
  return checked;
}
