import { ChevronLeft, ChevronRight } from 'lucide-react';
import { type CSSProperties, useState } from 'react';
import { Button } from '../../../components/ui/button.js';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../../../components/ui/dialog.js';
import { Skeleton } from '../../../components/ui/skeleton.js';
import { cn } from '../../../lib/cn.js';
import { keyedBy, type RenderProps, ValueText } from '../shared.js';

function FallbackImage({
  src,
  alt,
  className,
  fallbackClassName,
  textClassName = 'text-xs',
  wrapperClassName,
  lazy = true,
  withLoadingSkeleton = false,
}: {
  src: string;
  alt: string;
  className: string;
  fallbackClassName: string;
  textClassName?: string;
  wrapperClassName?: string;
  lazy?: boolean;
  withLoadingSkeleton?: boolean;
}) {
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  if (failed) {
    if (!fallbackClassName) {
      return alt ? (
        <p className="rounded-card bg-sunken p-3 text-center text-xs text-muted-foreground [overflow-wrap:anywhere]">
          {alt}
        </p>
      ) : null;
    }
    return (
      <div className={fallbackClassName}>
        {alt ? (
          <span
            className={cn(
              'block text-center text-muted-foreground [overflow-wrap:anywhere]',
              textClassName,
            )}
          >
            {alt}
          </span>
        ) : null}
      </div>
    );
  }
  const img = (
    <img
      src={src}
      alt={alt}
      {...(lazy ? { loading: 'lazy' as const } : {})}
      onLoad={withLoadingSkeleton ? () => setLoaded(true) : undefined}
      onError={() => setFailed(true)}
      className={className}
    />
  );
  if (withLoadingSkeleton) {
    return (
      <div className="grid min-w-0 overflow-hidden rounded-card">
        {!loaded ? (
          <Skeleton
            role="status"
            aria-busy="true"
            aria-label="图片加载中"
            className="col-start-1 row-start-1 h-48 w-full rounded-card"
          />
        ) : null}
        {img}
      </div>
    );
  }
  return wrapperClassName ? <div className={wrapperClassName}>{img}</div> : img;
}

function ReservedImage({ src, alt }: { src: string; alt: string }) {
  return (
    <FallbackImage
      key={src}
      src={src}
      alt={alt}
      wrapperClassName="aspect-[3/2] w-full overflow-hidden rounded-card bg-sunken"
      className="h-full w-full object-contain"
      fallbackClassName="aspect-[3/2] h-full w-full overflow-y-auto rounded-card bg-sunken p-3"
    />
  );
}

export function ImageRenderer({ props }: RenderProps<{ alt: string; src?: string }>) {
  return props.src ? <ReservedImage src={props.src} alt={props.alt ?? ''} /> : null;
}

export function ImageBlock({ props }: RenderProps<{ src: string; alt?: string }>) {
  if (!props.src) return null;
  return (
    <FallbackImage
      key={props.src}
      src={props.src}
      alt={props.alt ?? ''}
      className="col-start-1 row-start-1 block h-auto w-full"
      fallbackClassName=""
      withLoadingSkeleton
    />
  );
}

const MAX_GRID_IMAGES = 5;

