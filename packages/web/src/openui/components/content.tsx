import { isSafeOpenUrl } from '@agentport/shared';
import { useIsStreaming, useStateField } from '@openuidev/react-lang';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { type CSSProperties, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Markdown } from '../../components/markdown.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog.js';
import { Skeleton } from '../../components/ui/skeleton.js';
import { cn } from '../../lib/cn.js';
import {
  type CardSource,
  CardSourceContext,
  keyedBy,
  type RenderProps,
  ValueText,
} from './shared.js';

const CITATION_RE = /(?<![[\\\]])\[(\d+)\](?![([:\]])/g;

function replaceCitationsInProse(segment: string, sources: readonly CardSource[]): string {
  return segment.replace(CITATION_RE, (match, digits: string) => {
    const index = Number(digits) - 1;
    const source = Number.isInteger(index) && index >= 0 ? sources[index] : undefined;
    if (!source) return match;
    if (!source.url || !isSafeOpenUrl(source.url)) return `[${digits}]`;
    const href = new URL(source.url).href
      .replaceAll('(', '%28')
      .replaceAll(')', '%29')
      .replaceAll('"', '%22');
    const title = (source.title || source.sourceName)
      .replaceAll('\\', '\\\\')
      .replaceAll('"', '\\"')
      .replace(/\s+/g, ' ')
      .trim();
    return title ? `[\\[${digits}\\]](${href} "${title}")` : `[\\[${digits}\\]](${href})`;
  });
}

function formatTextWithCitations(text: string, sources: readonly CardSource[]): string {
  if (sources.length === 0 || !text.includes('[')) return text;
  let out = '';
  let i = 0;
  let proseFrom = 0;
  const flush = (end: number) => {
    if (end > proseFrom) out += replaceCitationsInProse(text.slice(proseFrom, end), sources);
  };
  while (i < text.length) {
    const fence =
      i === 0 || text[i - 1] === '\n' ? /^ {0,3}(`{3,}|~{3,})/.exec(text.slice(i)) : null;
    if (fence) {
      flush(i);
      const nl = text.indexOf('\n', i);
      if (nl === -1) return out + text.slice(i);
      const f = fence[1] ?? '```';
      const m = new RegExp(`\\n {0,3}${f[0] ?? '`'}{${f.length},}[ \\t]*\\r?(?=\\n|$)`).exec(
        text.slice(nl),
      );
      const rawEnd = m ? nl + m.index + m[0].length : text.length;
      const end = rawEnd < text.length && text[rawEnd] === '\n' ? rawEnd + 1 : rawEnd;
      out += text.slice(i, end);
      i = proseFrom = end;
    } else if (text[i] === '`') {
      let tEnd = i;
      while (text[tEnd] === '`') tEnd += 1;
      let s = tEnd;
      let close = -1;
      while (s < text.length) {
        const p = text.indexOf('`', s);
        if (p === -1) break;
        let e = p;
        while (text[e] === '`') e += 1;
        if (e - p === tEnd - i) {
          close = e;
          break;
        }
        s = e;
      }
      if (close !== -1) {
        flush(i);
        out += text.slice(i, close);
        i = proseFrom = close;
      } else i = tEnd;
    } else i += 1;
  }
  flush(text.length);
  return out;
}

const CONTENT_SIZES = {
  small: 'text-sm text-muted-foreground',
  default: 'text-base text-fg',
  large: 'text-lg text-fg',
  'small-heavy': 'text-sm font-medium text-fg',
  'large-heavy': 'text-lg font-semibold text-fg',
} as const;

export function TextContentRenderer({ props }: RenderProps<{ text: string; size?: string }>) {
  const streaming = useIsStreaming();
  const sources = useContext(CardSourceContext);
  const rawText = String(props.text ?? '');
  const text = useMemo(() => formatTextWithCitations(rawText, sources), [rawText, sources]);
  const size = (props.size ?? 'default') as keyof typeof CONTENT_SIZES;
  return (
    <div className={cn('min-w-0', CONTENT_SIZES[size] ?? CONTENT_SIZES.default)}>
      <Markdown text={text} streaming={streaming} presentation="inherit" />
    </div>
  );
}

const MD_VARIANTS = {
  clear: '',
  card: 'cds-card-surface rounded-card bg-surface p-3',
  sunk: 'rounded-card bg-sunken p-3',
} as const;

export function MarkDownRenderer({
  props,
}: RenderProps<{ textMarkdown: string; variant?: keyof typeof MD_VARIANTS }>) {
  const streaming = useIsStreaming();
  return (
    <div className={cn('min-w-0 text-base text-fg', MD_VARIANTS[props.variant ?? 'clear'])}>
      <Markdown
        text={String(props.textMarkdown ?? '')}
        streaming={streaming}
        presentation="inherit"
      />
    </div>
  );
}

const TONE_CLASSES = {
  info: 'text-fg',
  neutral: 'text-muted-foreground',
  success: 'text-success',
  warning: 'text-warning',
  error: 'text-danger',
  danger: 'text-danger',
} as const;

export function Callout({
  props,
}: RenderProps<{
  variant: 'info' | 'neutral' | 'success' | 'warning' | 'error';
  title: string;
  description: string;
  visible?: unknown;
}>) {
  const streaming = useIsStreaming();
  const field = useStateField('visible', props.visible);
  const isVisible = field.isReactive
    ? field.value === true || field.value === 'true'
    : props.visible !== false;
  const setVisibleRef = useRef(field.setValue);
  setVisibleRef.current = field.setValue;

  useEffect(() => {
    if (!field.isReactive || !isVisible) return;
    const timer = setTimeout(() => setVisibleRef.current(false), 3000);
    return () => clearTimeout(timer);
  }, [field.isReactive, isVisible]);

  if (!isVisible) return null;
  return (
    <div className="flex min-w-0 flex-col gap-1 border-l border-line pl-3">
      <span className={cn('text-base font-medium', TONE_CLASSES[props.variant ?? 'neutral'])}>
        {props.title}
      </span>
      <div className="min-w-0 text-base text-fg">
        <Markdown
          text={String(props.description ?? '')}
          streaming={streaming}
          presentation="inherit"
        />
      </div>
    </div>
  );
}

export const TextCallout = ({
  props,
}: RenderProps<{
  variant?: 'neutral' | 'info' | 'success' | 'warning' | 'danger';
  title?: string;
  description?: string;
}>) => (
  <div
    className={cn(
      'flex min-w-0 flex-wrap items-baseline gap-2 rounded-card bg-chip px-3 py-2 text-base',
      TONE_CLASSES[props.variant ?? 'neutral'],
    )}
  >
    {props.title ? <span className="font-medium">{props.title}</span> : null}
    {props.description ? <span className="min-w-0">{props.description}</span> : null}
  </div>
);

export function CodeBlock({ props }: RenderProps<{ language: string; codeString: string }>) {
  const streaming = useIsStreaming();
  const code = String(props.codeString ?? '');
  let longest = 0;
  for (const match of code.matchAll(/`+/g)) longest = Math.max(longest, match[0].length);
  const fence = '`'.repeat(Math.max(3, longest + 1));
  const language = String(props.language ?? '').replace(/[^\w+#.-]/g, '');
  return <Markdown text={`${fence}${language}\n${code}\n${fence}`} streaming={streaming} />;
}

const TAG_TONES = {
  neutral: 'default',
  info: 'outline',
  success: 'success',
  warning: 'warn',
  danger: 'danger',
} as const;
const TAG_SIZES = {
  sm: 'h-5 px-1.5 text-xs gap-1',
  md: 'h-6 px-2 text-sm gap-1.5',
  lg: 'h-7 px-2.5 text-base gap-1.5',
} as const;

export const Tag = ({
  props,
  renderNode,
}: RenderProps<{
  text: string;
  icon?: unknown;
  size?: keyof typeof TAG_SIZES;
  variant?: keyof typeof TAG_TONES;
}>) => (
  <StatusBadge
    tone={TAG_TONES[props.variant ?? 'neutral']}
    className={cn('max-w-full', TAG_SIZES[props.size ?? 'md'])}
  >
    {props.icon ? renderNode(props.icon) : null}
    <span className="truncate">{props.text}</span>
  </StatusBadge>
);

export function TagBlock({
  props,
}: RenderProps<{ tags: string[]; size?: keyof typeof TAG_SIZES }>) {
  const tags = props.tags ?? [];
  if (tags.length === 0) return null;
  const sizeClass = TAG_SIZES[props.size ?? 'md'];
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {keyedBy(tags, (tag) => tag || 'tag').map(({ item: tag, key }) => (
        <StatusBadge key={key} tone="default" className={cn('max-w-full', sizeClass)}>
          <span className="truncate">{tag}</span>
        </StatusBadge>
      ))}
    </div>
  );
}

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
    if (!alt && !fallbackClassName) return null;
    return (
      <div className={fallbackClassName || 'rounded-card bg-sunken p-3'}>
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

const ReservedImage = ({ src, alt }: { src: string; alt: string }) => (
  <FallbackImage
    key={src}
    src={src}
    alt={alt}
    wrapperClassName="aspect-[3/2] w-full overflow-hidden rounded-card bg-sunken"
    className="h-full w-full object-contain"
    fallbackClassName="aspect-[3/2] h-full w-full overflow-y-auto rounded-card bg-sunken p-3"
  />
);

export const ImageRenderer = ({ props }: RenderProps<{ alt: string; src?: string }>) =>
  props.src ? <ReservedImage src={props.src} alt={props.alt ?? ''} /> : null;

export const ImageBlock = ({ props }: RenderProps<{ src: string; alt?: string }>) =>
  props.src ? (
    <FallbackImage
      key={props.src}
      src={props.src}
      alt={props.alt ?? ''}
      className="col-start-1 row-start-1 block h-auto w-full"
      fallbackClassName=""
      withLoadingSkeleton
    />
  ) : null;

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
    (i) => i.src,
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
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded ? '收起' : `查看全部（${images.length} 张）`}
          </Button>
        </div>
      ) : null}
      <Dialog open={activeIndex !== null} onOpenChange={(open) => !open && setPreviewIndex(null)}>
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

export const ImageTextLarge = ({
  props,
}: RenderProps<{ src: string; alt?: string; title: string; subtitle?: string; bold: boolean }>) =>
  props.src ? (
    <div className="flex min-w-0 flex-col gap-2">
      <ReservedImage src={props.src} alt={props.alt ?? props.title ?? ''} />
      <ValueText value={props.title} subtext={props.subtitle} bold={props.bold} size="sm" />
    </div>
  ) : null;
