import { isSafeOpenUrl } from '@agentport/shared';
import { useIsStreaming, useTriggerAction } from '@openuidev/react-lang';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { CircleDot, icons, type LucideIcon } from 'lucide-react';
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Markdown } from '../../components/markdown.js';
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from '../../components/ui/accordion.js';
import { Button } from '../../components/ui/button.js';
import { Separator } from '../../components/ui/separator.js';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/tabs.js';
import {
  Timeline,
  TimelineConnector,
  TimelineDescription,
  TimelineItem,
  TimelineMarker,
  type TimelineStatus,
  TimelineTitle,
} from '../../components/ui/timeline.js';
import { cn } from '../../lib/cn.js';
import {
  asArray,
  type CardSource,
  CardSourceContext,
  childItems,
  childProps,
  keyedBy,
  metricTone,
  OpenUICarousel,
  type RenderProps,
  ValueText,
} from './shared.js';

const CATEGORY_FALLBACKS: Record<string, string> = Object.fromEntries(
  'accessibility:Accessibility,account:User,animals:Cat,arrows:ArrowRight,brands:Box,buildings:Building,charts:ChartLine,communication:MessageSquare,connectivity:Wifi,cursors:MousePointer,design:Palette,development:Code,devices:Smartphone,emoji:FaceSlightlySmiling,files:File,finance:DollarSign,food-beverage:CookingPot,gaming:Gamepad,home:House,layout:LayoutGrid,mail:Mail,math:Calculator,medical:HeartPulse,multimedia:ListMusic,nature:TreePine,navigation:MapPin,notifications:Bell,people:Users,photography:Camera,science:Microscope,seasons:Sun,security:Shield,shapes:Circle,shopping:ShoppingCart,social:Share2,sports:Trophy,sustainability:Leaf,text:Type,time:Clock,tools:Wrench,transportation:Car,travel:Plane,weather:Cloud'
    .split(',')
    .map((entry) => entry.split(':') as [string, string]),
);

const lookupIcon = (name: string): LucideIcon | undefined =>
  Object.hasOwn(icons, name) ? icons[name as keyof typeof icons] : undefined;

export function IconRenderer({ props }: RenderProps<{ name: string; category?: string }>) {
  const raw = String(props.name ?? '');
  const pascal = raw
    .trim()
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join('');
  const fallback = props.category
    ? CATEGORY_FALLBACKS[props.category.trim().toLowerCase()]
    : undefined;
  const Icon =
    lookupIcon(pascal) ??
    lookupIcon(raw) ??
    (fallback ? lookupIcon(fallback) : undefined) ??
    lookupIcon('CircleDot') ??
    CircleDot;
  return <Icon aria-hidden="true" />;
}

type TextProps = {
  variant: 'text' | 'number';
  value: string;
  subtext?: string;
  subtextVariant: 'text' | 'number' | 'metric';
  size: 'xs' | 'sm' | 'md' | 'lg';
};

const TextBlock = ({ props, bold }: { props: TextProps; bold: boolean }) => (
  <ValueText
    value={String(props.value ?? '')}
    subtext={props.subtext}
    numeric={props.variant === 'number' || props.subtextVariant === 'number'}
    size={props.size ?? 'md'}
    bold={bold}
    subtextTone={props.subtextVariant === 'metric' ? metricTone(props.subtext) : 'neutral'}
  />
);

export const TextRenderer = ({ props }: RenderProps<TextProps>) => (
  <TextBlock props={props} bold={false} />
);
export const BoldTextRenderer = ({ props }: RenderProps<TextProps>) => (
  <TextBlock props={props} bold />
);

const ICON_BADGE_TONES = {
  neutral: 'bg-chip text-fg',
  info: 'bg-chip text-fg',
  success: 'bg-chip text-success',
  warning: 'bg-chip text-warning',
  danger: 'bg-chip text-danger',
  inverted: 'bg-ink text-primary-foreground',
  filled: 'bg-chip text-fg',
  soft: 'bg-chip text-muted-foreground',
} as const;

