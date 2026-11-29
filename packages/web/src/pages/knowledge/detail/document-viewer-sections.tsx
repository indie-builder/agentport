import type { KnowledgeDocument } from '@agentport/shared';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { FileText, Image, Layers, Pencil, Plus, Tags, Trash2 } from 'lucide-react';
import { CodeBlock } from '../../../components/code-block.js';
import {
  KnowledgeImage,
  stripImageReferences,
} from '../../../components/knowledge/knowledge-citations.js';
import {
  documentStatusLabel,
  locatorLabel,
} from '../../../components/knowledge/knowledge-shared.js';
import { ListStateBoundary } from '../../../components/list-scaffold.js';
import { Markdown } from '../../../components/markdown.js';
import { PageSection } from '../../../components/page.js';
import { EmptyState, ErrorState, LoadingState } from '../../../components/states.js';
import { StatusBadge } from '../../../components/status-badge.js';
import { Button } from '../../../components/ui/button.js';
import type { KnowledgeChunk, KnowledgeVersionImage } from '../../../lib/api.js';
import { cn } from '../../../lib/cn.js';
import { formatRelative } from '../../../lib/format.js';

export function DocumentSidebarNav({
  documents,
  activeId,
  onSelect,
}: {
  documents: KnowledgeDocument[];
  activeId: string;
  onSelect: (document: KnowledgeDocument) => void;
}) {
  return (
    <nav
      id="knowledge-document-files"
      aria-label="知识文档"
      className="flex min-w-0 flex-col gap-0.5 md:sticky md:top-0 md:max-h-[calc(85dvh-9rem)] md:overflow-y-auto"
    >
      {documents.length === 0 ? (
        <EmptyState variant="filter" scale="inline" title="当前筛选没有文档" />
      ) : null}
      {documents.map((item) => {
        const active = item.id === activeId;
        return (
          <ButtonPrimitive
            key={item.id}
            aria-current={active ? 'true' : undefined}
            onClick={() => onSelect(item)}
            className={cn(
              'flex w-full min-w-0 flex-col gap-0.5 rounded-item px-2 py-1.5 text-left text-sm transition-colors duration-150 ease-out-soft',
              active
                ? 'bg-selected font-medium text-selected-foreground'
                : 'text-muted-foreground hover:bg-hover hover:text-fg',
            )}
          >
            <span className="truncate" title={item.title}>
              {item.title}
            </span>
            <span className="truncate text-xs">{documentStatusLabel[item.status]}</span>
          </ButtonPrimitive>
        );
      })}
    </nav>
  );
}

export function DocumentMarkdownSection({
  versionId,
  mode,
  markdown,
  isPending,
  isError,
  error,
  onRetry,
}: {
  versionId: string | null;
  mode: 'read' | 'source';
  markdown: string | undefined;
  isPending: boolean;
  isError: boolean;
  error: unknown;
  onRetry: () => void;
}) {
  return (
    <PageSection title="解析正文" divided={false}>
      {!versionId ? (
        <EmptyState
          variant="idle"
          scale="inline"
          icon={<FileText aria-hidden="true" />}
          title="尚未完成解析"
        />
      ) : isPending ? (
        <LoadingState rows={3} />
      ) : isError ? (
        <ErrorState error={error} onRetry={onRetry} />
      ) : markdown ? (
        mode === 'read' ? (
          <Markdown text={stripImageReferences(markdown)} />
        ) : (
          <CodeBlock code={markdown} lineNumbers maxHeight="60vh" copyable={false} />
        )
      ) : null}
    </PageSection>
  );
}

function imageRoleLabel(chunk: KnowledgeChunk): string | null {
  const role = chunk.metadata?.imageRole;
  if (role === 'ocr') return 'OCR';
  if (role === 'caption') return '图片描述';
  if (role === 'vector') return '图片向量';
  return null;
}

function chunkLocatorLabel(chunk: KnowledgeChunk): string | null {
  const locator = locatorLabel(chunk.locator);
  if (locator !== null) return locator;
  if (chunk.pageFrom === null) return null;
  const range = chunk.pageTo !== null && chunk.pageTo !== chunk.pageFrom ? `–${chunk.pageTo}` : '';
  return `第 ${chunk.pageFrom}${range} 页`;
}

