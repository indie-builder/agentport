import { Link2 } from 'lucide-react';
import type { KnowledgeWikiPageDetail } from '../../../lib/api.js';
import { useKnowledgeWikiLinks } from '../../../lib/queries.js';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../../motion-collapsible.js';
import { ErrorState } from '../../states.js';
import { Button } from '../../ui/button.js';

export type WikiPageSummary = Omit<KnowledgeWikiPageDetail, 'versions' | 'nextCursor'>;

export function wikiTreePages(
  pages: WikiPageSummary[],
): Array<{ page: WikiPageSummary; depth: number }> {
  const byParent = new Map<string | null, WikiPageSummary[]>();
  for (const page of pages) {
    const parentId = page.parentId ?? null;
    const siblings = byParent.get(parentId) ?? [];
    siblings.push(page);
    byParent.set(parentId, siblings);
  }
  for (const siblings of byParent.values()) {
    siblings.sort(
      (a, b) => (a.position ?? 0) - (b.position ?? 0) || a.title.localeCompare(b.title),
    );
  }
  const rows: Array<{ page: WikiPageSummary; depth: number }> = [];
  const seen = new Set<string>();
  const walk = (parentId: string | null, depth: number): void => {
    for (const page of byParent.get(parentId) ?? []) {
      if (seen.has(page.id)) continue;
      seen.add(page.id);
      rows.push({ page, depth });
      walk(page.id, depth + 1);
    }
  };
  walk(null, 0);
  for (const page of pages) {
    if (!seen.has(page.id)) rows.push({ page, depth: 0 });
  }
  return rows;
}

export function WikiLinks({
  pageId,
  pages,
  onSelect,
}: {
  pageId: string;
  pages: WikiPageSummary[];
  onSelect: (pageId: string) => void;
}) {
  const links = useKnowledgeWikiLinks(pageId);
  const titleOf = (id: string) => pages.find((p) => p.id === id)?.title ?? id;
  if (links.isPending) return null;
  if (links.isError) {
    return (
      <ErrorState
        title="链接没有加载出来"
        error={links.error}
        onRetry={() => void links.refetch()}
      />
    );
  }
  if (!links.data) return null;
  if (links.data.outgoing.length === 0 && links.data.incoming.length === 0) return null;

  return (
    <Collapsible className="rounded-item border border-line px-3 py-2">
      <CollapsibleTrigger className="flex w-full cursor-pointer items-center gap-1 text-sm text-muted-foreground">
        <Link2 className="size-3.5" aria-hidden="true" /> 链接
      </CollapsibleTrigger>
      <CollapsibleContent className="mt-2 flex flex-col gap-2">
        <div className="flex flex-col gap-1">
          <span className="text-xs text-muted-foreground">出链</span>
          {links.data.outgoing.length === 0 ? (
            <span className="text-sm text-muted-foreground">无</span>
          ) : (
            links.data.outgoing.map((link) =>
              link.targetPageId === null ? (
                <span
                  key={`missing:${link.anchor ?? ''}`}
                  className="text-sm text-muted-foreground"
                >
                  目标页不存在{link.anchor ? `#${link.anchor}` : ''}
                </span>
              ) : (
                <Button
                  key={`${link.targetPageId}:${link.anchor ?? ''}`}
                  variant="ghost"
                  size="sm"
                  className="justify-start"
                  onClick={() => onSelect(link.targetPageId ?? '')}
                >
                  {titleOf(link.targetPageId)}
                  {link.anchor ? (
                    <span className="text-muted-foreground">#{link.anchor}</span>
                  ) : null}
                </Button>
              ),
            )
          )}
        </div>
        <div className="flex flex-col gap-1">
          <span className="text-xs text-muted-foreground">入链</span>
          {links.data.incoming.length === 0 ? (
            <span className="text-sm text-muted-foreground">无</span>
          ) : (
            links.data.incoming.map((link) => (
              <Button
                key={`${link.sourcePageId}:${link.anchor ?? ''}`}
                variant="ghost"
                size="sm"
                className="justify-start"
                onClick={() => onSelect(link.sourcePageId)}
              >
                {titleOf(link.sourcePageId)}
                {link.anchor ? <span className="text-muted-foreground">#{link.anchor}</span> : null}
              </Button>
            ))
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