export const IconTextRenderer = ({
  props,
  renderNode,
}: RenderProps<{
  icon: unknown;
  iconVariant: keyof typeof ICON_BADGE_TONES;
  iconSize: string;
  title: string;
  subtitle?: string;
  bold: boolean;
  layout: 'horizontal' | 'vertical';
}>) => (
  <div
    className={cn(
      'flex min-w-0 gap-2.5',
      props.layout === 'horizontal' ? 'items-center' : 'flex-col items-start',
    )}
  >
    <span
      className={cn(
        'flex size-8 shrink-0 items-center justify-center rounded-icon',
        ICON_BADGE_TONES[props.iconVariant ?? 'neutral'],
      )}
    >
      {renderNode(props.icon)}
    </span>
    <ValueText
      value={props.title}
      subtext={props.subtitle}
      bold={props.bold}
      size={props.layout === 'horizontal' ? 'xs' : 'sm'}
    />
  </div>
);

const CARD_SURFACE_CLS =
  'cds-card-surface bg-surface has-[.cds-card-surface]:transform-none has-[.cds-card-surface]:bg-transparent has-[.cds-card-surface]:p-0 has-[.cds-card-surface]:shadow-none';

export function CardRenderer({
  props,
  renderNode,
}: RenderProps<{
  children: unknown[];
  sources?: Array<{ url?: string; title: string; sourceName: string }>;
}>) {
  const sources = useMemo<CardSource[]>(
    () =>
      (props.sources ?? []).map((s) => ({
        title: s.title,
        sourceName: s.sourceName,
        ...(s.url && isSafeOpenUrl(s.url) ? { url: s.url } : {}),
      })),
    [props.sources],
  );
  const keyedSources = keyedBy(sources, (s) => s.title || 'src');
  return (
    <div className={cn('flex min-w-0 flex-col gap-4 rounded-card p-3', CARD_SURFACE_CLS)}>
      <CardSourceContext.Provider value={sources}>
        {renderNode(props.children)}
      </CardSourceContext.Provider>
      {keyedSources.length > 0 ? (
        <div className="flex min-w-0 flex-col gap-1 border-t border-line pt-3">
          {keyedSources.map(({ item: s, key }, index) => (
            <div key={key} className="flex min-w-0 items-baseline gap-2 text-sm">
              <span className="shrink-0 tabular-nums text-muted-foreground">{index + 1}</span>
              {s.url ? (
                <a
                  href={s.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="min-w-0 break-words font-medium text-fg underline decoration-line-strong underline-offset-2 hover:decoration-fg"
                >
                  {s.title}
                </a>
              ) : (
                <span className="min-w-0 break-words font-medium text-fg">{s.title}</span>
              )}
              <span className="shrink-0 text-muted-foreground">{s.sourceName}</span>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export const CardHeaderRenderer = ({
  props,
}: RenderProps<{ title?: string; subtitle?: string }>) =>
  props.title || props.subtitle ? (
    <div className="flex min-w-0 flex-col gap-1">
      {props.title ? (
        <h2 className="text-base font-medium break-words text-fg">{props.title}</h2>
      ) : null}
      {props.subtitle ? (
        <p className="text-sm break-words text-muted-foreground">{props.subtitle}</p>
      ) : null}
    </div>
  ) : null;

export const InlineHeaderRenderer = ({
  props,
}: RenderProps<{ heading: string; description?: string }>) =>
  props.heading || props.description ? (
    <div className="flex min-w-0 flex-col gap-0.5">
      <span className="text-base font-medium break-words text-fg">{props.heading}</span>
      {props.description ? (
        <span className="text-sm break-words text-muted-foreground">{props.description}</span>
      ) : null}
    </div>
  ) : null;

export function CarouselRenderer({
  props,
  renderNode,
}: RenderProps<{ children: unknown[][]; variant?: 'card' | 'sunk' }>) {
  const slides = (props.children ?? []).filter((slide) => Array.isArray(slide));
  if (slides.length === 0) return null;
  const slideKey = (slide: unknown[]) => {
    const f = childProps<Record<string, unknown>>(slide[0]);
    const hint = [f?.id, f?.value, f?.trigger, f?.heading, f?.title, f?.label].find(
      (v): v is string => typeof v === 'string' && v.length > 0,
    );
    return (
      hint ??
      (slide
        .map((n) =>
          typeof n === 'object' && n !== null
            ? String((n as { typeName?: unknown }).typeName ?? 'node')
            : typeof n,
        )
        .join('+') ||
        'slide')
    );
  };
  return (
    <OpenUICarousel
      ariaLabel="内容轮播"
      padding="y"
      itemClassName="basis-4/5 @min-[481px]:basis-1/2"
      items={keyedBy(slides, slideKey).map(({ item: slide, key }) => ({
        key,
        node: (
          <div className="h-full px-2">
            <div
              className={cn(
                'flex h-full flex-col gap-3 rounded-card p-3',
                props.variant === 'sunk' ? 'bg-sunken' : CARD_SURFACE_CLS,
              )}
            >
              {renderNode(slide)}
            </div>
          </div>
        ),
      }))}
    />
  );
}

type ListItemProps = {
  title: string;
  subtitle?: string;
  image?: { src: string; alt: string };
  actionLabel?: string;
  action?: unknown;
};

export function ListRenderer({
  props,
}: RenderProps<{ items: unknown[]; variant?: 'number' | 'image'; size?: 'default' | 'small' }>) {
  const trigger = useTriggerAction();
  const streaming = useIsStreaming();
  const rawItems = childItems<ListItemProps>(props.items);
  if (rawItems.length === 0) return null;
  return (
    <ul className="flex min-w-0 flex-col divide-y divide-line">
      {keyedBy(rawItems, (item) => item.title || 'item').map(({ item: p, key }, index) => {
        const clickable = p.action != null && !streaming;
        const content = (
          <>
            {props.variant === 'image' && p.image ? (
              <img
                src={p.image.src}
                alt={p.image.alt}
                loading="lazy"
                className="size-10 shrink-0 rounded-icon object-cover"
              />
            ) : props.variant !== 'image' ? (
              <span className="shrink-0 pt-0.5 font-mono text-xs tabular-nums text-muted-foreground">
                {index + 1}
              </span>
            ) : null}
            <ValueText
              value={p.title}
              subtext={p.subtitle}
              size={props.size === 'small' ? 'xs' : 'sm'}
              className="flex-1"
            />
            {clickable && p.actionLabel ? (
              <span className="shrink-0 text-sm text-muted-foreground">{p.actionLabel}</span>
            ) : null}
          </>
        );
        return (
          <li key={key} className="min-w-0">
            {clickable ? (
              <ButtonPrimitive
                type="button"
                aria-label={p.title}
                className="flex w-full min-w-0 items-start justify-start gap-2.5 rounded-item px-1.5 py-2 text-left text-sm font-normal whitespace-normal outline-none transition-colors duration-150 ease-out-soft hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() =>
                  void trigger(p.title, undefined, p.action as Parameters<typeof trigger>[2])
                }
              >
                {content}
              </ButtonPrimitive>
            ) : (
              <div className="flex min-w-0 items-start gap-2.5 py-2">{content}</div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

export function FollowUpBlockRenderer({ props }: RenderProps<{ items: unknown[] }>) {
  const trigger = useTriggerAction();
  const streaming = useIsStreaming();
  const texts = (props.items ?? [])
    .map((item) => String(childProps(item)?.text ?? ''))
    .filter(Boolean);
  if (texts.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-2 pt-1">
      {keyedBy(texts, (text) => text).map(({ item: text, key }) => (
        <Button
          key={key}
          type="button"
          variant="outline"
          size="none"
          disabled={streaming}
          className="whitespace-normal"
          onClick={() => void trigger(text)}
        >
          <span className="px-3 py-1.5 font-normal">{text}</span>
        </Button>
      ))}
    </div>
  );
}

export const SeparatorRenderer = ({
  props,
}: RenderProps<{ orientation?: 'horizontal' | 'vertical'; decorative?: boolean }>) => (
  <Separator
    orientation={props.orientation ?? 'horizontal'}
    {...(props.decorative === undefined ? {} : { decorative: props.decorative })}
  />
);

type EntityRow = { left: string; right: string; rightVariant: 'text' | 'number' };

const EntityRowView = ({ row, kind }: { row: EntityRow; kind: 'header' | 'body' | 'footer' }) => (
  <div
    className={cn(
      'flex min-w-0 items-baseline justify-between gap-3 py-1.5',
      kind === 'body' && 'border-t border-line',
    )}
  >
    <span
      className={cn(
        'min-w-0 break-words text-muted-foreground',
        kind === 'header' ? 'text-xs' : 'text-sm',
      )}
    >
      {row.left}
    </span>
    <span
      className={cn(
        'shrink-0 break-words text-right',
        kind === 'header' ? 'text-xs text-muted-foreground' : 'text-sm font-normal text-fg',
        row.rightVariant === 'number' && 'font-mono tabular-nums',
      )}
    >
      {row.right}
    </span>
  </div>
);

export function EntityListRenderer({
  props,
}: RenderProps<{
  rows: EntityRow[];
  size: 'small' | 'default';
  header?: EntityRow;
  footer?: EntityRow;
}>) {
  const rows = asArray(props.rows ?? []);
  if (rows.length === 0) return null;
  const showHeaderFooter = props.size !== 'small';
  return (
    <div className="flex min-w-0 flex-col">
      {showHeaderFooter && props.header ? <EntityRowView row={props.header} kind="header" /> : null}
      {keyedBy(rows, (row) => `${row.left}:${row.right}`).map(({ item: row, key }) => (
        <EntityRowView key={key} row={row} kind="body" />
      ))}
      {showHeaderFooter && props.footer ? <EntityRowView row={props.footer} kind="footer" /> : null}
    </div>
  );
}

type DisclosureItem = { value?: unknown; trigger?: unknown; content?: unknown };

const keyedItems = (items: unknown[], fallback: string) =>
  keyedBy(
    (items ?? [])
      .map((item) => childProps<DisclosureItem>(item))
      .filter((item): item is DisclosureItem => item !== undefined),
    (item) => {
      const raw = item.value ?? item.trigger;
      return raw !== undefined && String(raw) !== '' ? String(raw) : fallback;
    },
  ).map(({ item, key }) => ({ itemProps: item, value: key }));

function groupAriaLabel(entries: ReadonlyArray<{ itemProps: DisclosureItem }>, fallback: string) {
  const titles = entries
    .map((e) => String(e.itemProps.trigger ?? '').trim())
    .filter(Boolean)
    .slice(0, 2);
  return titles.length > 0 ? `${fallback}：${titles.join(' / ')}` : fallback;
}

const AccordionEntries = ({
  entries,
  ariaLabel,
  multiple,
  value,
  onValueChange,
  renderNode,
}: {
  entries: ReadonlyArray<{ itemProps: DisclosureItem; value: string }>;
  ariaLabel: string;
  multiple?: boolean;
  value: string[];
  onValueChange: (next: string[]) => void;
  renderNode: (value: unknown) => ReactNode;
}) => (
  <Accordion
    {...(multiple ? { multiple: true } : {})}
    aria-label={ariaLabel}
    value={value}
    onValueChange={(next) => onValueChange(next.map(String))}
  >
    {entries.map(({ itemProps, value: itemValue }) => (
      <AccordionItem key={itemValue} value={itemValue}>
        <AccordionTrigger>{String(itemProps.trigger ?? '')}</AccordionTrigger>
        <AccordionContent>
          <div className="flex flex-col gap-3">{renderNode(itemProps.content)}</div>
        </AccordionContent>
      </AccordionItem>
    ))}
  </Accordion>
);

export function TabsRenderer({ props, renderNode }: RenderProps<{ items: unknown[] }>) {
  const entries = keyedItems(props.items, 'tab');
  const firstValue = entries[0]?.value ?? '';
  const streaming = useIsStreaming();
  const [active, setActive] = useState('');
  const touched = useRef(false);
  const previousSizes = useRef<Record<string, number> | null>(null);
  const resolvedActive = entries.some((entry) => entry.value === active) ? active : firstValue;
  const contentSignature = entries
    .map((entry) => `${entry.value}\u0001${JSON.stringify(entry.itemProps.content)?.length ?? 0}`)
    .join('\u0000');

  useEffect(() => {
    if (touched.current || !streaming) return;
    const pairs = contentSignature
      ? contentSignature.split('\u0000').map((part) => {
          const [value = '', sizeText = '0'] = part.split('\u0001');
          return [value, Number(sizeText)] as const;
        })
      : [];
    const baseline = previousSizes.current;
    previousSizes.current = Object.fromEntries(pairs);
    if (!baseline) return;
    const candidate = pairs.reduce<string | null>(
      (latest, [value, size]) => (size > (baseline[value] ?? 0) ? value : latest),
      null,
    );
    if (candidate && candidate !== resolvedActive) setActive(candidate);
  }, [streaming, contentSignature, resolvedActive]);

  if (entries.length === 0) return null;
  return (
    <Tabs
      value={resolvedActive}
      onValueChange={(value) => {
        touched.current = true;
        setActive(String(value));
      }}
      className="min-w-0"
    >
      <TabsList
        variant="line"
        aria-label={groupAriaLabel(entries, '标签页')}
        className="w-full justify-start gap-1 overflow-x-auto px-0.75 [&_[role=tab]]:after:bottom-[-4.5px]"
      >
        {entries.map(({ itemProps, value }) => (
          <TabsTrigger key={value} value={value} padding="sm" className="flex-none">
            {String(itemProps.trigger ?? '')}
          </TabsTrigger>
        ))}
      </TabsList>
      {entries.map(({ itemProps, value }) => (
        <TabsContent key={value} value={value} keepMounted className="flex flex-col gap-3 pt-1">
          {renderNode(itemProps.content)}
        </TabsContent>
      ))}
    </Tabs>
  );
}

export function AccordionRenderer({ props, renderNode }: RenderProps<{ items: unknown[] }>) {
  const entries = keyedItems(props.items, 'item');
  const [open, setOpen] = useState<string[]>(() => (entries[0] ? [entries[0].value] : []));
  const touched = useRef(false);
  const previousCount = useRef<number | null>(null);
  const autoOpenIndex = useRef(-1);
  const entryValuesKey = entries.map((entry) => entry.value).join('\u0000');
  const firstOpen = open[0];

  useEffect(() => {
    const values = entryValuesKey ? entryValuesKey.split('\u0000') : [];
    if (!touched.current) {
      if (previousCount.current === null && values.length > 0) autoOpenIndex.current = 0;
      else if (previousCount.current !== null && values.length > previousCount.current)
        autoOpenIndex.current = values.length - 1;
      const autoOpenValue = values[autoOpenIndex.current];
      if (autoOpenValue && autoOpenValue !== firstOpen) setOpen([autoOpenValue]);
    }
    previousCount.current = values.length;
  }, [entryValuesKey, firstOpen]);

  if (entries.length === 0) return null;
  return (
    <AccordionEntries
      entries={entries}
      ariaLabel={groupAriaLabel(entries, '折叠列表')}
      value={open}
      onValueChange={(next) => {
        touched.current = true;
        setOpen(next);
      }}
      renderNode={renderNode}
    />
  );
}

export function SectionBlockRenderer({
  props,
  renderNode,
}: RenderProps<{ sections: unknown[]; isFoldable?: boolean }>) {
  const entries = keyedItems(props.sections, 'section');
  const baseId = useId();
  const streaming = useIsStreaming();
  const [openItems, setOpenItems] = useState<string[]>(() =>
    entries[0]?.value ? [entries[0].value] : [],
  );
  const userSelected = useRef(false);
  const prevCount = useRef(0);
  const prevStreaming = useRef(streaming);
  const entryValuesKey = entries.map((entry) => entry.value).join('\u0000');

  useEffect(() => {
    const values = entryValuesKey ? entryValuesKey.split('\u0000') : [];
    const ended = prevStreaming.current && !streaming;
    prevStreaming.current = streaming;
    if (values.length === 0) return;
    if (!userSelected.current) {
      if (ended) setOpenItems(values[0] ? [values[0]] : []);
      else if (streaming && values.length > prevCount.current) {
        const arrived = values.slice(prevCount.current);
        setOpenItems((prev) => [...prev, ...arrived.filter((v) => !prev.includes(v))]);
      } else if (values[0])
        setOpenItems((prev) => (prev.length === 0 ? [values[0] as string] : prev));
    }
    prevCount.current = values.length;
  }, [entryValuesKey, streaming]);

  if (entries.length === 0) return null;
  if (props.isFoldable === false) {
    return (
      <div className="flex min-w-0 flex-col gap-4">
        {entries.map(({ itemProps, value }, index) => {
          const headingId = `${baseId}-section-${index}`;
          return (
            <section key={value} aria-labelledby={headingId} className="flex flex-col gap-2">
              <h3 id={headingId} className="text-base font-medium break-words text-fg">
                {String(itemProps.trigger ?? '')}
              </h3>
              <div className="flex flex-col gap-3">{renderNode(itemProps.content)}</div>
            </section>
          );
        })}
      </div>
    );
  }
  return (
    <AccordionEntries
      entries={entries}
      multiple
      ariaLabel={groupAriaLabel(entries, '分区')}
      value={openItems}
      onValueChange={(next) => {
        userSelected.current = true;
        setOpenItems(next);
      }}
      renderNode={renderNode}
    />
  );
}

export function StepsRenderer({ props, renderNode }: RenderProps<{ items: unknown[] }>) {
  const items = childItems<{ title?: unknown; details?: unknown; status?: unknown }>(props.items);
  const streaming = useIsStreaming();
  if (items.length === 0) return null;
  const entries = keyedBy(items, (item) => String(item.title ?? '') || 'step');
  return (
    <Timeline aria-label="步骤" className="min-w-0">
      {entries.map(({ item, key }, index) => {
        const rawStatus = item.status;
        const status: TimelineStatus | undefined =
          rawStatus === 'complete' || rawStatus === 'current' || rawStatus === 'upcoming'
            ? rawStatus
            : streaming
              ? index < entries.length - 1
                ? 'complete'
                : 'current'
              : undefined;
        return (
          <TimelineItem key={key} value={key} {...(status === undefined ? {} : { status })}>
            <TimelineMarker>{index + 1}</TimelineMarker>
            <TimelineConnector />
            <TimelineTitle size="base">{String(item.title ?? '')}</TimelineTitle>
            {item.details != null && item.details !== '' ? (
              <TimelineDescription size="base">
                {typeof item.details === 'string' ? (
                  <Markdown text={item.details} streaming={streaming} presentation="inherit" />
                ) : (
                  renderNode(item.details)
                )}
              </TimelineDescription>
            ) : null}
          </TimelineItem>
        );
      })}
    </Timeline>
  );
}
