import { Fragment, type ReactNode } from 'react';
import { CopyButton } from '../../components/copy-button.js';
import { InspectorSheet } from '../../components/inspector-sheet.js';
import { MappedStatusBadge } from '../../components/list-scaffold.js';
import type { AuditEntry } from '../../lib/api.js';
import { formatDateTime, formatDuration } from '../../lib/format.js';

export const AUDIT_STATUS_MAP = {
  ok: { label: '成功', tone: 'success' },
  error: { label: '错误', tone: 'danger' },
  denied: { label: '拒绝', tone: 'warn' },
} as const;

export const ACTOR_KIND_LABEL: Record<AuditEntry['actorKind'], string> = {
  user: '用户',
  service: '服务',
  anonymous: '匿名',
  agent: '智能体',
};

const DETAIL_LABELS = new Map<string, string>([
  ['toolName', '工具'],
  ['toolId', '工具 ID'],
  ['from', '变更前'],
  ['to', '变更后'],
]);
const DETAIL_ORDER = [...DETAIL_LABELS.keys()];
const detailRank = (key: string) => {
  const index = DETAIL_ORDER.indexOf(key);
  return index === -1 ? DETAIL_ORDER.length : index;
};

function CopyValue({ value, label }: { value: string | null | undefined; label: string }) {
  if (!value) return <span className="text-muted-foreground">—</span>;
  return (
    <span className="flex min-w-0 items-start justify-between gap-2">
      <span className="min-w-0 font-mono text-fg [overflow-wrap:anywhere]">{value}</span>
      <CopyButton value={value} label={label} className="-my-1 -mr-1.5 shrink-0" />
    </span>
  );
}

export function AuditDetailSheet({
  open,
  onClose,
  onOpenChangeComplete,
  row,
  finalFocus,
}: {
  open: boolean;
  onClose: () => void;
  onOpenChangeComplete: (open: boolean) => void;
  row: AuditEntry | null;
  finalFocus: () => HTMLElement | null;
}) {
  const detailEntries = row
    ? Object.entries(row.detail ?? {}).sort(([a], [b]) => detailRank(a) - detailRank(b))
    : [];

  const rows: ReadonlyArray<{ label: string; value: ReactNode }> = row
    ? [
        {
          label: '操作者',
          value: <span className="font-mono [overflow-wrap:anywhere]">{row.actor}</span>,
        },
        { label: '主体类型', value: ACTOR_KIND_LABEL[row.actorKind] },
        { label: '目标', value: <CopyValue value={row.target} label="复制目标" /> },
        {
          label: '耗时',
          value: <span className="font-mono tabular-nums">{formatDuration(row.durationMs)}</span>,
        },
        { label: '事件 ID', value: <CopyValue value={row.id} label="复制事件 ID" /> },
        { label: '请求 ID', value: <CopyValue value={row.requestId} label="复制请求 ID" /> },
        { label: '输入摘要', value: <CopyValue value={row.inputDigest} label="复制输入摘要" /> },
      ]
    : [];

  return (
    <InspectorSheet
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      onOpenChangeComplete={onOpenChangeComplete}
      size="md"
      title={row?.action ?? '审计详情'}
      eyebrow={row ? <MappedStatusBadge value={row.status} map={AUDIT_STATUS_MAP} /> : null}
      description={row ? formatDateTime(row.createdAt) : undefined}
      finalFocus={finalFocus}
    >
      {row ? (
        <div className="flex flex-col gap-6">
          <section className="flex flex-col gap-3">
            <h2 className="text-sm font-medium text-fg">事件信息</h2>
            <dl className="grid grid-cols-[88px_minmax(0,1fr)] items-baseline gap-x-4 gap-y-2.5 text-xs">
              {rows.map((item) => (
                <Fragment key={item.label}>
                  <dt className="text-muted-foreground">{item.label}</dt>
                  <dd className="min-w-0 text-fg">{item.value}</dd>
                </Fragment>
              ))}
            </dl>
          </section>
          {detailEntries.length > 0 ? (
            <section className="flex flex-col gap-3 border-t border-line pt-5">
              <h2 className="text-sm font-medium text-fg">变更明细</h2>
              <dl className="grid grid-cols-[88px_minmax(0,1fr)] items-baseline gap-x-4 gap-y-2.5 text-xs">
                {detailEntries.map(([key, value]) => (
                  <Fragment key={key}>
                    <dt className="text-muted-foreground">{DETAIL_LABELS.get(key) ?? key}</dt>
                    <dd className="min-w-0 font-mono text-fg [overflow-wrap:anywhere]">
                      {value ?? <span className="text-muted-foreground">—</span>}
                    </dd>
                  </Fragment>
                ))}
              </dl>
            </section>
          ) : null}
        </div>
      ) : null}
    </InspectorSheet>
  );
}