export function DocumentTagsAndSummary({
  document,
  canManage,
  summaryVersion,
  tagGenerating,
  summaryGenerating,
  onGenerateTags,
  onGenerateSummary,
}: {
  document: KnowledgeDocument;
  canManage: boolean;
  summaryVersion: boolean;
  tagGenerating: boolean;
  summaryGenerating: boolean;
  onGenerateTags: () => void;
  onGenerateSummary: () => void;
}) {
  const summaryBusy =
    document.summaryStatus === 'pending' || document.summaryStatus === 'generating';

  return (
    <>
      <PageSection title="标签">
        {document.tags.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {document.tags.map((tag) => (
              <span
                key={tag}
                className="rounded-full bg-hover px-2 py-0.5 text-xs text-muted-foreground"
              >
                {tag}
              </span>
            ))}
          </div>
        ) : (
          <EmptyState
            variant="idle"
            scale="inline"
            icon={<Tags aria-hidden="true" />}
            title="暂无标签"
          />
        )}
        {canManage && document.status !== 'disabled' ? (
          <Button
            variant="outline"
            size="sm"
            disabled={tagGenerating}
            aria-busy={tagGenerating}
            onClick={onGenerateTags}
          >
            {tagGenerating ? '生成中…' : document.tags.length > 0 ? '重新生成标签' : 'AI 生成标签'}
          </Button>
        ) : null}
      </PageSection>

      {summaryVersion ? (
        <PageSection title="摘要">
          {summaryBusy ? <LoadingState rows={2} /> : null}
          {document.summary ? (
            <p className="whitespace-pre-wrap text-sm">{document.summary}</p>
          ) : null}
          {document.summaryStatus === 'failed' ? (
            <p role="alert" className="text-sm text-danger">
              {document.summaryError ?? '摘要生成失败'}
            </p>
          ) : null}
          {!document.summary && !summaryBusy && document.summaryStatus !== 'failed' ? (
            <EmptyState
              variant="idle"
              scale="inline"
              icon={<FileText aria-hidden="true" />}
              title="尚未生成摘要"
            />
          ) : null}
          <div className="flex flex-wrap items-center gap-3">
            {canManage && document.status !== 'disabled' ? (
              <Button
                variant="outline"
                size="sm"
                disabled={summaryGenerating || summaryBusy}
                aria-busy={summaryGenerating || summaryBusy}
                onClick={onGenerateSummary}
              >
                {summaryBusy
                  ? '生成中…'
                  : document.summaryStatus === 'ready'
                    ? '重新生成'
                    : document.summaryStatus === 'failed'
                      ? '重试'
                      : '生成摘要'}
              </Button>
            ) : null}
            {document.summaryGeneratedAt ? (
              <span className="text-xs text-muted-foreground">
                生成于 {formatRelative(document.summaryGeneratedAt)}
              </span>
            ) : null}
          </div>
        </PageSection>
      ) : null}
    </>
  );
}

export function DocumentImagesSection({
  versionId,
  images,
  isPending,
  isError,
  error,
  onRetry,
}: {
  versionId: string;
  images: KnowledgeVersionImage[];
  isPending: boolean;
  isError: boolean;
  error: unknown;
  onRetry: () => void;
}) {
  return (
    <PageSection title="图片">
      <ListStateBoundary
        isLoading={isPending}
        error={isError ? error : undefined}
        onRetry={onRetry}
        loadingRows={2}
        isEmpty={images.length === 0}
        empty={{ scale: 'inline', icon: <Image aria-hidden="true" />, title: '未提取到图片' }}
      >
        <ul className="grid gap-3 sm:grid-cols-2">
          {images.map((image) => (
            <li key={image.name} className="flex min-w-0 flex-col gap-1">
              <KnowledgeImage
                versionId={versionId}
                name={image.name}
                alt={`第 ${image.page} 页的图片 ${image.name}`}
                className="max-h-64 w-full rounded-card border border-line object-contain"
              />
              <span className="truncate text-xs text-muted-foreground">
                第 {image.page} 页 · {image.name}
              </span>
            </li>
          ))}
        </ul>
      </ListStateBoundary>
    </PageSection>
  );
}

