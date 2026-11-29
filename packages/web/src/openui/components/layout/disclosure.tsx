import { useIsStreaming } from '@openuidev/react-lang';
import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { Markdown } from '../../../components/markdown.js';
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from '../../../components/ui/accordion.js';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../../components/ui/tabs.js';
import {
  Timeline,
  TimelineConnector,
  TimelineDescription,
  TimelineItem,
  TimelineMarker,
  type TimelineStatus,
  TimelineTitle,
} from '../../../components/ui/timeline.js';
import { childProps, keyedBy, type RenderProps } from '../shared.js';

type DisclosureItem = { value?: unknown; trigger?: unknown; content?: unknown };

function keyedItems(items: unknown[], fallback: string) {
  const valid = (items ?? [])
    .map((item) => childProps<DisclosureItem>(item))
    .filter((item): item is DisclosureItem => item !== undefined);
  return keyedBy(valid, (item) => {
    const raw = item.value ?? item.trigger;
    return raw !== undefined && String(raw) !== '' ? String(raw) : fallback;
  }).map(({ item, key }) => ({ itemProps: item, value: key }));
}

function groupAriaLabel(
  entries: ReadonlyArray<{ itemProps: DisclosureItem }>,
  fallback: string,
): string {
  const titles = entries
    .map((entry) => String(entry.itemProps.trigger ?? '').trim())
    .filter(Boolean)
    .slice(0, 2);
  return titles.length > 0 ? `${fallback}：${titles.join(' / ')}` : fallback;
}

function AccordionEntries({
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
}) {
  return (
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
}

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
      else if (previousCount.current !== null && values.length > previousCount.current) {
        autoOpenIndex.current = values.length - 1;
      }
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
    if (values.length === 0) return;
    if (!userSelected.current) {
      if (streaming && values.length > prevCount.current) {
        const arrived = values.slice(prevCount.current);
        setOpenItems((prev) => [...prev, ...arrived.filter((v) => !prev.includes(v))]);
      } else if (values[0]) {
        setOpenItems((prev) => (prev.length === 0 ? [values[0] as string] : prev));
      }
    }
    prevCount.current = values.length;
  }, [entryValuesKey, streaming]);

  useEffect(() => {
    const values = entryValuesKey ? entryValuesKey.split('\u0000') : [];
    if (prevStreaming.current && !streaming && !userSelected.current && values.length > 0) {
      setOpenItems(values[0] ? [values[0]] : []);
    }
    prevStreaming.current = streaming;
  }, [streaming, entryValuesKey]);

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
  const items = (props.items ?? [])
    .map((item) => childProps<{ title?: unknown; details?: unknown; status?: unknown }>(item))
    .filter((item): item is { title?: unknown; details?: unknown; status?: unknown } => !!item);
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
