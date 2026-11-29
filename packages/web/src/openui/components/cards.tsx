import { isSafeOpenUrl } from '@agentport/shared';
import { useIsStreaming, useTriggerAction } from '@openuidev/react-lang';
import { Fragment } from 'react';
import { Markdown } from '../../components/markdown.js';
import { cn } from '../../lib/cn.js';
import {
  BlockCard,
  CardBlockGrid,
  childProps,
  type RenderProps,
  withItemContext,
} from './shared.js';

function useBlockAction(action: unknown) {
  const trigger = useTriggerAction();
  const streaming = useIsStreaming();
  const clickable = action != null && !streaming;
  return {
    clickable,
    activate: (label: string, context: Record<string, unknown>) => {
      if (!clickable) return;
      void trigger(
        label || 'Open',
        undefined,
        withItemContext(action, context) as Parameters<typeof trigger>[2],
      );
    },
  };
}

type LayoutProps = {
  layout: 'grid' | 'carousel';
  responsive: boolean;
  action?: unknown;
  gap?: number | string;
};

function withElementProps(node: unknown, overrides: Record<string, unknown>) {
  if (typeof node !== 'object' || node === null) return node;
  const element = node as { type?: unknown; props?: Record<string, unknown> };
  if (element.type !== 'element') return node;
  return { ...element, props: { ...(element.props ?? {}), ...overrides } };
}

export function SnippetCardBlockRenderer({
  props,
  renderNode,
}: RenderProps<LayoutProps & { items: unknown[] }>) {
  const items = props.items ?? [];
  const { clickable, activate } = useBlockAction(props.action);
  if (items.length === 0) return null;
  return (
    <CardBlockGrid
      layout={props.layout ?? 'grid'}
      responsive={props.responsive !== false}
      gap={props.gap}
      count={items.length}
    >
      {items.map((item, index) => {
        const itemProps = childProps<{ id?: string; lhs?: unknown; rhs?: unknown }>(item);
        const lhs = childProps<{ title?: string; subtitle?: string }>(itemProps?.lhs);
        const rhs = childProps<{ value?: string; subtext?: string }>(itemProps?.rhs);
        const title = lhs?.title ?? itemProps?.id ?? `Item ${index + 1}`;
        return (
          <BlockCard
            key={itemProps?.id ?? index}
            clickable={clickable}
            onActivate={() =>
              activate(title, {
                itemIndex: index,
                itemId: itemProps?.id,
                itemTitle: lhs?.title,
                itemSubtitle: lhs?.subtitle,
                itemValue: rhs?.value,
              })
            }
          >
            <div className="flex min-w-0 items-center justify-between gap-2">
              <div className="min-w-0">{renderNode(itemProps?.lhs)}</div>
              {itemProps?.rhs ? (
                <div className="shrink-0 text-right">
                  {renderNode(withElementProps(itemProps.rhs, { size: 'xs' }))}
                </div>
              ) : null}
            </div>
          </BlockCard>
        );
      })}
    </CardBlockGrid>
  );
}

export function OverviewCardBlockRenderer({
  props,
  renderNode,
}: RenderProps<LayoutProps & { items: unknown[] }>) {
  const items = props.items ?? [];
  const { clickable, activate } = useBlockAction(props.action);
  if (items.length === 0) return null;
  return (
    <CardBlockGrid
      layout={props.layout ?? 'grid'}
      responsive={props.responsive !== false}
      gap={props.gap}
      count={items.length}
      size="overview"
    >
      {items.map((item, index) => {
        const itemProps = childProps<{ id?: string; top?: unknown; bottom?: unknown }>(item);
        const top = childProps<{
          title?: string;
          value?: string;
          subtitle?: string;
          subtext?: string;
        }>(itemProps?.top);
        const bottom = childProps<{ value?: string }>(itemProps?.bottom);
        const title = top?.title ?? top?.value ?? itemProps?.id ?? `Item ${index + 1}`;
        return (
          <BlockCard
            key={itemProps?.id ?? index}
            clickable={clickable}
            onActivate={() =>
              activate(title, {
                itemIndex: index,
                itemId: itemProps?.id,
                itemTitle: title,
                itemSubtitle: top?.subtitle ?? top?.subtext,
                itemMetricValue: bottom?.value,
              })
            }
          >
            {renderNode(itemProps?.top)}
            {itemProps?.bottom ? (
              <div className="mt-auto min-w-0">{renderNode(itemProps.bottom)}</div>
            ) : null}
          </BlockCard>
        );
      })}
    </CardBlockGrid>
  );
}

