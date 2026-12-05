import { Download } from 'lucide-react';
import type { ReactNode } from 'react';
import { CopyButton } from './copy-button.js';
import { buttonVariants } from './ui/button.js';
import { ToggleGroup, ToggleGroupItem } from './ui/toggle-group.js';

const MODES = [
  { value: 'read', label: '阅读' },
  { value: 'source', label: '源码' },
] as const;

export const ReaderToolbar = ({
  identity,
  meta,
  mode,
  onModeChange,
  copy,
  download,
  actions,
}: {
  identity: ReactNode;
  meta?: ReactNode;
  mode?: 'read' | 'source';
  onModeChange?: (mode: 'read' | 'source') => void;
  copy?: { value: string; label: string };
  download?: { href: string; label: string; text?: string };
  actions?: ReactNode;
}) => (
  <div className="flex min-w-0 flex-wrap items-center gap-2">
    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
      <div className="min-w-0 text-sm text-fg">{identity}</div>
      {meta !== undefined && (
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          {meta}
        </div>
      )}
    </div>
    <div className="flex max-w-full shrink-0 flex-wrap items-center gap-1">
      {mode !== undefined && onModeChange !== undefined && (
        <ToggleGroup
          aria-label="查看方式"
          multiple={false}
          value={[mode]}
          onValueChange={(vals) => {
            const n = MODES.find((m) => m.value === vals[0]);
            if (n) onModeChange(n.value);
          }}
          variant="outline"
          size="sm"
        >
          {MODES.map((m) => (
            <ToggleGroupItem key={m.value} value={m.value}>
              {m.label}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      )}
      {copy && <CopyButton value={copy.value} label={copy.label} />}
      {download && (
        <a
          href={download.href}
          download
          aria-label={download.label}
          title={download.label}
          className={buttonVariants({ variant: 'ghost', size: 'sm' })}
        >
          <Download />
          {download.text ?? null}
        </a>
      )}
      {actions}
    </div>
  </div>
);
