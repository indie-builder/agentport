import type { KnowledgeBase } from '@agentport/shared';
import { Link } from '@tanstack/react-router';
import { BookOpen, ChevronRight, Loader2, Star } from 'lucide-react';
import type { ReactNode } from 'react';

import { cn } from '../../lib/cn.js';
import { formatDateTime, formatRelative } from '../../lib/format.js';
import { Button } from '../ui/button.js';
import { Card, CardAction, CardContent, CardFooter, CardHeader, CardTitle } from '../ui/card.js';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../ui/collapsible.js';

const INTERACTIVE_SEL = 'button,a,input,select,textarea,[role="menuitem"]';

export function kbCapabilities(b: KnowledgeBase): string[] {
  const caps: string[] = [];
  if (b.settings.imageProcessing.enabled) caps.push('多模态');
  if (b.asrProfileId !== null) caps.push('语音');
  if (b.settings.wikiAutoUpdate || b.wikiPageCount > 0) caps.push('Wiki');
  if (b.settings.autoSummary) caps.push('自动摘要');
  return caps;
}

export function BaseStatsInline({ base }: { base: KnowledgeBase }) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 text-xs tabular-nums text-muted-foreground">
      <span>文档 {base.documentCount}</span>
      {base.faqCount > 0 && <span>FAQ {base.faqCount}</span>}
      {base.wikiPageCount > 0 && <span>Wiki {base.wikiPageCount}</span>}
      {base.activeJobCount > 0 && (
        <span className="inline-flex items-center gap-1 rounded-pill bg-selected px-1.5 py-0.5 text-2xs font-medium text-fg">
          <Loader2 className="size-3 animate-spin" aria-hidden="true" />
          处理中 {base.activeJobCount}
        </span>
      )}
    </div>
  );
}

export function KBCard({
  base,
  pinned,
  pinBusy,
  onTogglePin,
  onOpen,
  actionTrigger,
}: {
  base: KnowledgeBase;
  pinned: boolean;
  pinBusy: boolean;
  onTogglePin: () => void;
  onOpen: () => void;
  actionTrigger: ReactNode;
}) {
  const caps = kbCapabilities(base);
  const disabled = base.status === 'disabled';

  return (
    <Card
      hover="lift"
      gap="sm"
      muted={disabled}
      className="h-full cursor-pointer"
      onClick={(e) => {
        if (!(e.target as HTMLElement).closest(INTERACTIVE_SEL)) onOpen();
      }}
    >
      <CardHeader className="gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex size-8 shrink-0 items-center justify-center rounded-icon border border-line bg-sunken text-muted-foreground">
            <BookOpen className="size-4" aria-hidden="true" />
          </div>
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <CardTitle className="min-w-0 truncate text-sm">
              <Link
                to="/knowledge/$baseId"
                params={{ baseId: base.id }}
                className="text-fg hover:underline outline-none focus-visible:ring-2 focus-visible:ring-ring"
                title={base.name}
              >
                {base.name}
              </Link>
            </CardTitle>
            {disabled && <span className="size-2 shrink-0 rounded-full bg-subtle" title="已停用" aria-label="已停用" />}
          </div>
        </div>
        <CardAction className="flex items-center gap-0.5">
          <span
            className={cn(
              'inline-flex transition-opacity duration-150 ease-out-soft',
              pinned ? 'opacity-100' : 'opacity-0 group-hover/card:opacity-100 group-focus-within/card:opacity-100',
            )}
          >
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              disabled={pinBusy}
              aria-label={pinned ? `取消置顶 ${base.name}` : `置顶 ${base.name}`}
              aria-pressed={pinned}
              title={pinned ? '取消置顶' : '置顶'}
              onClick={(e) => {
                e.stopPropagation();
                onTogglePin();
              }}
            >
              <Star
                className={cn('size-3.5', pinned ? 'fill-fg text-fg' : 'text-muted-foreground')}
                aria-hidden="true"
              />
            </Button>
          </span>
          {actionTrigger}
        </CardAction>
      </CardHeader>

      <CardContent className="flex flex-1 flex-col gap-2.5">
        <p
          className={cn(
            'line-clamp-2 min-h-9 text-xs leading-5',
            base.description ? 'text-muted-foreground' : 'text-subtle',
          )}
        >
          {base.description || '暂无描述'}
        </p>
        {caps.length > 0 && (
          <div className="flex flex-wrap items-center gap-1">
            {caps.map((cap) => (
              <span key={cap} className="rounded-tag bg-chip px-1.5 py-0.5 text-2xs text-muted-foreground">
                {cap}
              </span>
            ))}
          </div>
        )}
      </CardContent>

      <CardFooter className="justify-between gap-2 py-2.5">
        <BaseStatsInline base={base} />
        <span className="shrink-0 text-2xs tabular-nums text-subtle" title={formatDateTime(base.updatedAt)}>
          {formatRelative(base.updatedAt)}
        </span>
      </CardFooter>
    </Card>
  );
}

export function CardGroupSection({
  title,
  count,
  open,
  onOpenChange,
  children,
}: {
  title: string;
  count: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}) {
  return (
    <Collapsible open={open} onOpenChange={onOpenChange} className="flex flex-col gap-1">
      <CollapsibleTrigger
        type="button"
        className="group flex w-fit cursor-pointer items-center gap-1.5 rounded-icon px-1 py-1 text-xs font-medium text-muted-foreground transition-colors duration-150 ease-out-soft hover:text-fg outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <ChevronRight
          className="size-3.5 shrink-0 transition-transform duration-150 group-aria-expanded:rotate-90"
          aria-hidden="true"
        />
        <span>{title}</span>
        <span className="rounded-tag bg-chip px-1.5 py-0.5 text-2xs tabular-nums text-muted-foreground">{count}</span>
      </CollapsibleTrigger>
      <CollapsibleContent keepMounted>{children}</CollapsibleContent>
    </Collapsible>
  );
}