export function DocumentChunksSection({
  versionId,
  isCurrent,
  canManage,
  chunks,
  isPending,
  isError,
  error,
  hasNextPage,
  isFetchingNextPage,
  togglePending,
  deletePending,
  onRetry,
  onFetchNext,
  onAdd,
  onToggle,
  onEdit,
  onDelete,
}: {
  versionId: string | null;
  isCurrent: boolean;
  canManage: boolean;
  chunks: KnowledgeChunk[];
  isPending: boolean;
  isError: boolean;
  error: unknown;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  togglePending: boolean;
  deletePending: boolean;
  onRetry: () => void;
  onFetchNext: () => void;
  onAdd: () => void;
  onToggle: (chunk: KnowledgeChunk) => void;
  onEdit: (chunk: KnowledgeChunk) => void;
  onDelete: (chunk: KnowledgeChunk) => void;
}) {
  return (
    <PageSection title="分块">
      {versionId && !isCurrent ? (
        <p className="text-sm text-muted-foreground">历史版本只读；切回当前版本后可编辑分块。</p>
      ) : null}
      {versionId && isCurrent && canManage ? (
        <Button variant="outline" size="sm" className="self-start" onClick={onAdd}>
          <Plus data-icon="inline-start" aria-hidden="true" /> 新增分块
        </Button>
      ) : null}
      {!versionId ? (
        <EmptyState
          variant="idle"
          scale="inline"
          icon={<Layers aria-hidden="true" />}
          title="尚未切分分块"
        />
      ) : isPending ? (
        <LoadingState rows={3} />
      ) : isError ? (
        <ErrorState error={error} onRetry={onRetry} />
      ) : chunks.length === 0 ? (
        <EmptyState
          variant="idle"
          scale="inline"
          icon={<Layers aria-hidden="true" />}
          title="尚未切分分块"
        />
      ) : (
        <ul className="flex flex-col">
          {chunks.map((chunk, index) => {
            const locator = chunkLocatorLabel(chunk);
            const label = imageRoleLabel(chunk) ?? chunk.kind;
            return (
              <li
                key={chunk.id}
                className="flex min-w-0 items-start gap-3 border-b py-3 last:border-b-0"
              >
                <span className="w-6 shrink-0 pt-0.5 text-right font-mono text-2xs text-muted-foreground">
                  {index + 1}
                </span>
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    {chunk.heading ? (
                      <span className="min-w-0 truncate text-xs font-medium text-fg">
                        {chunk.heading}
                      </span>
                    ) : null}
                    {chunk.editedByUser ? <StatusBadge tone="warn">人工编辑</StatusBadge> : null}
                    {!chunk.enabled ? <StatusBadge tone="outline">已停用</StatusBadge> : null}
                    <span className="text-2xs text-muted-foreground">
                      {locator === null ? label : `${label} · ${locator}`}
                    </span>
                  </div>
                  <p className="line-clamp-3 text-sm text-muted-foreground">{chunk.content}</p>
                </div>
                {canManage ? (
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={`${chunk.enabled ? '停用' : '启用'}分块 ${index + 1}`}
                      disabled={togglePending || !isCurrent}
                      onClick={() => onToggle(chunk)}
                    >
                      {chunk.enabled ? '停用' : '启用'}
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`编辑分块 ${index + 1}`}
                      disabled={!isCurrent}
                      onClick={() => onEdit(chunk)}
                    >
                      <Pencil />
                    </Button>
                    <Button
                      variant="destructive"
                      size="icon-sm"
                      aria-label={`删除分块 ${index + 1}`}
                      disabled={deletePending || !isCurrent}
                      onClick={() => onDelete(chunk)}
                    >
                      <Trash2 />
                    </Button>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      {hasNextPage ? (
        <Button
          variant="outline"
          size="sm"
          className="self-start"
          disabled={isFetchingNextPage}
          aria-busy={isFetchingNextPage}
          onClick={onFetchNext}
        >
          {isFetchingNextPage ? '加载中…' : '加载更多分块'}
        </Button>
      ) : null}
    </PageSection>
  );
}