export function ImageGallery({
  props,
}: RenderProps<{ images: Array<{ src: string; alt?: string; details?: string }> }>) {
  const images = (props.images ?? []).filter((image) => image?.src);
  const [expanded, setExpanded] = useState(false);
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);
  if (images.length === 0) return null;

  const visibleEntries = keyedBy(
    expanded ? images : images.slice(0, MAX_GRID_IMAGES),
    (image) => image.src,
  );
  const activeIndex =
    previewIndex !== null && previewIndex >= 0 && previewIndex < images.length
      ? previewIndex
      : null;
  const activeImage = activeIndex !== null ? images[activeIndex] : undefined;

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
        {visibleEntries.map(({ item: image, key }, index) => (
          <figure key={key} className="min-w-0">
            <Button
              type="button"
              variant="plain"
              size="none"
              aria-label={image.alt ? `预览 ${image.alt}` : `预览第 ${index + 1} 张图片`}
              onClick={() => setPreviewIndex(index)}
              className="block w-full"
            >
              <FallbackImage
                key={image.src}
                src={image.src}
                alt={image.alt ?? ''}
                className="aspect-square w-full rounded-card object-cover"
                fallbackClassName="flex aspect-square w-full items-center justify-center overflow-y-auto rounded-card bg-sunken p-3"
              />
            </Button>
            {image.details ? (
              <figcaption className="mt-1 text-xs text-muted-foreground">
                {image.details}
              </figcaption>
            ) : null}
          </figure>
        ))}
      </div>
      {images.length > MAX_GRID_IMAGES ? (
        <div className="flex justify-start">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setExpanded((previous) => !previous)}
          >
            {expanded ? '收起' : `查看全部（${images.length} 张）`}
          </Button>
        </div>
      ) : null}
      <Dialog
        open={activeIndex !== null}
        onOpenChange={(open) => {
          if (!open) setPreviewIndex(null);
        }}
      >
        <DialogContent className="sm:max-w-2xl">
          {activeImage && activeIndex !== null ? (
            <>
              <DialogHeader>
                <DialogTitle>
                  {activeImage.alt || `图片 ${activeIndex + 1} / ${images.length}`}
                </DialogTitle>
                <DialogDescription>
                  {activeImage.details || `第 ${activeIndex + 1} 张，共 ${images.length} 张`}
                </DialogDescription>
              </DialogHeader>
              <FallbackImage
                key={activeImage.src}
                src={activeImage.src}
                alt={activeImage.alt ?? ''}
                lazy={false}
                wrapperClassName="flex max-h-[65vh] w-full items-center justify-center overflow-hidden rounded-card bg-sunken"
                className="max-h-[65vh] w-auto max-w-full object-contain"
                fallbackClassName="flex min-h-48 w-full items-center justify-center rounded-card bg-sunken p-4"
                textClassName="text-sm"
              />
              {images.length > 1 ? (
                <div className="flex items-center justify-between gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() =>
                      setPreviewIndex((activeIndex - 1 + images.length) % images.length)
                    }
                  >
                    <ChevronLeft aria-hidden="true" />
                    上一张
                  </Button>
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {activeIndex + 1} / {images.length}
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setPreviewIndex((activeIndex + 1) % images.length)}
                  >
                    下一张
                    <ChevronRight aria-hidden="true" />
                  </Button>
                </div>
              ) : null}
            </>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}

export function ImageText({
  props,
}: RenderProps<{
  src: string;
  alt?: string;
  title: string;
  subtitle?: string;
  bold: boolean;
  layout: 'horizontal' | 'vertical';
  imageSize?: number;
}>) {
  if (!props.src) return null;
  const vertical = props.layout === 'vertical';
  return (
    <div className={cn('flex min-w-0 gap-3', vertical ? 'flex-col items-start' : 'items-center')}>
      <div
        className="size-(--media-size) shrink-0 overflow-hidden rounded-icon bg-sunken"
        style={{ '--media-size': `${props.imageSize ?? 40}px` } as CSSProperties}
      >
        <img
          src={props.src}
          alt={props.alt ?? props.title ?? ''}
          loading="lazy"
          className="h-full w-full object-cover"
        />
      </div>
      <ValueText
        value={props.title}
        subtext={props.subtitle}
        bold={props.bold}
        size={vertical ? 'sm' : 'xs'}
      />
    </div>
  );
}

export function ImageTextLarge({
  props,
}: RenderProps<{ src: string; alt?: string; title: string; subtitle?: string; bold: boolean }>) {
  if (!props.src) return null;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <ReservedImage src={props.src} alt={props.alt ?? props.title ?? ''} />
      <ValueText value={props.title} subtext={props.subtitle} bold={props.bold} size="sm" />
    </div>
  );
}