export function ContextCardBlockRenderer({
  props,
  renderNode,
}: RenderProps<LayoutProps & { items: unknown[] }>) {
  const items = props.items ?? [];
  const streaming = useIsStreaming();
  const { clickable, activate } = useBlockAction(props.action);
  if (items.length === 0) return null;
  return (
    <CardBlockGrid
      layout={props.layout ?? 'grid'}
      responsive={props.responsive !== false}
      gap={props.gap}
      count={items.length}
    >
      {items.map((item, index) => {
        const itemProps = childProps<{
          id?: string;
          title?: string | unknown;
          body?: string;
          bgColor?: string;
          bgImageSrc?: string;
          bgImageAlt?: string;
        }>(item);
        const rawTitle = itemProps?.title;
        const extractedTitle =
          typeof rawTitle === 'string' ? rawTitle : childProps<{ text?: string }>(rawTitle)?.text;
        const title = extractedTitle ?? itemProps?.id ?? `Item ${index + 1}`;
        const safeBgImageSrc =
          typeof itemProps?.bgImageSrc === 'string' && isSafeOpenUrl(itemProps.bgImageSrc)
            ? itemProps.bgImageSrc
            : null;
        const tinted = itemProps?.bgColor === 'gray' || Boolean(safeBgImageSrc);
        return (
          <BlockCard
            key={itemProps?.id ?? index}
            clickable={clickable}
            onActivate={() =>
              activate(title, {
                itemIndex: index,
                itemId: itemProps?.id,
                itemTitle: title,
                itemBody: itemProps?.body,
                itemBgColor: itemProps?.bgColor,
                itemBgImageSrc: itemProps?.bgImageSrc,
                itemBgImageAlt: itemProps?.bgImageAlt,
              })
            }
            className={cn('relative overflow-hidden', tinted && 'bg-sunken')}
          >
            {safeBgImageSrc ? (
              <img
                src={safeBgImageSrc}
                alt={itemProps?.bgImageAlt ?? ''}
                loading="lazy"
                className="absolute inset-0 h-full w-full object-cover opacity-20"
              />
            ) : null}
            <div className="relative flex min-w-0 flex-col gap-1">
              {typeof rawTitle === 'string' ? (
                <span className="text-base font-medium break-words text-fg">{rawTitle}</span>
              ) : rawTitle ? (
                renderNode(rawTitle)
              ) : null}
              {itemProps?.body ? (
                <div className="min-w-0 text-sm break-words text-muted-foreground">
                  <Markdown text={itemProps.body} streaming={streaming} presentation="inherit" />
                </div>
              ) : null}
            </div>
          </BlockCard>
        );
      })}
    </CardBlockGrid>
  );
}

