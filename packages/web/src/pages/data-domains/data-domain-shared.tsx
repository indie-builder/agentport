import type { ComponentProps, ReactNode } from 'react';

import { type EmptyFilterChip, EmptyState, ErrorState, LoadingState } from '../../components/states.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import { defined } from '../../components/ui/part-class.js';
import * as Sel from '../../components/ui/select.js';
import { formatRelative, shortId } from '../../lib/format.js';

export const PRE_CLS =
  'max-h-60 max-w-full overflow-y-auto overscroll-contain rounded-lg bg-chip p-3 font-mono text-xs leading-5 break-words whitespace-pre-wrap text-fg';

export const byteLen = (s: string) => new TextEncoder().encode(s).length;
export const muted = (v: ReactNode) => <span className="text-muted-foreground">{v}</span>;
export const mono = (v: string, cls = 'text-muted-foreground') => (
  <code className={`font-mono text-xs ${cls}`} title={v}>
    {v}
  </code>
);
export const SmBtn = ({ variant = 'outline', ...p }: ComponentProps<typeof Button>) => (
  <Button variant={variant} size="sm" {...p} />
);
export const onlineBadge = (id: string | null) =>
  id ? <Badge variant="secondary">在线 {shortId(id)}</Badge> : <Badge variant="outline">未发布</Badge>;

export const versionOptions = (
  versions: readonly { id: string; updatedAt: string }[],
  onlineVersionId?: string | null,
) =>
  versions.map((v) => ({
    value: v.id,
    label: `${shortId(v.id)}${v.id === onlineVersionId ? ' (在线)' : ''} · ${formatRelative(v.updatedAt)}`,
  }));

export function AsyncGate<T>(p: {
  q: { isPending: boolean; isError: boolean; data: T | undefined; error: unknown; refetch: () => unknown };
  count?: number | undefined;
  empty?: ComponentProps<typeof EmptyState> | undefined;
  chips?: EmptyFilterChip[] | undefined;
  onClear?: (() => void) | undefined;
  rows?: number | undefined;
  children: (data: T) => ReactNode;
}) {
  if (p.q.isPending) return <LoadingState rows={p.rows ?? 3} />;
  if (p.q.isError && p.q.data === undefined) return <ErrorState error={p.q.error} onRetry={() => void p.q.refetch()} />;
  if (p.q.data === undefined) return null;
  if (p.count === 0) {
    if (p.chips?.length && p.onClear)
      return (
        <EmptyState
          variant="filter"
          scale="section"
          title="没有符合条件的记录"
          activeFilters={p.chips}
          action={<SmBtn onClick={p.onClear}>清除筛选</SmBtn>}
        />
      );
    if (p.empty) return <EmptyState scale="section" {...p.empty} />;
  }
  return p.children(p.q.data);
}

export function OptionSelect(p: {
  id?: string | undefined;
  value: string;
  options: readonly { value: string; label: string }[];
  onValueChange: (v: string) => void;
  disabled?: boolean | undefined;
  invalid?: boolean | undefined;
  describedBy?: string | undefined;
  className?: string | undefined;
}) {
  return (
    <Sel.Select
      value={p.value}
      items={[...p.options]}
      onValueChange={(v) => v !== null && p.onValueChange(v)}
      {...defined({ disabled: p.disabled })}
    >
      <Sel.SelectTrigger
        className={p.className ?? 'w-full'}
        {...defined({ id: p.id, 'aria-invalid': p.invalid, 'aria-describedby': p.describedBy })}
      >
        <Sel.SelectValue />
      </Sel.SelectTrigger>
      <Sel.SelectContent>
        <Sel.SelectGroup>
          {p.options.map((o) => (
            <Sel.SelectItem key={o.value} value={o.value}>
              {o.label}
            </Sel.SelectItem>
          ))}
        </Sel.SelectGroup>
      </Sel.SelectContent>
    </Sel.Select>
  );
}
