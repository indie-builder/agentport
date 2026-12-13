import { useIsStreaming, useTriggerAction } from '@openuidev/react-lang';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { CircleDot, type LucideIcon } from 'lucide-react';
import * as React from 'react';

import { Markdown } from '../../components/markdown.js';
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '../../components/ui/accordion.js';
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
  parseItems,
  type RenderProps,
  SafeImage,
  safeUrl,
  str,
  type TextSize,
  uniqueKeys,
  ValueText,
} from './shared.js';

let iconByLower: Map<string, LucideIcon> | null = null;
let iconRegistryPromise: Promise<Map<string, LucideIcon>> | null = null;
const loadIconRegistry = () => {
  iconRegistryPromise ??= import('./icon-registry.js').then((mod) => {
    iconByLower = new Map<string, LucideIcon>(Object.entries(mod).map(([k, v]) => [k.toLowerCase(), v as LucideIcon]));
    return iconByLower;
  });
  return iconRegistryPromise;
};
const CATEGORY_FALLBACKS = Object.fromEntries(
  'accessibility:Accessibility,account:User,animals:Cat,arrows:ArrowRight,brands:Box,buildings:Building,charts:ChartLine,communication:MessageSquare,connectivity:Wifi,cursors:MousePointer,design:Palette,development:Code,devices:Smartphone,emoji:FaceSlightlySmiling,files:File,finance:DollarSign,food-beverage:CookingPot,gaming:Gamepad,home:House,layout:LayoutGrid,mail:Mail,math:Calculator,medical:HeartPulse,multimedia:ListMusic,nature:TreePine,navigation:MapPin,notifications:Bell,people:Users,photography:Camera,science:Microscope,seasons:Sun,security:Shield,shapes:Circle,shopping:ShoppingCart,social:Share2,sports:Trophy,sustainability:Leaf,text:Type,time:Clock,tools:Wrench,transportation:Car,travel:Plane,weather:Cloud'
    .split(',')
    .map((p) => p.split(':') as [string, string]),
);
const lookupIcon = (map: Map<string, LucideIcon> | null, n?: string) =>
  map && n ? map.get(n.replace(/[-_\s]+/g, '').toLowerCase()) : undefined;

