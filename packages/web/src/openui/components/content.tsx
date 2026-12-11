import { useIsStreaming, useStateField } from '@openuidev/react-lang';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import * as React from 'react';

import { Markdown } from '../../components/markdown.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog.js';
import { cn } from '../../lib/cn.js';
import {
  type AnyRenderer,
  type CardSource,
  CardSourceContext,
  type RenderProps,
  SafeImage,
  safeUrl,
  uniqueKeys,
  ValueText,
} from './shared.js';

const CONTENT_SIZES = {
  small: 'text-sm text-muted-foreground',
  default: 'text-base text-fg',
  large: 'text-lg text-fg',
  'small-heavy': 'text-sm font-medium text-fg',
  'large-heavy': 'text-lg font-semibold text-fg',
} as const;
const MD_VARIANTS = {
  clear: '',
  card: 'cds-card-surface rounded-card bg-surface p-3',
  sunk: 'rounded-card bg-sunken p-3',
} as const;
const CALLOUT_TONES = {
  info: 'text-fg',
  neutral: 'text-muted-foreground',
  success: 'text-success',
  warning: 'text-warning',
  error: 'text-danger',
  danger: 'text-danger',
} as const;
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
const CITATION_RE = /(?<![[\\\]])\[(\d+)\](?![([:\]])/g;

function replaceCitations(seg: string, sources: readonly CardSource[]) {
  return seg.replace(CITATION_RE, (match, digits: string) => {
    const s = sources[Number(digits) - 1];
    if (!s) return match;
    const url = safeUrl(s.url);
    if (!url) return `[${digits}]`;
    const label = s.title || s.sourceName;
    if (!label) return match;
    const href = new URL(url).href.replaceAll('(', '%28').replaceAll(')', '%29').replaceAll('"', '%22');
    const title = label.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replace(/\s+/g, ' ').trim();
    return title ? `[\\[${digits}\\]](${href} "${title}")` : `[\\[${digits}\\]](${href})`;
  });
}

function formatTextWithCitations(text: string, sources: readonly CardSource[]) {
  if (!sources.length || !text.includes('[')) return text;
  let out = '';
  let start = 0;
  let i = 0;
  const flush = (end: number) => {
    if (end > start) out += replaceCitations(text.slice(start, end), sources);
  };
  while (i < text.length) {
    const fence = i === 0 || text[i - 1] === '\n' ? /^ {0,3}(`{3,}|~{3,})/.exec(text.slice(i))?.[1] : undefined;
    if (fence) {
      flush(i);
      const nl = text.indexOf('\n', i);
      if (nl === -1) return out + text.slice(i);
      const m = new RegExp(`^ {0,3}${fence[0]}{${fence.length},}[ \\t]*\\r?$`, 'm').exec(text.slice(nl + 1));
      const end = m
        ? nl + 1 + m.index + m[0].length + (text[nl + 1 + m.index + m[0].length] === '\n' ? 1 : 0)
        : text.length;
      out += text.slice(i, end);
      start = i = end;
      continue;
    }
    if (text[i] === '`') {
      let tickEnd = i;
      while (text[tickEnd] === '`') tickEnd++;
      const len = tickEnd - i;
      let cur = tickEnd;
      let close = -1;
      while ((cur = text.indexOf('`', cur)) !== -1) {
        let runEnd = cur;
        while (text[runEnd] === '`') runEnd++;
        if (runEnd - cur === len) {
          close = runEnd;
          break;
        }
        cur = runEnd;
      }
      if (close !== -1) {
        flush(i);
        out += text.slice(i, close);
        start = i = close;
      } else i = tickEnd;
      continue;
    }
    i++;
  }
  flush(text.length);
  return out;
}

function TextContent({ props }: RenderProps<{ text: string; size?: string }>) {
  const streaming = useIsStreaming();
  const sources = React.useContext(CardSourceContext);
  const raw = String(props.text ?? '');
  const text = React.useMemo(() => formatTextWithCitations(raw, sources), [raw, sources]);
  return (
    <div
      className={cn(
        'min-w-0',
        CONTENT_SIZES[(props.size ?? 'default') as keyof typeof CONTENT_SIZES] ?? CONTENT_SIZES.default,
      )}
    >
      <Markdown text={text} streaming={streaming} presentation="inherit" />
    </div>
  );
}

function Callout({
  props,
}: RenderProps<{ variant: keyof typeof CALLOUT_TONES; title: string; description: string; visible?: unknown }>) {
  const streaming = useIsStreaming();
  const field = useStateField('visible', props.visible);
  const visible = field.isReactive ? field.value === true || field.value === 'true' : props.visible !== false;
  const setRef = React.useRef(field.setValue);
  setRef.current = field.setValue;
  React.useEffect(() => {
    if (!field.isReactive || !visible) return;
    const t = setTimeout(() => setRef.current(false), 3000);
    return () => clearTimeout(t);
  }, [field.isReactive, visible]);
  if (!visible) return null;
  return (
    <div className="flex min-w-0 flex-col gap-1 border-l border-line pl-3">
      <span className={cn('text-base font-medium', CALLOUT_TONES[props.variant ?? 'neutral'])}>{props.title}</span>
      <div className="min-w-0 text-base text-fg">
        <Markdown text={String(props.description ?? '')} streaming={streaming} presentation="inherit" />
      </div>
    </div>
  );
}

function ImageGallery({ props }: RenderProps<{ images: Array<{ src: string; alt?: string; details?: string }> }>) {
  const images = (props.images ?? []).filter((img) => img?.src);
  const [expanded, setExpanded] = React.useState(false);
  const [previewIdx, setPreviewIdx] = React.useState<number | null>(null);
  if (!images.length) return null;
  const visible = expanded ? images : images.slice(0, 5);
  const keys = uniqueKeys(visible, (img) => img.src);
  const activeIdx = previewIdx !== null && previewIdx >= 0 && previewIdx < images.length ? previewIdx : null;
  const active = activeIdx !== null ? images[activeIdx] : undefined;
  const step = (d: number) => activeIdx !== null && setPreviewIdx((activeIdx + d + images.length) % images.length);
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
        {visible.map((img, i) => (
          <figure key={keys[i]} className="min-w-0">
            <Button
              type="button"
              variant="plain"
              size="none"
              aria-label={img.alt ? `预览 ${img.alt}` : `预览第 ${i + 1} 张图片`}
              onClick={() => setPreviewIdx(i)}
              className="block w-full"
            >
              <SafeImage key={img.src} src={img.src} alt={img.alt ?? ''} variant="thumb" />
            </Button>
            {img.details ? <figcaption className="mt-1 text-xs text-muted-foreground">{img.details}</figcaption> : null}
          </figure>
        ))}
      </div>
      {images.length > 5 ? (
        <div className="flex justify-start">
          <Button type="button" variant="outline" size="sm" onClick={() => setExpanded((v) => !v)}>
            {expanded ? '收起' : `查看全部（${images.length} 张）`}
          </Button>
        </div>
      ) : null}
      <Dialog open={activeIdx !== null} onOpenChange={(o) => !o && setPreviewIdx(null)}>
        <DialogContent className="sm:max-w-2xl">
          {active && activeIdx !== null ? (
            <>
              <DialogHeader>
                <DialogTitle>{active.alt || `图片 ${activeIdx + 1} / ${images.length}`}</DialogTitle>
                <DialogDescription>
                  {active.details || `第 ${activeIdx + 1} 张，共 ${images.length} 张`}
                </DialogDescription>
              </DialogHeader>
              <SafeImage key={active.src} src={active.src} alt={active.alt ?? ''} variant="preview" />
              {images.length > 1 ? (
                <div className="flex items-center justify-between gap-2">
                  <Button type="button" variant="outline" size="sm" onClick={() => step(-1)}>
                    <ChevronLeft aria-hidden="true" />
                    上一张
                  </Button>
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {activeIdx + 1} / {images.length}
                  </span>
                  <Button type="button" variant="outline" size="sm" onClick={() => step(1)}>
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

const imgNode =
  (variant: 'reserved' | 'block'): AnyRenderer =>
  ({ props }: RenderProps<{ src?: string; alt?: string }>) =>
    props.src ? <SafeImage key={props.src} src={props.src} alt={props.alt ?? ''} variant={variant} /> : null;

export const CONTENT_RENDERERS: Record<string, AnyRenderer> = {
  TextContent,
  MarkDownRenderer: ({ props }: RenderProps<{ textMarkdown: string; variant?: keyof typeof MD_VARIANTS }>) => (
    <div className={cn('min-w-0 text-base text-fg', MD_VARIANTS[props.variant ?? 'clear'])}>
      <Markdown text={String(props.textMarkdown ?? '')} streaming={useIsStreaming()} presentation="inherit" />
    </div>
  ),
  Callout,
  TextCallout: ({
    props,
  }: RenderProps<{ variant?: keyof typeof CALLOUT_TONES; title?: string; description?: string }>) => (
    <div
      className={cn(
        'flex min-w-0 flex-wrap items-baseline gap-2 rounded-card bg-chip px-3 py-2 text-base',
        CALLOUT_TONES[props.variant ?? 'neutral'],
      )}
    >
      {props.title ? <span className="font-medium">{props.title}</span> : null}
      {props.description ? <span className="min-w-0">{props.description}</span> : null}
    </div>
  ),
  CodeBlock: ({ props }: RenderProps<{ language: string; codeString: string }>) => {
    const code = String(props.codeString ?? '');
    const fence = '`'.repeat(Math.max(3, Math.max(0, ...Array.from(code.matchAll(/`+/g), (m) => m[0].length)) + 1));
    return (
      <Markdown
        text={`${fence}${String(props.language ?? '').replace(/[^\w+#.-]/g, '')}\n${code}\n${fence}`}
        streaming={useIsStreaming()}
      />
    );
  },
  Image: imgNode('reserved'),
  ImageBlock: imgNode('block'),
  ImageGallery,
  ImageText: ({
    props,
  }: RenderProps<{
    src: string;
    alt?: string;
    title: string;
    subtitle?: string;
    bold: boolean;
    layout: 'horizontal' | 'vertical';
    imageSize?: number;
  }>) => {
    if (!props.src) return null;
    const vertical = props.layout === 'vertical';
    return (
      <div className={cn('flex min-w-0 gap-3', vertical ? 'flex-col items-start' : 'items-center')}>
        <SafeImage
          key={props.src}
          src={props.src}
          alt={props.alt ?? props.title ?? ''}
          variant="icon"
          className="size-(--media-size)"
          style={{ '--media-size': `${props.imageSize ?? 40}px` } as React.CSSProperties}
        />
        <ValueText value={props.title} subtext={props.subtitle} bold={props.bold} size={vertical ? 'sm' : 'xs'} />
      </div>
    );
  },
  ImageTextLarge: ({
    props,
  }: RenderProps<{ src: string; alt?: string; title: string; subtitle?: string; bold: boolean }>) =>
    props.src ? (
      <div className="flex min-w-0 flex-col gap-2">
        <SafeImage key={props.src} src={props.src} alt={props.alt ?? props.title ?? ''} variant="reserved" />
        <ValueText value={props.title} subtext={props.subtitle} bold={props.bold} size="sm" />
      </div>
    ) : null,
  Tag: ({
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
  ),
  TagBlock: ({ props }: RenderProps<{ tags: string[]; size?: keyof typeof TAG_SIZES }>) => {
    const tags = props.tags ?? [];
    if (!tags.length) return null;
    const keys = uniqueKeys(tags, (t) => t);
    const cls = cn('max-w-full', TAG_SIZES[props.size ?? 'md']);
    return (
      <div className="flex flex-wrap items-center gap-1.5">
        {tags.map((tag, i) => (
          <StatusBadge key={keys[i]} tone="default" className={cls}>
            <span className="truncate">{tag}</span>
          </StatusBadge>
        ))}
      </div>
    );
  },
};
