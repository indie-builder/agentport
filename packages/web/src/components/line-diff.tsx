import { ChevronsUpDown } from 'lucide-react';
import { useMemo, useState } from 'react';

import { cn } from '../lib/cn.js';
import { Button } from './ui/button.js';

export type DiffLine = {
  kind: 'context' | 'add' | 'remove';
  text: string;
  oldLine: number | null;
  newLine: number | null;
};

export type DiffBlock = { kind: 'lines'; lines: DiffLine[] } | { kind: 'fold'; id: string; lines: DiffLine[] };

export type LineDiffStats = {
  added: number;
  removed: number;
  unchanged: number;
};

const MAX_DP_CELLS = 250_000;
const MIN_FOLD_LINES = 3;

function splitLines(text: string): string[] {
  if (text === '') return [];
  return text.replaceAll('\r\n', '\n').split('\n');
}

export function computeLineDiff(before: string, after: string): DiffLine[] {
  const a = splitLines(before);
  const b = splitLines(after);
  if (a.length === 0 && b.length === 0) return [];

  let start = 0;
  const minLen = Math.min(a.length, b.length);
  while (start < minLen && a[start] === b[start]) start += 1;

  let aEnd = a.length;
  let bEnd = b.length;
  while (aEnd > start && bEnd > start && a[aEnd - 1] === b[bEnd - 1]) {
    aEnd -= 1;
    bEnd -= 1;
  }

  const out: DiffLine[] = [];
  for (let i = 0; i < start; i += 1) {
    out.push({ kind: 'context', text: a[i] ?? '', oldLine: i + 1, newLine: i + 1 });
  }

  const aMid = a.slice(start, aEnd);
  const bMid = b.slice(start, bEnd);
  const m = aMid.length;
  const n = bMid.length;

  if (m === 0) {
    for (let j = 0; j < n; j += 1) {
      out.push({ kind: 'add', text: bMid[j] ?? '', oldLine: null, newLine: start + j + 1 });
    }
  } else if (n === 0) {
    for (let i = 0; i < m; i += 1) {
      out.push({ kind: 'remove', text: aMid[i] ?? '', oldLine: start + i + 1, newLine: null });
    }
  } else if (m * n > MAX_DP_CELLS) {
    for (let i = 0; i < m; i += 1) {
      out.push({ kind: 'remove', text: aMid[i] ?? '', oldLine: start + i + 1, newLine: null });
    }
    for (let j = 0; j < n; j += 1) {
      out.push({ kind: 'add', text: bMid[j] ?? '', oldLine: null, newLine: start + j + 1 });
    }
  } else {
    const stride = n + 1;
    const dp = new Uint32Array((m + 1) * stride);
    for (let i = m - 1; i >= 0; i -= 1) {
      const row = i * stride;
      const nextRow = (i + 1) * stride;
      const lineA = aMid[i];
      for (let j = n - 1; j >= 0; j -= 1) {
        if (lineA === bMid[j]) {
          dp[row + j] = (dp[nextRow + j + 1] ?? 0) + 1;
        } else {
          const down = dp[nextRow + j] ?? 0;
          const right = dp[row + j + 1] ?? 0;
          dp[row + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (aMid[i] === bMid[j]) {
        out.push({ kind: 'context', text: aMid[i] ?? '', oldLine: start + i + 1, newLine: start + j + 1 });
        i += 1;
        j += 1;
      } else if ((dp[(i + 1) * stride + j] ?? 0) >= (dp[i * stride + j + 1] ?? 0)) {
        out.push({ kind: 'remove', text: aMid[i] ?? '', oldLine: start + i + 1, newLine: null });
        i += 1;
      } else {
        out.push({ kind: 'add', text: bMid[j] ?? '', oldLine: null, newLine: start + j + 1 });
        j += 1;
      }
    }
    while (i < m) {
      out.push({ kind: 'remove', text: aMid[i] ?? '', oldLine: start + i + 1, newLine: null });
      i += 1;
    }
    while (j < n) {
      out.push({ kind: 'add', text: bMid[j] ?? '', oldLine: null, newLine: start + j + 1 });
      j += 1;
    }
  }

  for (let i = aEnd, j = bEnd; i < a.length; i += 1, j += 1) {
    out.push({ kind: 'context', text: a[i] ?? '', oldLine: i + 1, newLine: j + 1 });
  }

  return out;
}

export function diffStats(lines: readonly DiffLine[]): LineDiffStats {
  let added = 0;
  let removed = 0;
  let unchanged = 0;
  for (const line of lines) {
    if (line.kind === 'add') added += 1;
    else if (line.kind === 'remove') removed += 1;
    else unchanged += 1;
  }
  return { added, removed, unchanged };
}

export function foldDiffLines(lines: readonly DiffLine[], context = 3): DiffBlock[] {
  if (lines.length === 0) return [];
  const radius = Math.max(0, Math.floor(context));
  const keep = new Uint8Array(lines.length);
  let hasChange = false;

  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i]?.kind === 'context') continue;
    hasChange = true;
    const lo = Math.max(0, i - radius);
    const hi = Math.min(lines.length - 1, i + radius);
    for (let k = lo; k <= hi; k += 1) keep[k] = 1;
  }

  if (!hasChange) {
    if (lines.length < MIN_FOLD_LINES) return [{ kind: 'lines', lines: [...lines] }];
    return [{ kind: 'fold', id: 'fold-0', lines: [...lines] }];
  }

  const blocks: DiffBlock[] = [];
  let i = 0;
  let foldSeq = 0;
  while (i < lines.length) {
    if (keep[i] === 1) {
      const visible: DiffLine[] = [];
      while (i < lines.length && keep[i] === 1) {
        const line = lines[i];
        if (line) visible.push(line);
        i += 1;
      }
      const prev = blocks.at(-1);
      if (prev?.kind === 'lines') prev.lines.push(...visible);
      else blocks.push({ kind: 'lines', lines: visible });
      continue;
    }

    const hidden: DiffLine[] = [];
    while (i < lines.length && keep[i] === 0) {
      const line = lines[i];
      if (line) hidden.push(line);
      i += 1;
    }
    if (hidden.length < MIN_FOLD_LINES) {
      const prev = blocks.at(-1);
      if (prev?.kind === 'lines') prev.lines.push(...hidden);
      else blocks.push({ kind: 'lines', lines: hidden });
    } else {
      blocks.push({ kind: 'fold', id: `fold-${foldSeq++}`, lines: hidden });
    }
  }
  return blocks;
}

