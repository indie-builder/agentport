import { Fragment, type ReactNode } from 'react';
import { cn } from '../lib/cn.js';

export type RecordRow = { label: string; value: ReactNode; mono?: boolean; title?: string };

export const RecordRows = ({ rows, className }: { rows: RecordRow[]; className?: string }) => (
  <dl
    className={cn(
      'grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-4 gap-y-1.5 text-sm',
      className,
    )}
  >
    {rows.map((r) => (
      <Fragment key={r.label}>
        <dt className="text-xs text-muted-foreground">{r.label}</dt>
        <dd
          title={r.title}
          className={cn(
            'min-w-0 break-words text-right text-fg tabular-nums',
            r.mono && 'font-mono text-xs',
          )}
        >
          {r.value}
        </dd>
      </Fragment>
    ))}
  </dl>
);