function OpenUiIcon({ props }: RenderProps<{ name: string; category?: string }>) {
  const [map, setMap] = React.useState<Map<string, LucideIcon> | null>(() => iconByLower);
  React.useEffect(() => {
    if (map) return;
    let active = true;
    void loadIconRegistry().then((loaded) => {
      if (active) setMap(loaded);
    });
    return () => {
      active = false;
    };
  }, [map]);
  const Icon =
    lookupIcon(map, str(props.name)) ??
    lookupIcon(map, CATEGORY_FALLBACKS[str(props.category).trim().toLowerCase()]) ??
    CircleDot;
  return React.createElement(Icon, { 'aria-hidden': true });
}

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
}: RenderProps<{ children: unknown[]; sources?: Array<{ url?: string; title?: string; sourceName?: string }> }>) {
  const sources = React.useMemo<CardSource[]>(
    () =>
      asArray(props.sources)
        .filter((s): s is { url?: string; title?: string; sourceName?: string } => s != null && typeof s === 'object')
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
  const keys = uniqueKeys(sources, (s) => s.title || s.url || 'src');
  return (
    <div className={cn('flex min-w-0 flex-col gap-4 rounded-card p-3', NESTED_CARD_CLS)}>
      <CardSourceContext.Provider value={sources}>{renderNode(props.children)}</CardSourceContext.Provider>
      {sources.length > 0 ? (
        <div className="flex min-w-0 flex-col gap-1 border-t border-line pt-3">
          {sources.map((s, i) => (
            <div key={keys[i]} className="flex min-w-0 items-baseline gap-2 text-sm">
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

type KeyedEntry = { itemProps: { value?: unknown; trigger?: unknown; content?: unknown }; value: string };
function keyedItems(raw: unknown[] | undefined, fallback: string): KeyedEntry[] {
  const list = parseItems<{ value?: unknown; trigger?: unknown; content?: unknown }>(raw);
  const keys = uniqueKeys(list, (p) => str(p.value ?? p.trigger) || fallback);
  return list.map((itemProps, i) => ({ itemProps, value: keys[i] ?? fallback }));
}
const groupAriaLabel = (entries: readonly KeyedEntry[], fallback: string) => {
  const titles = entries
    .map((e) => str(e.itemProps.trigger).trim())
    .filter(Boolean)
    .slice(0, 2);
  return titles.length ? `${fallback}：${titles.join(' / ')}` : fallback;
};

function TabsRenderer({ props, renderNode }: RenderProps<{ items: unknown[] }>) {
  const entries = keyedItems(props.items, 'tab');
  const streaming = useIsStreaming();
  const [active, setActive] = React.useState('');
  const touched = React.useRef(false);
  const prevSizes = React.useRef<Record<string, number> | null>(null);
  const resolved = entries.some((e) => e.value === active) ? active : (entries[0]?.value ?? '');
  const sig = entries.map((e) => `${e.value}\u0001${JSON.stringify(e.itemProps.content)?.length ?? 0}`).join('\u0000');

  React.useEffect(() => {
    if (touched.current || !streaming) return;
    const pairs = sig ? sig.split('\u0000').map((p) => p.split('\u0001')) : [];
    const base = prevSizes.current;
    prevSizes.current = Object.fromEntries(pairs.map(([v = '', n = '0']) => [v, Number(n)]));
    if (!base) return;
    const candidate = pairs.reduce<string | null>(
      (acc, [v = '', n = '0']) => (Number(n) > (base[v] ?? 0) ? v : acc),
      null,
    );
    if (candidate && candidate !== resolved) setActive(candidate);
  }, [streaming, sig, resolved]);

  if (!entries.length) return null;
  return (
    <Tabs value={resolved} onValueChange={(v) => ((touched.current = true), setActive(String(v)))} className="min-w-0">
      <TabsList
        variant="line"
        aria-label={groupAriaLabel(entries, '标签页')}
        className="w-full justify-start gap-1 overflow-x-auto px-0.75 [&_[role=tab]]:after:bottom-[-4.5px]"
      >
        {entries.map(({ itemProps, value }) => (
          <TabsTrigger key={value} value={value} padding="sm" className="flex-none">
            {str(itemProps.trigger)}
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

const OpenUiAccordion = (p: {
  entries: readonly KeyedEntry[];
  label: string;
  multiple?: boolean;
  value: string[];
  onChange: (v: string[]) => void;
  renderNode: (v: unknown) => React.ReactNode;
}) => (
  <Accordion
    {...(p.multiple ? { multiple: true } : {})}
    aria-label={groupAriaLabel(p.entries, p.label)}
    value={p.value}
    onValueChange={(v) => p.onChange(v.map(String))}
  >
    {p.entries.map(({ itemProps, value: k }) => (
      <AccordionItem key={k} value={k}>
        <AccordionTrigger>{str(itemProps.trigger)}</AccordionTrigger>
        <AccordionContent>
          <div className="flex flex-col gap-3">{p.renderNode(itemProps.content)}</div>
        </AccordionContent>
      </AccordionItem>
    ))}
  </Accordion>
);

function AccordionRenderer({ props, renderNode }: RenderProps<{ items: unknown[] }>) {
  const entries = keyedItems(props.items, 'item');
  const [open, setOpen] = React.useState<string[]>(() => (entries[0] ? [entries[0].value] : []));
  const state = React.useRef({ touched: false, prevCount: null as number | null, autoIdx: -1 });
  const valuesKey = entries.map((e) => e.value).join('\u0000');
  const firstOpen = open[0];
  React.useEffect(() => {
    const vals = valuesKey ? valuesKey.split('\u0000') : [];
    const s = state.current;
    if (!s.touched) {
      if (s.prevCount === null && vals.length) s.autoIdx = 0;
      else if (s.prevCount !== null && vals.length > s.prevCount) s.autoIdx = vals.length - 1;
      const target = vals[s.autoIdx];
      if (target && target !== firstOpen) setOpen([target]);
    }
    s.prevCount = vals.length;
  }, [valuesKey, firstOpen]);
  return entries.length ? (
    <OpenUiAccordion
      entries={entries}
      label="折叠列表"
      value={open}
      onChange={(v) => ((state.current.touched = true), setOpen(v))}
      renderNode={renderNode}
    />
  ) : null;
}

function SectionBlockRenderer({ props, renderNode }: RenderProps<{ sections: unknown[]; isFoldable?: boolean }>) {
  const entries = keyedItems(props.sections, 'section');
  const baseId = React.useId();
  const streaming = useIsStreaming();
  const [openItems, setOpenItems] = React.useState<string[]>(() => (entries[0] ? [entries[0].value] : []));
  const state = React.useRef({ userSelected: false, prevCount: 0, prevStreaming: streaming });
  const valuesKey = entries.map((e) => e.value).join('\u0000');
  React.useEffect(() => {
    const vals = valuesKey ? valuesKey.split('\u0000') : [];
    const s = state.current;
    if (vals.length && !s.userSelected) {
      if (streaming && vals.length > s.prevCount) {
        const arrived = vals.slice(s.prevCount);
        setOpenItems((prev) => [...prev, ...arrived.filter((v) => !prev.includes(v))]);
      } else if (s.prevStreaming && !streaming) setOpenItems(vals[0] ? [vals[0]] : []);
      else if (vals[0]) setOpenItems((prev) => (prev.length === 0 ? [vals[0] ?? ''] : prev));
    }
    s.prevCount = vals.length;
    s.prevStreaming = streaming;
  }, [valuesKey, streaming]);
  if (!entries.length) return null;
  if (props.isFoldable === false) {
    return (
      <div className="flex min-w-0 flex-col gap-4">
        {entries.map(({ itemProps, value }, i) => (
          <section key={value} aria-labelledby={`${baseId}-section-${i}`} className="flex flex-col gap-2">
            <h3 id={`${baseId}-section-${i}`} className="text-base font-medium break-words text-fg">
              {str(itemProps.trigger)}
            </h3>
            <div className="flex flex-col gap-3">{renderNode(itemProps.content)}</div>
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
      onChange={(v) => ((state.current.userSelected = true), setOpenItems(v))}
      renderNode={renderNode}
    />
  );
}

function StepsRenderer({ props, renderNode }: RenderProps<{ items: unknown[] }>) {
  const streaming = useIsStreaming();
  const parsed = parseItems<{ title?: unknown; details?: unknown; status?: unknown }>(props.items);
  if (!parsed.length) return null;
  const keys = uniqueKeys(parsed, (p) => str(p.title) || 'step');
  return (
    <Timeline aria-label="步骤" className="min-w-0">
      {parsed.map((p, i) => {
        const key = keys[i] ?? 'step';
        const status: TimelineStatus | undefined =
          p.status === 'complete' || p.status === 'current' || p.status === 'upcoming'
            ? p.status
            : streaming
              ? i < parsed.length - 1
                ? 'complete'
                : 'current'
              : undefined;
        return (
          <TimelineItem key={key} value={key} {...(status ? { status } : {})}>
            <TimelineMarker>{i + 1}</TimelineMarker>
            <TimelineConnector />
            <TimelineTitle size="base">{str(p.title)}</TimelineTitle>
            {p.details != null && p.details !== '' ? (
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

function CarouselRenderer({ props, renderNode }: RenderProps<{ children: unknown[][]; variant?: 'card' | 'sunk' }>) {
  const slides = (props.children ?? []).filter((s) => Array.isArray(s));
  if (!slides.length) return null;
  const keys = uniqueKeys(slides, (slide) => {
    const f = childProps<Record<string, unknown>>(slide[0]);
    const hint = [f?.id, f?.value, f?.trigger, f?.heading, f?.title, f?.label].find((x) => typeof x === 'string' && x);
    return typeof hint === 'string'
      ? hint
      : slide
          .map((n) =>
            typeof n === 'object' && n !== null ? str((n as { typeName?: unknown }).typeName, 'node') : typeof n,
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
  const items = parseItems<{
    title: string;
    subtitle?: string;
    image?: { src?: string; alt?: string };
    actionLabel?: string;
    action?: unknown;
  }>(props.items);
  if (!items.length) return null;
  const keys = uniqueKeys(items, (p) => p.title || 'item');
  return (
    <ul className="flex min-w-0 flex-col divide-y divide-line">
      {items.map((p, i) => {
        const clickable = p.action != null && !streaming;
        const content = (
          <>
            {props.variant === 'image' && p.image?.src ? (
              <SafeImage
                key={p.image.src}
                src={p.image.src}
                alt={p.image.alt ?? ''}
                variant="icon"
                className="size-10"
              />
            ) : props.variant !== 'image' ? (
              <span className="shrink-0 pt-0.5 font-mono text-xs tabular-nums text-muted-foreground">{i + 1}</span>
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
          <li key={keys[i]} className="min-w-0">
            {clickable ? (
              <ButtonPrimitive
                type="button"
                aria-label={p.title}
                className="flex w-full min-w-0 items-start justify-start gap-2.5 rounded-item px-1.5 py-2 text-left text-sm font-normal whitespace-normal outline-none transition-colors duration-150 ease-out-soft hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => void trigger(p.title, undefined, p.action as Parameters<typeof trigger>[2])}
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
  const texts = (props.items ?? []).map((x) => str(childProps(x)?.text)).filter(Boolean);
  if (!texts.length) return null;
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
}: RenderProps<{ rows: EntityRow[]; size: 'small' | 'default'; header?: EntityRow; footer?: EntityRow }>) {
  const rows = asArray(props.rows ?? []).filter(isEntityRow);
  if (!rows.length) return null;
  const showHF = props.size !== 'small';
  const keys = uniqueKeys(rows, (r) => `${r.left}:${r.right}`);
  const rowEl = (row: EntityRow, kind: 'header' | 'body' | 'footer', key?: string) => (
    <div
      key={key}
      className={cn(
        'flex min-w-0 items-baseline justify-between gap-3 py-1.5',
        kind === 'body' && 'border-t border-line',
      )}
    >
      <span className={cn('min-w-0 break-words text-muted-foreground', kind === 'header' ? 'text-xs' : 'text-sm')}>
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
      {rows.map((r, i) => rowEl(r, 'body', keys[i]))}
      {showHF && isEntityRow(props.footer) ? rowEl(props.footer, 'footer') : null}
    </div>
  );
}

export const LAYOUT_RENDERERS: Record<string, AnyRenderer> = {
  CardHeader: ({ props }: RenderProps<{ title?: string; subtitle?: string }>) =>
    props.title || props.subtitle ? (
      <div className="flex min-w-0 flex-col gap-1">
        {props.title ? <h2 className="text-base font-medium break-words text-fg">{props.title}</h2> : null}
        {props.subtitle ? <p className="text-sm break-words text-muted-foreground">{props.subtitle}</p> : null}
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
  Separator: ({ props }: RenderProps<{ orientation?: 'horizontal' | 'vertical'; decorative?: boolean }>) => (
    <Separator
      orientation={props.orientation ?? 'horizontal'}
      {...(props.decorative === undefined ? {} : { decorative: props.decorative })}
    />
  ),
  Icon: OpenUiIcon,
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
      className={cn('flex min-w-0 gap-2.5', props.layout === 'horizontal' ? 'items-center' : 'flex-col items-start')}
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