export function VisualCardBlockRenderer({
  props,
  renderNode,
}: RenderProps<LayoutProps & { items: unknown[] }>) {
  const items = props.items ?? [];
  const { clickable, activate } = useBlockAction(props.action);
  if (items.length === 0) return null;
  return (
    <CardBlockGrid
      layout={props.layout ?? 'grid'}
      responsive={props.responsive !== false}
      gap={props.gap}
      count={items.length}
      size="medium"
    >
      {items.map((item, index) => {
        const itemProps = childProps<{
          id?: string;
          body?: unknown;
          tag?: unknown;
          bgImageSrc?: string;
          bgImageAlt?: string;
        }>(item);
        const bodyProps = childProps<{ value?: string; subtext?: string }>(itemProps?.body);
        const tagProps = childProps<{ text?: string }>(itemProps?.tag);
        const label = bodyProps?.value ?? tagProps?.text ?? itemProps?.id ?? `Item ${index + 1}`;
        const safeBgImageSrc =
          typeof itemProps?.bgImageSrc === 'string' && isSafeOpenUrl(itemProps.bgImageSrc)
            ? itemProps.bgImageSrc
            : null;
        const hasImage = Boolean(safeBgImageSrc);
        return (
          <BlockCard
            key={itemProps?.id ?? index}
            clickable={clickable}
            onActivate={() =>
              activate(label, {
                itemIndex: index,
                itemId: itemProps?.id,
                itemBody: bodyProps?.value,
                itemBodySubtext: bodyProps?.subtext,
                itemTag: tagProps?.text,
                itemBgImageSrc: itemProps?.bgImageSrc,
                itemBgImageAlt: itemProps?.bgImageAlt,
              })
            }
            className="relative isolate min-h-40 justify-end overflow-hidden bg-sunken p-0"
          >
            {safeBgImageSrc ? (
              <>
                <img
                  src={safeBgImageSrc}
                  alt={itemProps?.bgImageAlt ?? ''}
                  loading="lazy"
                  className="absolute inset-0 -z-20 h-full w-full object-cover"
                />
                <div
                  aria-hidden="true"
                  data-slot="visual-card-scrim"
                  className="pointer-events-none absolute inset-0 -z-10 bg-linear-to-t from-fg/75 via-fg/35 to-transparent"
                />
              </>
            ) : null}
            <div className="flex min-w-0 flex-col gap-1.5 p-3">
              {itemProps?.tag ? <div className="relative">{renderNode(itemProps.tag)}</div> : null}
              {itemProps?.body ? (
                <div
                  className={cn(
                    'relative',
                    hasImage &&
                      'text-primary-foreground [&_.text-fg]:text-primary-foreground [&_.text-muted-foreground]:text-primary-foreground/85',
                  )}
                >
                  {renderNode(itemProps.body)}
                </div>
              ) : null}
            </div>
          </BlockCard>
        );
      })}
    </CardBlockGrid>
  );
}

const INTERACTIVE_BODY_TYPES = new Set([
  'AreaChart',
  'BarChart',
  'Button',
  'Buttons',
  'EditableTable',
  'FollowUpBlock',
  'Form',
  'IconButton',
  'LineChart',
]);

function hasInteractiveNode(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(hasInteractiveNode);
  if (typeof node !== 'object' || node === null) return false;
  const element = node as { type?: unknown; typeName?: unknown; props?: Record<string, unknown> };
  if (element.type !== 'element') return false;
  const typeName = String(element.typeName ?? '');
  if (INTERACTIVE_BODY_TYPES.has(typeName)) return true;
  if (typeName === 'ListItem') return element.props?.action != null;
  if (typeName === 'ListBlock') {
    const items = element.props?.items;
    return Array.isArray(items) && items.some(hasInteractiveNode);
  }
  return false;
}

