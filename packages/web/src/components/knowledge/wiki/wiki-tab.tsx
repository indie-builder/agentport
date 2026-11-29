import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { BookOpen, Network, Plus } from 'lucide-react';
import { type CSSProperties, useEffect, useRef, useState } from 'react';
import { cn } from '../../../lib/cn.js';
import {
  useDrainPages,
  useKnowledgeWikiGraph,
  useKnowledgeWikiPages,
} from '../../../lib/queries.js';
import { CursorListFooter } from '../../cursor-list-footer.js';
import { ListStateBoundary, SplitSidebarLayout } from '../../list-scaffold.js';
import { EmptyState, ErrorState, LoadingState } from '../../states.js';
import { Button } from '../../ui/button.js';
import { pageStatusLabel } from '../knowledge-shared.js';
import { KnowledgeWikiGraph } from '../knowledge-wiki-graph.js';
import { CreateWikiPageDialog } from './wiki-dialogs.js';
import { wikiTreePages } from './wiki-links.js';
import { WikiPageEditor } from './wiki-page-editor.js';

export function WikiTab({
  baseId,
  caps,
  pageId,
  onSelect,
}: {
  baseId: string;
  caps: { content: boolean; execute: boolean; publish: boolean };
  pageId: string | undefined;
  onSelect: (pageId: string) => void;
}) {
  const pages = useKnowledgeWikiPages(baseId);
  useDrainPages(pages);
  const [creating, setCreating] = useState(false);
  const [createdPage, setCreatedPage] = useState<string | null>(null);
  const [graphOpen, setGraphOpen] = useState(false);
  const [focusPageId, setFocusPageId] = useState<string | null>(null);
  const pageListRef = useRef<HTMLUListElement>(null);
  const graph = useKnowledgeWikiGraph(baseId, graphOpen);
  useEffect(() => {
    if (creating || createdPage === null) return;
    setGraphOpen(false);
    onSelect(createdPage);
    setCreatedPage(null);
  }, [createdPage, creating, onSelect]);
  const pageItems = pages.data ?? [];
  useEffect(() => {
    if (focusPageId === null || pageItems.length === 0) return;
    const item = pageListRef.current?.querySelector<HTMLButtonElement>(
      `[data-page-id="${focusPageId}"]`,
    );
    if (!item) return;
    item.focus();
    setFocusPageId(null);
  }, [focusPageId, pageItems.length]);

  const sidebar = (
    <>
      <div className="flex items-center justify-between">
        <h2 className="text-base font-medium text-fg">页面</h2>
        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="sm"
            aria-pressed={graphOpen}
            onClick={() => setGraphOpen((open) => !open)}
          >
            {graphOpen ? (
              <BookOpen data-icon="inline-start" aria-hidden="true" />
            ) : (
              <Network data-icon="inline-start" aria-hidden="true" />
            )}
            {graphOpen ? '页面' : '图谱'}
          </Button>
          {caps.content ? (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="新建 Wiki 页面"
              onClick={() => setCreating(true)}
            >
              <Plus />
            </Button>
          ) : null}
        </div>
      </div>
      <ListStateBoundary
        isLoading={pages.isPending}
        error={pages.isError && !pages.data ? pages.error : undefined}
        refreshError={
          pages.isError && pages.data && !pages.isFetchNextPageError ? pages.error : undefined
        }
        onRetry={() => void pages.refetch()}
        loadingRows={3}
        isEmpty={pageItems.length === 0}
        empty={{
          scale: 'inline',
          icon: <BookOpen aria-hidden="true" />,
          title: '还没有 Wiki 页面',
        }}
      >
        <ul ref={pageListRef} className="flex flex-col">
          {wikiTreePages(pageItems).map(({ page, depth }) => (
            <li key={page.id}>
              <ButtonPrimitive
                data-page-id={page.id}
                aria-current={page.id === pageId ? 'true' : undefined}
                onClick={() => {
                  setGraphOpen(false);
                  onSelect(page.id);
                }}
                style={{ '--tree-indent': `${8 + depth * 12}px` } as CSSProperties}
                className={cn(
                  'flex w-full flex-col gap-0.5 rounded-item py-1.5 pr-2 pl-(--tree-indent) text-left text-sm transition-colors duration-150 ease-out-soft',
                  page.id === pageId
                    ? 'bg-selected font-medium text-selected-foreground'
                    : 'text-muted-foreground hover:bg-hover hover:text-fg',
                )}
              >
                <span className="truncate">{page.title}</span>
                <span className="truncate text-xs">{pageStatusLabel[page.status]}</span>
              </ButtonPrimitive>
            </li>
          ))}
        </ul>
      </ListStateBoundary>
      <CursorListFooter query={pages} autoDrain label="其余页面" className="justify-start" />
    </>
  );

  return (
    <>
      <SplitSidebarLayout sidebar={sidebar}>
        {graphOpen ? (
          graph.isPending ? (
            <LoadingState rows={4} />
          ) : graph.isError ? (
            <ErrorState
              title="图谱没有加载出来"
              error={graph.error}
              onRetry={() => void graph.refetch()}
            />
          ) : graph.data ? (
            <KnowledgeWikiGraph
              graph={graph.data}
              onSelectPage={(id) => {
                setGraphOpen(false);
                onSelect(id);
                setFocusPageId(id);
              }}
              onCreatePage={caps.content ? () => setCreating(true) : undefined}
            />
          ) : null
        ) : pageId ? (
          <WikiPageEditor
            key={pageId}
            baseId={baseId}
            caps={caps}
            pageId={pageId}
            pages={pageItems}
            onSelect={onSelect}
          />
        ) : (
          <EmptyState
            variant="idle"
            scale="panel"
            icon={<BookOpen aria-hidden="true" />}
            title={pageItems.length === 0 ? '创建第一篇 Wiki 页面' : '选择左侧页面开始编辑'}
            action={
              caps.content ? (
                <Button variant="outline" size="sm" onClick={() => setCreating(true)}>
                  新建页面
                </Button>
              ) : undefined
            }
          />
        )}
      </SplitSidebarLayout>
      {creating ? (
        <CreateWikiPageDialog
          baseId={baseId}
          pages={pageItems}
          initialParentId={null}
          onClose={() => setCreating(false)}
          onCreated={(page) => setCreatedPage(page.id)}
        />
      ) : null}
    </>
  );
}
