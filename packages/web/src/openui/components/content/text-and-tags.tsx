import { useIsStreaming, useStateField } from '@openuidev/react-lang';
import { useContext, useEffect, useMemo, useRef } from 'react';
import { Markdown } from '../../../components/markdown.js';
import { StatusBadge } from '../../../components/status-badge.js';
import { cn } from '../../../lib/cn.js';
import { CardSourceContext, keyedBy, type RenderProps } from '../shared.js';
import { formatTextWithCitations } from './citations.js';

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

const CALLOUT_TONES = {
  info: 'text-fg',
  neutral: 'text-muted-foreground',
  success: 'text-success',
  warning: 'text-warning',
  error: 'text-danger',
} as const;

export function Callout({
  props,
}: RenderProps<{
  variant: keyof typeof CALLOUT_TONES;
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
      <span className={cn('text-base font-medium', CALLOUT_TONES[props.variant ?? 'neutral'])}>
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

const TEXT_CALLOUT_TONES = {
  neutral: 'text-muted-foreground',
  info: 'text-fg',
  success: 'text-success',
  warning: 'text-warning',
  danger: 'text-danger',
} as const;

export function TextCallout({
  props,
}: RenderProps<{
  variant?: keyof typeof TEXT_CALLOUT_TONES;
  title?: string;
  description?: string;
}>) {
  return (
    <div
      className={cn(
        'flex min-w-0 flex-wrap items-baseline gap-2 rounded-card bg-chip px-3 py-2 text-base',
        TEXT_CALLOUT_TONES[props.variant ?? 'neutral'],
      )}
    >
      {props.title ? <span className="font-medium">{props.title}</span> : null}
      {props.description ? <span className="min-w-0">{props.description}</span> : null}
    </div>
  );
}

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

export function Tag({
  props,
  renderNode,
}: RenderProps<{
  text: string;
  icon?: unknown;
  size?: keyof typeof TAG_SIZES;
  variant?: keyof typeof TAG_TONES;
}>) {
  return (
    <StatusBadge
      tone={TAG_TONES[props.variant ?? 'neutral']}
      className={cn('max-w-full', TAG_SIZES[props.size ?? 'md'])}
    >
      {props.icon ? renderNode(props.icon) : null}
      <span className="truncate">{props.text}</span>
    </StatusBadge>
  );
}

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
