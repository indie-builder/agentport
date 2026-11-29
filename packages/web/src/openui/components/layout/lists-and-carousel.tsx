import { useIsStreaming, useTriggerAction } from '@openuidev/react-lang';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { Button } from '../../../components/ui/button.js';
import { Separator } from '../../../components/ui/separator.js';
import { cn } from '../../../lib/cn.js';
import {
  asArray,
  childItems,
  childProps,
  keyedBy,
  OpenUICarousel,
  type RenderProps,
  ValueText,
} from '../shared.js';

export function CarouselRenderer({
  props,
  renderNode,
}: RenderProps<{ children: unknown[][]; variant?: 'card' | 'sunk' }>) {
  const slides = (props.children ?? []).filter((slide) => Array.isArray(slide));
  if (slides.length === 0) return null;
  const slideItems = keyedBy(slides, (slide) => {
    const first = childProps<Record<string, unknown>>(slide[0]);
    const hint = [
      first?.id,
      first?.value,
      first?.trigger,
      first?.heading,
      first?.title,
      first?.label,
    ].find((part) => typeof part === 'string' && part.length > 0);
    return typeof hint === 'string'
      ? hint
      : slide
          .map((node) =>
            typeof node === 'object' && node !== null
              ? String((node as { typeName?: unknown }).typeName ?? 'node')
              : typeof node,
          )
          .join('+') || 'slide';
  }).map(({ item: slide, key }) => ({
    key,
    node: (
      <div className="h-full px-2">
        <div
          className={cn(
            'flex h-full flex-col gap-3 rounded-card p-3',
            props.variant === 'sunk'
              ? 'bg-sunken'
              : 'cds-card-surface bg-surface has-[.cds-card-surface]:transform-none has-[.cds-card-surface]:bg-transparent has-[.cds-card-surface]:p-0 has-[.cds-card-surface]:shadow-none',
          )}
        >
          {renderNode(slide)}
        </div>
      </div>
    ),
  }));
  return (
    <OpenUICarousel
      ariaLabel="内容轮播"
      padding="y"
      items={slideItems}
      itemClassName="basis-4/5 @min-[481px]:basis-1/2"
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
}: RenderProps<{
  items: unknown[];
  variant?: 'number' | 'image';
  size?: 'default' | 'small';
}>) {
  const trigger = useTriggerAction();
  const streaming = useIsStreaming();
  const rawItems = childItems<ListItemProps>(props.items);
  if (rawItems.length === 0) return null;
  return (
    <ul className="flex min-w-0 flex-col divide-y divide-line">
      {keyedBy(rawItems, (item) => item.title || 'item').map(({ item: itemProps, key }, index) => {
        const clickable = itemProps.action != null && !streaming;
        const content = (
          <>
            {props.variant === 'image' && itemProps.image ? (
              <img
                src={itemProps.image.src}
                alt={itemProps.image.alt}
                loading="lazy"
                className="size-10 shrink-0 rounded-icon object-cover"
              />
            ) : props.variant !== 'image' ? (
              <span className="shrink-0 pt-0.5 font-mono text-xs tabular-nums text-muted-foreground">
                {index + 1}
              </span>
            ) : null}
            <ValueText
              value={itemProps.title}
              subtext={itemProps.subtitle}
              size={props.size === 'small' ? 'xs' : 'sm'}
              className="flex-1"
            />
            {clickable && itemProps.actionLabel ? (
              <span className="shrink-0 text-sm text-muted-foreground">
                {itemProps.actionLabel}
              </span>
            ) : null}
          </>
        );
        return (
          <li key={key} className="min-w-0">
            {clickable ? (
              <ButtonPrimitive
                type="button"
                aria-label={itemProps.title}
                className="flex w-full min-w-0 items-start justify-start gap-2.5 rounded-item px-1.5 py-2 text-left text-sm font-normal whitespace-normal outline-none transition-colors duration-150 ease-out-soft hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() =>
                  void trigger(
                    itemProps.title,
                    undefined,
                    itemProps.action as Parameters<typeof trigger>[2],
                  )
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

export function SeparatorRenderer({
  props,
}: RenderProps<{ orientation?: 'horizontal' | 'vertical'; decorative?: boolean }>) {
  return (
    <Separator
      orientation={props.orientation ?? 'horizontal'}
      {...(props.decorative === undefined ? {} : { decorative: props.decorative })}
    />
  );
}

type EntityRow = { left: string; right: string; rightVariant: 'text' | 'number' };

function EntityRowView({ row, kind }: { row: EntityRow; kind: 'header' | 'body' | 'footer' }) {
  return (
    <div
      className={cn(
        'flex min-w-0 items-baseline justify-between gap-3 py-1.5',
        kind === 'body' && 'border-t border-line',
      )}
    >
      <span
        className={cn(
          'min-w-0 break-words',
          kind === 'header' ? 'text-xs text-muted-foreground' : 'text-sm text-muted-foreground',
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
}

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