const ROW_CLS: Record<DiffLine['kind'], string> = {
  context: 'bg-surface text-muted-foreground',
  add: 'bg-success-soft text-fg',
  remove: 'bg-danger-soft text-fg',
};

const SIGN_CLS: Record<DiffLine['kind'], string> = {
  context: 'text-subtle',
  add: 'font-medium text-success',
  remove: 'font-medium text-danger',
};

const SIGN_CHAR: Record<DiffLine['kind'], string> = {
  context: ' ',
  add: '+',
  remove: '-',
};

function DiffRow({ line }: { line: DiffLine }) {
  return (
    <div
      className={cn(
        'grid grid-cols-[2.75rem_2.75rem_1.25rem_minmax(0,1fr)] font-mono text-xs leading-5',
        ROW_CLS[line.kind],
      )}
    >
      <span className="select-none border-r border-line px-2 text-right tabular-nums text-subtle">
        {line.oldLine ?? ''}
      </span>
      <span className="select-none border-r border-line px-2 text-right tabular-nums text-subtle">
        {line.newLine ?? ''}
      </span>
      <span aria-hidden="true" className={cn('select-none text-center', SIGN_CLS[line.kind])}>
        {SIGN_CHAR[line.kind]}
      </span>
      <span className="min-w-0 pr-3 whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
        {line.text === '' ? '\u00A0' : line.text}
      </span>
    </div>
  );
}

export function LineDiff({
  before,
  after,
  context = 3,
  emptyLabel = '内容无变更',
  maxHeight = 'panel',
  className,
}: {
  before: string;
  after: string;
  context?: number | undefined;
  emptyLabel?: string | undefined;
  maxHeight?: 'panel' | 'none' | undefined;
  className?: string | undefined;
}) {
  const lines = useMemo(() => computeLineDiff(before, after), [before, after]);
  const stats = useMemo(() => diffStats(lines), [lines]);
  const blocks = useMemo(() => foldDiffLines(lines, context), [lines, context]);
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());
  const foldCount = blocks.reduce((n, b) => n + (b.kind === 'fold' ? 1 : 0), 0);
  const allExpanded = foldCount > 0 && blocks.every((b) => b.kind !== 'fold' || expandedIds.has(b.id));

  const toggleAll = () => {
    if (allExpanded) {
      setExpandedIds(new Set());
      return;
    }
    setExpandedIds(new Set(blocks.flatMap((b) => (b.kind === 'fold' ? [b.id] : []))));
  };

  if (stats.added === 0 && stats.removed === 0) {
    return (
      <div
        className={cn('rounded-item border border-line bg-sunken px-3 py-2 text-xs text-muted-foreground', className)}
      >
        {emptyLabel}
      </div>
    );
  }

  return (
    <div className={cn('min-w-0 overflow-hidden rounded-item border border-line bg-surface', className)}>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-sunken px-3 py-1.5 text-xs">
        <div className="flex items-center gap-2 font-mono tabular-nums">
          <span className="rounded-tag bg-success-soft px-1.5 py-0.5 font-medium text-success">+{stats.added}</span>
          <span className="rounded-tag bg-danger-soft px-1.5 py-0.5 font-medium text-danger">-{stats.removed}</span>
          {stats.unchanged > 0 && <span className="text-muted-foreground">{stats.unchanged} 行未变</span>}
        </div>
        {foldCount > 0 && (
          <Button type="button" variant="ghost" size="xs" onClick={toggleAll}>
            <ChevronsUpDown data-icon="inline-start" aria-hidden="true" />
            {allExpanded ? '折叠未变更' : '展开全部'}
          </Button>
        )}
      </div>
      <div
        role="region"
        aria-label="行级差异对比"
        className={cn(
          'min-w-0 divide-y divide-line/50 overflow-x-auto',
          maxHeight === 'panel' && 'max-h-96 overflow-y-auto overscroll-contain',
        )}
      >
        {blocks.map((block) => {
          if (block.kind === 'lines') {
            return block.lines.map((line) => (
              <DiffRow key={`${line.kind}-${line.oldLine ?? 'x'}-${line.newLine ?? 'x'}`} line={line} />
            ));
          }
          if (expandedIds.has(block.id)) {
            return block.lines.map((line) => (
              <DiffRow key={`${block.id}-${line.kind}-${line.oldLine ?? 'x'}-${line.newLine ?? 'x'}`} line={line} />
            ));
          }
          return (
            <button
              key={block.id}
              type="button"
              onClick={() => setExpandedIds((prev) => new Set([...prev, block.id]))}
              className="flex w-full items-center justify-center gap-1.5 bg-sunken px-3 py-1.5 text-xs text-muted-foreground outline-none transition-colors duration-150 ease-out-soft hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            >
              <ChevronsUpDown className="size-3.5 shrink-0" aria-hidden="true" />
              <span>展开 {block.lines.length} 行未变更内容</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
