import { useIsStreaming, useTriggerAction } from '@openuidev/react-lang';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { CircleDot, icons, type LucideIcon } from 'lucide-react';
import * as React from 'react';
import { Markdown } from '../../components/markdown.js';
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from '../../components/ui/accordion.js';
import { Button } from '../../components/ui/button.js';
import { CarouselItem } from '../../components/ui/carousel.js';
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
  type AnyRenderer,
  asArray,
  type CardSource,
  CardSourceContext,
  CarouselShell,
  childProps,
  metricTone,
  NESTED_CARD_CLS,
  type RenderProps,
  safeUrl,
  type TextSize,
  uniqueKeys,
  ValueText,
} from './shared.js';

const CATEGORY_FALLBACKS = Object.fromEntries(
  'accessibility:Accessibility,account:User,animals:Cat,arrows:ArrowRight,brands:Box,buildings:Building,charts:ChartLine,communication:MessageSquare,connectivity:Wifi,cursors:MousePointer,design:Palette,development:Code,devices:Smartphone,emoji:FaceSlightlySmiling,files:File,finance:DollarSign,food-beverage:CookingPot,gaming:Gamepad,home:House,layout:LayoutGrid,mail:Mail,math:Calculator,medical:HeartPulse,multimedia:ListMusic,nature:TreePine,navigation:MapPin,notifications:Bell,people:Users,photography:Camera,science:Microscope,seasons:Sun,security:Shield,shapes:Circle,shopping:ShoppingCart,social:Share2,sports:Trophy,sustainability:Leaf,text:Type,time:Clock,tools:Wrench,transportation:Car,travel:Plane,weather:Cloud'
    .split(',')
    .map((p) => p.split(':') as [string, string]),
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

const lookupIcon = (n: string): LucideIcon | undefined =>
  Object.hasOwn(icons, n) ? icons[n as keyof typeof icons] : undefined;

function IconRenderer({ props }: RenderProps<{ name: string; category?: string }>) {
  const raw = String(props.name ?? '');
  const pascal = raw
    .trim()
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join('');
  const fb = props.category ? CATEGORY_FALLBACKS[props.category.trim().toLowerCase()] : undefined;
  const Icon =
    lookupIcon(pascal) ?? lookupIcon(raw) ?? (fb ? lookupIcon(fb) : undefined) ?? CircleDot;
  return <Icon aria-hidden="true" />;
}

type TextProps = {
  variant: 'text' | 'number';
  value: string;
  subtext?: string;
  subtextVariant: 'text' | 'number' | 'metric';
  size: TextSize;
};
const renderText =
  (bold: boolean) =>
  ({ props }: RenderProps<TextProps>) => (
    <ValueText
      value={String(props.value ?? '')}
      subtext={props.subtext}
      numeric={props.variant === 'number' || props.subtextVariant === 'number'}
      size={props.size ?? 'md'}
      bold={bold}
      subtextTone={props.subtextVariant === 'metric' ? metricTone(props.subtext) : 'neutral'}
    />
  );

function CardRenderer({
  props,
  renderNode,
}: RenderProps<{
  children: unknown[];
  sources?: Array<{ url?: string; title?: string; sourceName?: string }>;
}>) {
  const sources = React.useMemo<CardSource[]>(
    () =>
      asArray(props.sources)
        .filter(
          (s): s is { url?: string; title?: string; sourceName?: string } =>
            s != null && typeof s === 'object',
        )
        .map((s) => {
          const url = safeUrl(s.url);
          return {
            title: typeof s.title === 'string' ? s.title : '',
            sourceName: typeof s.sourceName === 'string' ? s.sourceName : '',
            ...(url ? { url } : {}),
          };
        }),
    [props.sources],
  );
  return (
    <div className={cn('flex min-w-0 flex-col gap-4 rounded-card p-3', NESTED_CARD_CLS)}>
      <CardSourceContext.Provider value={sources}>
        {renderNode(props.children)}
      </CardSourceContext.Provider>
      {sources.length > 0 ? (
        <div className="flex min-w-0 flex-col gap-1 border-t border-line pt-3">
          {sources.map((s, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: 来源由模型按顺序生成，标题可能重复
            <div key={`${s.title}-${i}`} className="flex min-w-0 items-baseline gap-2 text-sm">
              <span className="shrink-0 tabular-nums text-muted-foreground">{i + 1}</span>
              {s.url ? (
                <a
                  href={s.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="min-w-0 break-words font-medium text-fg underline decoration-line-strong underline-offset-2 hover:decoration-fg"
                >
                  {s.title || s.url}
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

type KeyedEntry = {
  itemProps: { value?: unknown; trigger?: unknown; content?: unknown } | undefined;
  value: string;
};

function keyedItems(raw: unknown[] | undefined, fallback: string): KeyedEntry[] {
  const list = (raw ?? [])
    .map((x) => childProps<{ value?: unknown; trigger?: unknown; content?: unknown }>(x))
    .filter((p) => p !== undefined);
  const keys = uniqueKeys(list, (p) => {
    const v = p?.value ?? p?.trigger;
    return v !== undefined && String(v) !== '' ? String(v) : fallback;
  });
  return list.map((itemProps, i) => ({ itemProps, value: keys[i] ?? fallback }));
}

function groupAriaLabel(entries: readonly KeyedEntry[], fallback: string): string {
  const titles = entries
    .map((e) => String(e.itemProps?.trigger ?? '').trim())
    .filter(Boolean)
    .slice(0, 2);
  return titles.length > 0 ? `${fallback}：${titles.join(' / ')}` : fallback;
}

function TabsRenderer({ props, renderNode }: RenderProps<{ items: unknown[] }>) {
  const entries = keyedItems(props.items, 'tab');
  const streaming = useIsStreaming();
  const [active, setActive] = React.useState('');
  const touched = React.useRef(false);
  const prevSizes = React.useRef<Record<string, number> | null>(null);
  const resolved = entries.some((e) => e.value === active) ? active : (entries[0]?.value ?? '');
  const sig = entries
    .map((e) => `${e.value}\u0001${JSON.stringify(e.itemProps?.content)?.length ?? 0}`)
    .join('\u0000');

  React.useEffect(() => {
    if (touched.current || !streaming) return;
    const pairs = sig
      ? sig.split('\u0000').map((p) => {
          const [v = '', n = '0'] = p.split('\u0001');
          return [v, Number(n)] as const;
        })
      : [];
    const base = prevSizes.current;
    prevSizes.current = Object.fromEntries(pairs);
    if (!base) return;
    const candidate = pairs.reduce<string | null>(
      (acc, [v, n]) => (n > (base[v] ?? 0) ? v : acc),
      null,
    );
    if (candidate && candidate !== resolved) setActive(candidate);
  }, [streaming, sig, resolved]);

  if (entries.length === 0) return null;
  return (
    <Tabs
      value={resolved}
      onValueChange={(v) => {
        touched.current = true;
        setActive(String(v));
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
            {String(itemProps?.trigger ?? '')}
          </TabsTrigger>
        ))}
      </TabsList>
      {entries.map(({ itemProps, value }) => (
        <TabsContent key={value} value={value} keepMounted className="flex flex-col gap-3 pt-1">
          {renderNode(itemProps?.content)}
        </TabsContent>
      ))}
    </Tabs>
  );
}

function OpenUiAccordion({
  entries,
  label,
  multiple,
  value,
  onChange,
  renderNode,
}: {
  entries: readonly KeyedEntry[];
  label: string;
  multiple?: boolean;
  value: string[];
  onChange: (v: string[]) => void;
  renderNode: (v: unknown) => React.ReactNode;
}) {
  return (
    <Accordion
      {...(multiple ? { multiple: true } : {})}
      aria-label={groupAriaLabel(entries, label)}
      value={value}
      onValueChange={(v) => onChange(v.map(String))}
    >
      {entries.map(({ itemProps, value: k }) => (
        <AccordionItem key={k} value={k}>
          <AccordionTrigger>{String(itemProps?.trigger ?? '')}</AccordionTrigger>
          <AccordionContent>
            <div className="flex flex-col gap-3">{renderNode(itemProps?.content)}</div>
          </AccordionContent>
        </AccordionItem>
      ))}
    </Accordion>
  );
}

function AccordionRenderer({ props, renderNode }: RenderProps<{ items: unknown[] }>) {
  const entries = keyedItems(props.items, 'item');
  const [open, setOpen] = React.useState<string[]>(() => (entries[0] ? [entries[0].value] : []));
  const touched = React.useRef(false);
  const prevCount = React.useRef<number | null>(null);
  const autoIdx = React.useRef(-1);
  const valuesKey = entries.map((e) => e.value).join('\u0000');
  const firstOpen = open[0];
  React.useEffect(() => {
    const vals = valuesKey ? valuesKey.split('\u0000') : [];
    if (!touched.current) {
      if (prevCount.current === null && vals.length > 0) autoIdx.current = 0;
      else if (prevCount.current !== null && vals.length > prevCount.current)
        autoIdx.current = vals.length - 1;
      const target = vals[autoIdx.current];
      if (target && target !== firstOpen) setOpen([target]);
    }
    prevCount.current = vals.length;
  }, [valuesKey, firstOpen]);
  if (entries.length === 0) return null;
  return (
    <OpenUiAccordion
      entries={entries}
      label="折叠列表"
      value={open}
      onChange={(v) => {
        touched.current = true;
        setOpen(v);
      }}
      renderNode={renderNode}
    />
  );
}

function SectionBlockRenderer({
  props,
  renderNode,
}: RenderProps<{ sections: unknown[]; isFoldable?: boolean }>) {
  const entries = keyedItems(props.sections, 'section');
  const baseId = React.useId();
  const streaming = useIsStreaming();
  const [openItems, setOpenItems] = React.useState<string[]>(() =>
    entries[0] ? [entries[0].value] : [],
  );
  const userSelected = React.useRef(false);
  const prevCount = React.useRef(0);
  const prevStreaming = React.useRef(streaming);
  const valuesKey = entries.map((e) => e.value).join('\u0000');
  React.useEffect(() => {
    const vals = valuesKey ? valuesKey.split('\u0000') : [];
    if (vals.length === 0) return;
    if (streaming && vals.length > prevCount.current && !userSelected.current) {
      const arrived = vals.slice(prevCount.current);
      setOpenItems((prev) => [...prev, ...arrived.filter((v) => !prev.includes(v))]);
    } else if (vals[0] && !userSelected.current) {
      const first = vals[0];
      setOpenItems((prev) => (prev.length === 0 ? [first] : prev));
    }
    prevCount.current = vals.length;
  }, [valuesKey, streaming]);
  React.useEffect(() => {
    const vals = valuesKey ? valuesKey.split('\u0000') : [];
    if (prevStreaming.current && !streaming && !userSelected.current && vals.length > 0)
      setOpenItems(vals[0] ? [vals[0]] : []);
    prevStreaming.current = streaming;
  }, [streaming, valuesKey]);
  if (entries.length === 0) return null;
  if (props.isFoldable === false) {
    return (
      <div className="flex min-w-0 flex-col gap-4">
        {entries.map(({ itemProps, value }, i) => (
          <section
            key={value}
            aria-labelledby={`${baseId}-section-${i}`}
            className="flex flex-col gap-2"
          >
            <h3 id={`${baseId}-section-${i}`} className="text-base font-medium break-words text-fg">
              {String(itemProps?.trigger ?? '')}
            </h3>
            <div className="flex flex-col gap-3">{renderNode(itemProps?.content)}</div>
          </section>
        ))}
      </div>
    );
  }
  return (
    <OpenUiAccordion
      entries={entries}
      label="分区"
      multiple
      value={openItems}
      onChange={(v) => {
        userSelected.current = true;
        setOpenItems(v);
      }}
      renderNode={renderNode}
    />
  );
}

function StepsRenderer({ props, renderNode }: RenderProps<{ items: unknown[] }>) {
  const streaming = useIsStreaming();
  const parsed = (props.items ?? [])
    .map((x) => childProps<{ title?: unknown; details?: unknown; status?: unknown }>(x))
    .filter((p) => p !== undefined);
  if (parsed.length === 0) return null;
  const keys = uniqueKeys(parsed, (p) => String(p?.title ?? '') || 'step');
  return (
    <Timeline aria-label="步骤" className="min-w-0">
      {parsed.map((p, i) => {
        const key = keys[i] ?? 'step';
        const raw = p?.status;
        const status: TimelineStatus | undefined =
          raw === 'complete' || raw === 'current' || raw === 'upcoming'
            ? raw
            : streaming
              ? i < parsed.length - 1
                ? 'complete'
                : 'current'
              : undefined;
        return (
          <TimelineItem key={key} value={key} {...(status === undefined ? {} : { status })}>
            <TimelineMarker>{i + 1}</TimelineMarker>
            <TimelineConnector />
            <TimelineTitle size="base">{String(p?.title ?? '')}</TimelineTitle>
            {p?.details != null && p.details !== '' ? (
              <TimelineDescription size="base">
                {typeof p.details === 'string' ? (
                  <Markdown text={p.details} streaming={streaming} presentation="inherit" />
                ) : (
                  renderNode(p.details)
                )}
              </TimelineDescription>
            ) : null}
          </TimelineItem>
        );
      })}
    </Timeline>
  );
}

function CarouselRenderer({
  props,
  renderNode,
}: RenderProps<{ children: unknown[][]; variant?: 'card' | 'sunk' }>) {
  const slides = (props.children ?? []).filter((s) => Array.isArray(s));
  if (slides.length === 0) return null;
  const keys = uniqueKeys(slides, (slide) => {
    const f = childProps<Record<string, unknown>>(slide[0]);
    const hint = [f?.id, f?.value, f?.trigger, f?.heading, f?.title, f?.label].find(
      (x) => typeof x === 'string' && x.length > 0,
    );
    return typeof hint === 'string'
      ? hint
      : slide
          .map((n) =>
            typeof n === 'object' && n !== null
              ? String((n as { typeName?: unknown }).typeName ?? 'node')
              : typeof n,
          )
          .join('+') || 'slide';
  });
  return (
    <CarouselShell label="内容轮播">
      {slides.map((slide, i) => (
        <CarouselItem key={keys[i]} className="basis-4/5 @min-[481px]:basis-1/2">
          <div className="h-full px-2">
            <div
              className={cn(
                'flex h-full flex-col gap-3 rounded-card p-3',
                props.variant === 'sunk' ? 'bg-sunken' : NESTED_CARD_CLS,
              )}
            >
              {renderNode(slide)}
            </div>
          </div>
        </CarouselItem>
      ))}
    </CarouselShell>
  );
}

function ListRenderer({
  props,
}: RenderProps<{ items: unknown[]; variant?: 'number' | 'image'; size?: 'default' | 'small' }>) {
  const trigger = useTriggerAction();
  const streaming = useIsStreaming();
  const items = (props.items ?? [])
    .map((x) =>
      childProps<{
        title: string;
        subtitle?: string;
        image?: { src?: string; alt?: string };
        actionLabel?: string;
        action?: unknown;
      }>(x),
    )
    .filter((p) => p !== undefined);
  if (items.length === 0) return null;
  return (
    <ul className="flex min-w-0 flex-col divide-y divide-line">
      {items.map((p, i) => {
        const clickable = p.action != null && !streaming;
        const imgSrc = safeUrl(p.image?.src);
        const content = (
          <>
            {props.variant === 'image' && imgSrc ? (
              <img
                src={imgSrc}
                alt={p.image?.alt ?? ''}
                loading="lazy"
                className="size-10 shrink-0 rounded-icon object-cover"
              />
            ) : props.variant !== 'image' ? (
              <span className="shrink-0 pt-0.5 font-mono text-xs tabular-nums text-muted-foreground">
                {i + 1}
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
          // biome-ignore lint/suspicious/noArrayIndexKey: 列表项由模型按顺序生成
          <li key={i} className="min-w-0">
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

function FollowUpBlockRenderer({ props }: RenderProps<{ items: unknown[] }>) {
  const trigger = useTriggerAction();
  const streaming = useIsStreaming();
  const texts = (props.items ?? []).map((x) => String(childProps(x)?.text ?? '')).filter(Boolean);
  if (texts.length === 0) return null;
  const keys = uniqueKeys(texts, (t) => t);
  return (
    <div className="flex flex-wrap gap-2 pt-1">
      {texts.map((text, i) => (
        <Button
          key={keys[i]}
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

type EntityRow = { left: string; right: string; rightVariant: 'text' | 'number' };
const isEntityRow = (r: unknown): r is EntityRow => r != null && typeof r === 'object';

function EntityListRenderer({
  props,
}: RenderProps<{
  rows: EntityRow[];
  size: 'small' | 'default';
  header?: EntityRow;
  footer?: EntityRow;
}>) {
  const rows = asArray(props.rows ?? []).filter(isEntityRow);
  if (rows.length === 0) return null;
  const showHF = props.size !== 'small';
  const rowEl = (row: EntityRow, kind: 'header' | 'body' | 'footer', key?: number) => (
    <div
      key={key}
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
  return (
    <div className="flex min-w-0 flex-col">
      {showHF && isEntityRow(props.header) ? rowEl(props.header, 'header') : null}
      {rows.map((r, i) => rowEl(r, 'body', i))}
      {showHF && isEntityRow(props.footer) ? rowEl(props.footer, 'footer') : null}
    </div>
  );
}

export const LAYOUT_RENDERERS: Record<string, AnyRenderer> = {
  CardHeader: ({ props }: RenderProps<{ title?: string; subtitle?: string }>) =>
    props.title || props.subtitle ? (
      <div className="flex min-w-0 flex-col gap-1">
        {props.title ? (
          <h2 className="text-base font-medium break-words text-fg">{props.title}</h2>
        ) : null}
        {props.subtitle ? (
          <p className="text-sm break-words text-muted-foreground">{props.subtitle}</p>
        ) : null}
      </div>
    ) : null,
  InlineHeader: ({ props }: RenderProps<{ heading: string; description?: string }>) =>
    props.heading || props.description ? (
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="text-base font-medium break-words text-fg">{props.heading}</span>
        {props.description ? (
          <span className="text-sm break-words text-muted-foreground">{props.description}</span>
        ) : null}
      </div>
    ) : null,
  Separator: ({
    props,
  }: RenderProps<{ orientation?: 'horizontal' | 'vertical'; decorative?: boolean }>) => (
    <Separator
      orientation={props.orientation ?? 'horizontal'}
      {...(props.decorative === undefined ? {} : { decorative: props.decorative })}
    />
  ),
  Icon: IconRenderer,
  Text: renderText(false),
  BoldText: renderText(true),
  IconText: ({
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
  ),
  Card: CardRenderer,
  Tabs: TabsRenderer,
  Accordion: AccordionRenderer,
  SectionBlock: SectionBlockRenderer,
  Carousel: CarouselRenderer,
  Steps: StepsRenderer,
  ListBlock: ListRenderer,
  FollowUpBlock: FollowUpBlockRenderer,
  EntityList: EntityListRenderer,
};
