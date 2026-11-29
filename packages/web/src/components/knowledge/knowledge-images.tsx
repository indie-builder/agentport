import type { KnowledgeImageAsset } from '@agentport/contract/knowledge';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { Image } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { formatRelative } from '../../lib/format.js';
import { useKnowledgeImages } from '../../lib/queries.js';
import { useDebouncedValue } from '../../lib/use-debounced-value.js';
import { CursorListFooter } from '../cursor-list-footer.js';
import { FormDialog } from '../form-fields.js';
import { ListStateBoundary } from '../list-scaffold.js';
import { PageToolbar } from '../page.js';
import { SearchInput } from '../search-input.js';
import { Button } from '../ui/button.js';
import { KnowledgeImage } from './knowledge-hit-dialog.js';

export function ImagesTab({
  baseId,
  onOpenDocument,
}: {
  baseId: string;
  onOpenDocument?: (documentId: string) => void;
}) {
  const [query, setQuery] = useState('');
  const settledQuery = useDebouncedValue(query.trim(), 300);
  const images = useKnowledgeImages(baseId, { q: settledQuery });
  const items = Array.from(
    new Map(
      (images.data?.pages.flatMap((page) => page.items) ?? []).map(
        (asset) => [`${asset.versionId}:${asset.name}`, asset] as const,
      ),
    ).values(),
  );
  const [active, setActive] = useState<KnowledgeImageAsset | null>(null);
  const [trigger, setTrigger] = useState<HTMLElement | null>(null);

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <PageToolbar>
        <SearchInput
          label="搜索图片"
          placeholder="按描述或 OCR 文本搜索图片…"
          value={query}
          onChange={setQuery}
          maxLength={200}
          className="w-72"
        />
        <span role="status" className="ml-auto text-xs text-muted-foreground">
          {images.isPending
            ? '加载中…'
            : images.hasNextPage
              ? `已加载 ${items.length} 张图片`
              : `共 ${items.length} 张图片`}
        </span>
      </PageToolbar>

      <ListStateBoundary
        isLoading={images.isPending}
        error={images.isError && !images.isFetchNextPageError ? images.error : undefined}
        onRetry={() => void images.refetch()}
        loadingLayout="cards"
        loadingRows={8}
        isEmpty={images.isSuccess && items.length === 0}
        isFiltered={settledQuery !== ''}
        activeFilters={
          settledQuery === ''
            ? undefined
            : [{ key: 'q', label: '关键词', value: settledQuery, onRemove: () => setQuery('') }]
        }
        empty={{
          icon: <Image aria-hidden="true" />,
          title: '还没有可浏览的图片',
          description: '上传含图片的文档并开启图片处理后，提取的图片会展示在这里。',
        }}
        filteredEmpty={{
          title: `未找到与「${settledQuery}」匹配的图片`,
          action: (
            <Button variant="outline" size="sm" onClick={() => setQuery('')}>
              清除搜索
            </Button>
          ),
        }}
      >
        <ul className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,180px),1fr))] gap-4 pt-2">
          {items.map((asset) => (
            <li key={`${asset.versionId}:${asset.name}`}>
              <div
                data-hover="lift"
                className="cds-card-surface relative flex flex-col overflow-hidden rounded-card bg-card"
              >
                <div className="h-36 overflow-hidden bg-sunken">
                  <LazyKnowledgeImage
                    versionId={asset.versionId}
                    name={asset.name}
                    alt={imageAlt(asset)}
                    className="h-full w-full object-cover"
                  />
                </div>
                <div className="flex min-w-0 items-center justify-between gap-2 px-3 py-2">
                  <span
                    className="min-w-0 flex-1 truncate text-xs font-medium text-fg"
                    title={asset.documentTitle}
                  >
                    {asset.documentTitle}
                  </span>
                  {asset.page === null ? null : (
                    <span className="shrink-0 rounded-tag bg-sunken px-1.5 py-0.5 text-2xs text-muted-foreground">
                      第 {asset.page} 页
                    </span>
                  )}
                </div>
                <ButtonPrimitive
                  aria-label={`查看 ${asset.documentTitle}${imagePageLabel(asset)} 的图片：${asset.name}`}
                  onClick={(event) => {
                    setTrigger(event.currentTarget);
                    setActive(asset);
                  }}
                  className="absolute inset-0 rounded-card focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
                />
              </div>
            </li>
          ))}
        </ul>
      </ListStateBoundary>

      <CursorListFooter
        query={images}
        label="图片"
        errorTitle="更多图片没有加载出来"
        className="justify-start"
      />

      {active === null ? null : (
        <ImageDialog
          asset={active}
          onClose={() => setActive(null)}
          finalFocus={() => (trigger?.isConnected ? trigger : null)}
          {...(onOpenDocument === undefined ? {} : { onOpenDocument })}
        />
      )}
    </div>
  );
}

function imagePageLabel(asset: KnowledgeImageAsset): string {
  return asset.page === null ? '' : ` 第 ${asset.page} 页`;
}

function imageAlt(asset: KnowledgeImageAsset): string {
  if (asset.caption) return asset.caption;
  return `${asset.documentTitle}${imagePageLabel(asset)} · ${asset.name}`;
}

function LazyKnowledgeImage({
  versionId,
  name,
  alt,
  className,
}: {
  versionId: string;
  name: string;
  alt: string;
  className: string;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const [near, setNear] = useState(false);

  useEffect(() => {
    const element = ref.current;
    if (element === null) return;
    const observer = new IntersectionObserver(
      ([entry]) => setNear(entry?.isIntersecting === true),
      { rootMargin: '200px 0px' },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  return (
    <span ref={ref} className="block h-full w-full">
      {near ? (
        <KnowledgeImage versionId={versionId} name={name} alt={alt} className={className} />
      ) : null}
    </span>
  );
}

function ImageDialog({
  asset,
  onClose,
  onOpenDocument,
  finalFocus,
}: {
  asset: KnowledgeImageAsset;
  onClose: () => void;
  onOpenDocument?: (documentId: string) => void;
  finalFocus: () => HTMLElement | null;
}) {
  return (
    <FormDialog
      title={asset.documentTitle}
      size="xl"
      readOnly
      finalFocus={finalFocus}
      onClose={onClose}
      footer={
        onOpenDocument === undefined
          ? null
          : (controls) => (
              <div className="flex justify-end">
                <Button
                  onClick={() => {
                    controls.finish();
                    onOpenDocument(asset.documentId);
                  }}
                >
                  查看文档
                </Button>
              </div>
            )
      }
    >
      <KnowledgeImage
        versionId={asset.versionId}
        name={asset.name}
        alt={imageAlt(asset)}
        className="max-h-[60vh] w-full rounded-card border border-line object-contain"
      />
      <div className="flex min-w-0 flex-wrap items-center gap-3 text-xs text-muted-foreground">
        {asset.page === null ? null : <span>第 {asset.page} 页</span>}
        <span>{asset.mimeType}</span>
        <span>{formatRelative(asset.createdAt)}</span>
      </div>
      {asset.caption === null ? null : <p className="text-sm text-fg">{asset.caption}</p>}
      {asset.ocrText === null ? null : (
        <div className="flex min-w-0 flex-col gap-1">
          <span className="text-xs font-medium text-fg">OCR 文本</span>
          <p className="max-h-48 overflow-y-auto break-words whitespace-pre-wrap text-sm text-muted-foreground">
            {asset.ocrText}
          </p>
        </div>
      )}
    </FormDialog>
  );
}
