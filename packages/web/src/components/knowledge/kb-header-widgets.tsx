import type { KnowledgeBase } from '@agentport/shared';
import { Link } from '@tanstack/react-router';
import { BookOpen, Check, ChevronsUpDown, Pin } from 'lucide-react';
import { lazy, Suspense, useState } from 'react';

import { cn } from '../../lib/cn.js';
import { useDrainPages, useKnowledgeBasePins, useKnowledgeBases } from '../../lib/queries.js';
import { matchesQuery } from '../../lib/search.js';
import { InspectorSheet } from '../inspector-sheet.js';
import { SearchInput } from '../search-input.js';
import { LoadingState } from '../states.js';
import { StatusBadge } from '../status-badge.js';
import { Button } from '../ui/button.js';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover.js';

const LazyKnowledgeOverview = lazy(() =>
  import('./knowledge-overview.js').then((m) => ({ default: m.KnowledgeOverview })),
);

export function KBSwitcherDropdown({
  currentBase,
  onSelectBase,
}: {
  currentBase: KnowledgeBase;
  onSelectBase: (baseId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const bases = useKnowledgeBases();
  const pins = useKnowledgeBasePins();
  useDrainPages(bases);

  const pinnedIds = new Set(pins.data?.baseIds ?? []);
  const items = (bases.data ?? [])
    .filter((b) => !query.trim() || matchesQuery([b.name, b.slug, b.description], query.trim().toLocaleLowerCase()))
    .sort((a, b) => {
      if (pinnedIds.has(a.id) !== pinnedIds.has(b.id)) return pinnedIds.has(a.id) ? -1 : 1;
      return a.name.localeCompare(b.name, 'zh-Hans-CN');
    });

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery('');
      }}
    >
      <PopoverTrigger
        render={
          <Button variant="ghost" size="icon-sm" aria-label="切换知识库" title="快速切换知识库">
            <ChevronsUpDown className="size-3.5" aria-hidden="true" />
          </Button>
        }
      />
      <PopoverContent align="start" sideOffset={6} padding="sm" gap="none" className="w-72">
        <div className="mb-1.5">
          <SearchInput
            label="筛选知识库"
            placeholder="切换知识库…"
            value={query}
            onChange={setQuery}
            className="w-full"
          />
        </div>
        <div className="flex max-h-72 flex-col gap-0.5 overflow-y-auto py-0.5">
          {bases.isPending && !items.length ? (
            <div className="px-2 py-3 text-center text-xs text-muted-foreground">加载中…</div>
          ) : items.length === 0 ? (
            <div className="px-2 py-3 text-center text-xs text-muted-foreground">没有匹配的知识库</div>
          ) : (
            items.map((b) => {
              const active = b.id === currentBase.id;
              const pinned = pinnedIds.has(b.id);
              return (
                <button
                  key={b.id}
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    if (!active) onSelectBase(b.id);
                  }}
                  className={cn(
                    'flex w-full items-center gap-2 rounded-icon px-2 py-1.5 text-left text-xs transition-colors duration-150 ease-out-soft outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    active ? 'bg-selected font-medium text-selected-foreground' : 'text-fg hover:bg-hover',
                  )}
                >
                  <BookOpen className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate" title={b.name}>
                    {b.name}
                  </span>
                  {pinned && <Pin className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />}
                  <span className="shrink-0 tabular-nums text-2xs text-muted-foreground">{b.documentCount}</span>
                  {active && <Check className="size-3.5 shrink-0 text-fg" aria-hidden="true" />}
                </button>
              );
            })
          )}
        </div>
        <div className="mt-1 border-t border-line pt-1">
          <Link
            to="/knowledge"
            onClick={() => setOpen(false)}
            className="flex w-full items-center justify-center rounded-icon px-2 py-1.5 text-xs text-muted-foreground transition-colors duration-150 ease-out-soft hover:bg-hover hover:text-fg outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            管理全部知识库
          </Link>
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function KBInfoPopover({
  base,
  open,
  onOpenChange,
  focusExpertUsage,
  onExpertUsageFocused,
  canCreate,
  canUpload,
  canReadAgents,
  canExecute,
  canUpdate,
  onOpenJobs,
  onOpenDocuments,
  onSearchQuestion,
  onDuplicated,
  finalFocus,
}: {
  base: KnowledgeBase;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  focusExpertUsage?: boolean | undefined;
  onExpertUsageFocused?: (() => void) | undefined;
  canCreate: boolean;
  canUpload: boolean;
  canReadAgents: boolean;
  canExecute: boolean;
  canUpdate: boolean;
  onOpenJobs: () => void;
  onOpenDocuments: () => void;
  onSearchQuestion: (q: string) => void;
  onDuplicated: (baseId: string) => void;
  finalFocus?: (() => HTMLElement | null) | undefined;
}) {
  return (
    <InspectorSheet
      open={open}
      onOpenChange={onOpenChange}
      title={base.name}
      eyebrow={
        <StatusBadge tone={base.status === 'active' ? 'success' : 'outline'}>
          {base.status === 'active' ? '启用' : '已停用'}
        </StatusBadge>
      }
      description="知识库画像、内容统计、绑定专家与最近活动"
      size="lg"
      finalFocus={finalFocus}
    >
      <Suspense fallback={<LoadingState rows={4} />}>
        <LazyKnowledgeOverview
          base={base}
          focusExpertUsage={focusExpertUsage}
          onExpertUsageFocused={onExpertUsageFocused}
          canCreate={canCreate}
          canUpload={canUpload}
          canReadAgents={canReadAgents}
          canExecute={canExecute}
          canUpdate={canUpdate}
          onOpenJobs={() => {
            onOpenChange(false);
            onOpenJobs();
          }}
          onOpenDocuments={() => {
            onOpenChange(false);
            onOpenDocuments();
          }}
          onSearchQuestion={(q) => {
            onOpenChange(false);
            onSearchQuestion(q);
          }}
          onDuplicated={(id) => {
            onOpenChange(false);
            onDuplicated(id);
          }}
        />
      </Suspense>
    </InspectorSheet>
  );
}
