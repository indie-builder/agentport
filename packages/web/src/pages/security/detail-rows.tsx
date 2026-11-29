import { Link } from '@tanstack/react-router';
import { ArrowUpRight } from 'lucide-react';
import { Fragment, type ReactNode } from 'react';
import { CopyButton } from '../../components/copy-button.js';

export type SecurityDetailRow =
  | { label: string; value: ReactNode; mono?: boolean; copyLabel?: undefined }
  | { label: string; value: string; mono?: boolean; copyLabel: string }
  | null
  | false;

export function SecurityDetailRows({ rows }: { rows: readonly SecurityDetailRow[] }) {
  return (
    <dl className="grid grid-cols-[88px_minmax(0,1fr)] items-baseline gap-x-4 gap-y-2.5 text-xs">
      {rows.map((row) =>
        row ? (
          <Fragment key={row.label}>
            <dt className="text-muted-foreground">{row.label}</dt>
            <dd
              className={
                row.mono
                  ? 'min-w-0 font-mono tabular-nums text-fg [overflow-wrap:anywhere]'
                  : 'min-w-0 text-fg [overflow-wrap:anywhere]'
              }
            >
              {row.copyLabel ? (
                <CopyableCodeRow value={row.value} label={row.copyLabel} />
              ) : (
                row.value
              )}
            </dd>
          </Fragment>
        ) : null,
      )}
    </dl>
  );
}

export function CopyableCodeRow({ value, label }: { value: string; label: string }) {
  return (
    <span className="flex min-w-0 items-start justify-between gap-2">
      <span className="min-w-0 font-mono text-fg [overflow-wrap:anywhere]">{value}</span>
      <CopyButton value={value} label={label} className="-my-1 -mr-1.5 shrink-0" />
    </span>
  );
}

export function RunLinkRow({ runId, backTo }: { runId: string; backTo: string }) {
  return (
    <span className="flex min-w-0 items-start justify-between gap-2">
      <Link
        to="/runs/$runId"
        params={{ runId }}
        search={{ backTo }}
        className="inline-flex min-w-0 items-center gap-1 font-mono text-link underline underline-offset-4 hover:text-fg"
      >
        <span className="[overflow-wrap:anywhere]">{runId}</span>
        <ArrowUpRight className="size-3.5 shrink-0" aria-hidden="true" />
      </Link>
      <CopyButton value={runId} label="复制运行 ID" className="-my-1 -mr-1.5 shrink-0" />
    </span>
  );
}