export function CompositeCardBlockRenderer({
  props,
  renderNode,
}: RenderProps<LayoutProps & { items: unknown[] }>) {
  const items = props.items ?? [];
  const { clickable, activate } = useBlockAction(props.action);
  if (items.length === 0) return null;
  return (
    <CardBlockGrid
      layout={props.layout ?? 'grid'}
      responsive={props.responsive !== false}
      gap={props.gap}
      count={items.length}
      size="medium"
    >
      {items.map((item, index) => {
        const itemProps = childProps<{
          id?: string;
          header?: unknown;
          body?: unknown[];
          footer?: { price?: unknown; button?: unknown };
        }>(item);
        const headerProps = childProps<{
          title?: string;
          value?: string;
          subtitle?: string;
          subtext?: string;
          alt?: string;
        }>(itemProps?.header);
        const headerTitle = headerProps?.title ?? headerProps?.value;
        const headerSubtitle = headerProps?.subtitle ?? headerProps?.subtext;
        const headerAlt = headerProps?.alt;
        const label = headerTitle ?? headerAlt ?? itemProps?.id ?? `Item ${index + 1}`;
        const footerPrice = childProps<{ value?: string }>(itemProps?.footer?.price)?.value;
        const footerButtonLabel = childProps<{ label?: string }>(itemProps?.footer?.button)?.label;

        const bodyItems = Array.isArray(itemProps?.body) ? itemProps.body : [];
        const interactiveBody = hasInteractiveNode(bodyItems);
        const headerNode = itemProps?.header ? (
          <div className="min-w-0">{renderNode(itemProps.header)}</div>
        ) : null;
        const seenBodyTypes = new Map<string, number>();
        const bodyEntries = bodyItems.map((node) => {
          const base =
            typeof node === 'object' && node !== null
              ? String((node as { typeName?: unknown }).typeName ?? 'node')
              : typeof node;
          const count = (seenBodyTypes.get(base) ?? 0) + 1;
          seenBodyTypes.set(base, count);
          return { key: count === 1 ? base : `${base}-${count}`, node };
        });
        const bodyNode =
          bodyEntries.length > 0 ? (
            <div className="flex min-w-0 flex-col gap-2">
              {bodyEntries.map(({ key, node }) => (
                <Fragment key={key}>{renderNode(normalizeCompositeBodyNode(node))}</Fragment>
              ))}
            </div>
          ) : null;
        const footerNode = itemProps?.footer ? (
          <div className="mt-auto flex min-w-0 flex-col gap-2 border-t border-line pt-2">
            <div className="min-w-0">{renderNode(itemProps.footer.price)}</div>
            {itemProps.footer.button ? (
              <div className="min-w-0">{renderNode(itemProps.footer.button)}</div>
            ) : null}
          </div>
        ) : null;

        const cardContext = {
          itemIndex: index,
          itemId: itemProps?.id,
          itemTitle: label,
          itemHeaderSubtitle: headerSubtitle,
          itemFooterPrice: footerPrice,
          itemFooterButtonLabel: footerButtonLabel,
        };

        if (clickable && interactiveBody) {
          if (headerNode) {
            return (
              <BlockCard
                key={itemProps?.id ?? index}
                clickable
                onActivate={() => activate(label, cardContext)}
                footer={
                  <>
                    {bodyNode}
                    {footerNode}
                  </>
                }
              >
                {headerNode}
              </BlockCard>
            );
          }
          return (
            <BlockCard key={itemProps?.id ?? index} clickable={false}>
              {bodyNode}
              {footerNode}
            </BlockCard>
          );
        }

        const splitFooter = clickable && Boolean(itemProps?.footer?.button);
        return (
          <BlockCard
            key={itemProps?.id ?? index}
            clickable={clickable}
            onActivate={() => activate(label, cardContext)}
            {...(splitFooter ? { footer: footerNode } : {})}
          >
            {headerNode}
            {bodyNode}
            {splitFooter ? null : footerNode}
          </BlockCard>
        );
      })}
    </CardBlockGrid>
  );
}

const CARD_CHART_TYPES = new Set(['BarChart', 'LineChart', 'AreaChart']);

function normalizeCompositeBodyNode(node: unknown) {
  if (typeof node !== 'object' || node === null) return node;
  const element = node as { type?: unknown; typeName?: unknown; props?: Record<string, unknown> };
  if (element.type !== 'element') return node;
  const typeName = String(element.typeName ?? '');
  const props = element.props ?? {};
  if (CARD_CHART_TYPES.has(typeName)) {
    return { ...element, props: { ...props, height: props.height ?? 192 } };
  }
  if (typeName === 'EntityList') {
    return { ...element, props: { ...props, size: 'small', header: undefined, footer: undefined } };
  }
  if (typeName === 'ListBlock') {
    return { ...element, props: { ...props, size: props.size ?? 'small' } };
  }
  return node;
}
