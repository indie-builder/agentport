import { useIsStreaming } from '@openuidev/react-lang';
import { Fragment, type ReactNode } from 'react';
import { Markdown } from '../../components/markdown.js';
import { cn } from '../../lib/cn.js';
import {
  BlockCard,
  BlockCardGrid,
  type BlockLayoutProps,
  childProps,
  keyedBy,
  type RenderProps,
} from './shared.js';

function withElementProps(node: unknown, overrides: Record<string, unknown>) {
  if (typeof node !== 'object' || node === null) return node;
  const element = node as { type?: unknown; props?: Record<string, unknown> };
  return element.type === 'element'
    ? { ...element, props: { ...(element.props ?? {}), ...overrides } }
    : node;
}

function renderCardBlock<T extends { id?: string }>(
  props: BlockLayoutProps & { items: unknown[] },
  size: 'small' | 'overview' | 'medium',
  build: (
    p: T,
    index: number,
  ) => {
    title: string;
    context: Record<string, unknown>;
    className?: string;
    clickable?: boolean;
    footer?: ReactNode;
    body: ReactNode;
  },
) {
  return (
    <BlockCardGrid
      layoutProps={props}
      items={props.items ?? []}
      size={size}
      renderItem={(item, index, { clickable, activate }) => {
        const p = (childProps<T>(item) ?? {}) as T;
        const spec = build(p, index);
        return (
          <BlockCard
            key={p.id ?? index}
            clickable={spec.clickable ?? clickable}
            onActivate={() =>
              activate(spec.title, { itemIndex: index, itemId: p.id, ...spec.context })
            }
            {...(spec.className ? { className: spec.className } : {})}
            {...(spec.footer !== undefined ? { footer: spec.footer } : {})}
          >
            {spec.body}
          </BlockCard>
        );
      }}
    />
  );
}

const BgCover = ({
  src,
  alt,
  className,
}: {
  src: string;
  alt?: string | undefined;
  className: string;
}) => (
  <img
    src={src}
    alt={alt ?? ''}
    loading="lazy"
    className={cn('absolute inset-0 h-full w-full object-cover', className)}
  />
);

export function SnippetCardBlockRenderer({
  props,
  renderNode,
}: RenderProps<BlockLayoutProps & { items: unknown[] }>) {
  return renderCardBlock<{ id?: string; lhs?: unknown; rhs?: unknown }>(props, 'small', (p, i) => {
    const lhs = childProps<{ title?: string; subtitle?: string }>(p.lhs);
    const rhs = childProps<{ value?: string }>(p.rhs);
    const title = lhs?.title ?? p.id ?? `Item ${i + 1}`;
    return {
      title,
      context: { itemTitle: lhs?.title, itemSubtitle: lhs?.subtitle, itemValue: rhs?.value },
      body: (
        <div className="flex min-w-0 items-center justify-between gap-2">
          <div className="min-w-0">{renderNode(p.lhs)}</div>
          {p.rhs ? (
            <div className="shrink-0 text-right">
              {renderNode(withElementProps(p.rhs, { size: 'xs' }))}
            </div>
          ) : null}
        </div>
      ),
    };
  });
}

export function OverviewCardBlockRenderer({
  props,
  renderNode,
}: RenderProps<BlockLayoutProps & { items: unknown[] }>) {
  return renderCardBlock<{ id?: string; top?: unknown; bottom?: unknown }>(
    props,
    'overview',
    (p, i) => {
      const top = childProps<{
        title?: string;
        value?: string;
        subtitle?: string;
        subtext?: string;
      }>(p.top);
      const bottom = childProps<{ value?: string }>(p.bottom);
      const title = top?.title ?? top?.value ?? p.id ?? `Item ${i + 1}`;
      return {
        title,
        context: {
          itemTitle: title,
          itemSubtitle: top?.subtitle ?? top?.subtext,
          itemMetricValue: bottom?.value,
        },
        body: (
          <>
            {renderNode(p.top)}
            {p.bottom ? <div className="mt-auto min-w-0">{renderNode(p.bottom)}</div> : null}
          </>
        ),
      };
    },
  );
}

export function ContextCardBlockRenderer({
  props,
  renderNode,
}: RenderProps<BlockLayoutProps & { items: unknown[] }>) {
  const streaming = useIsStreaming();
  return renderCardBlock<{
    id?: string;
    title?: unknown;
    body?: string;
    bgColor?: string;
    bgImageSrc?: string;
    bgImageAlt?: string;
  }>(props, 'small', (p, i) => {
    const extracted =
      typeof p.title === 'string' ? p.title : childProps<{ text?: string }>(p.title)?.text;
    const title = extracted ?? p.id ?? `Item ${i + 1}`;
    const tinted = p.bgColor === 'gray' || Boolean(p.bgImageSrc);
    return {
      title,
      className: cn('relative overflow-hidden', tinted && 'bg-sunken'),
      context: {
        itemTitle: title,
        itemBody: p.body,
        itemBgColor: p.bgColor,
        itemBgImageSrc: p.bgImageSrc,
        itemBgImageAlt: p.bgImageAlt,
      },
      body: (
        <>
          {p.bgImageSrc ? (
            <BgCover src={p.bgImageSrc} alt={p.bgImageAlt} className="opacity-20" />
          ) : null}
          <div className="relative flex min-w-0 flex-col gap-1">
            {typeof p.title === 'string' ? (
              <span className="text-base font-medium break-words text-fg">{p.title}</span>
            ) : p.title ? (
              renderNode(p.title)
            ) : null}
            {p.body ? (
              <div className="min-w-0 text-sm break-words text-muted-foreground">
                <Markdown text={p.body} streaming={streaming} presentation="inherit" />
              </div>
            ) : null}
          </div>
        </>
      ),
    };
  });
}

export function VisualCardBlockRenderer({
  props,
  renderNode,
}: RenderProps<BlockLayoutProps & { items: unknown[] }>) {
  return renderCardBlock<{
    id?: string;
    body?: unknown;
    tag?: unknown;
    bgImageSrc?: string;
    bgImageAlt?: string;
  }>(props, 'medium', (p, i) => {
    const bodyProps = childProps<{ value?: string; subtext?: string }>(p.body);
    const tagProps = childProps<{ text?: string }>(p.tag);
    return {
      title: bodyProps?.value ?? tagProps?.text ?? p.id ?? `Item ${i + 1}`,
      className: 'relative isolate min-h-40 justify-end overflow-hidden bg-sunken p-0',
      context: {
        itemBody: bodyProps?.value,
        itemBodySubtext: bodyProps?.subtext,
        itemTag: tagProps?.text,
        itemBgImageSrc: p.bgImageSrc,
        itemBgImageAlt: p.bgImageAlt,
      },
      body: (
        <>
          {p.bgImageSrc ? (
            <>
              <BgCover src={p.bgImageSrc} alt={p.bgImageAlt} className="-z-20" />
              <div
                aria-hidden="true"
                data-slot="visual-card-scrim"
                className="pointer-events-none absolute inset-0 -z-10 bg-linear-to-t from-fg/75 via-fg/35 to-transparent"
              />
            </>
          ) : null}
          <div className="flex min-w-0 flex-col gap-1.5 p-3">
            {p.tag ? <div className="relative">{renderNode(p.tag)}</div> : null}
            {p.body ? (
              <div
                className={cn(
                  'relative',
                  p.bgImageSrc &&
                    'text-primary-foreground [&_.text-fg]:text-primary-foreground [&_.text-muted-foreground]:text-primary-foreground/85',
                )}
              >
                {renderNode(p.body)}
              </div>
            ) : null}
          </div>
        </>
      ),
    };
  });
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
const CARD_CHART_TYPES = new Set(['BarChart', 'LineChart', 'AreaChart']);

function hasInteractiveNode(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(hasInteractiveNode);
  if (typeof node !== 'object' || node === null) return false;
  const el = node as { type?: unknown; typeName?: unknown; props?: Record<string, unknown> };
  if (el.type !== 'element') return false;
  const typeName = String(el.typeName ?? '');
  if (INTERACTIVE_BODY_TYPES.has(typeName)) return true;
  if (typeName === 'ListItem') return el.props?.action != null;
  return (
    typeName === 'ListBlock' &&
    Array.isArray(el.props?.items) &&
    el.props.items.some(hasInteractiveNode)
  );
}

function normalizeCompositeBodyNode(node: unknown) {
  if (typeof node !== 'object' || node === null) return node;
  const el = node as { type?: unknown; typeName?: unknown; props?: Record<string, unknown> };
  if (el.type !== 'element') return node;
  const typeName = String(el.typeName ?? '');
  const p = el.props ?? {};
  if (CARD_CHART_TYPES.has(typeName)) return { ...el, props: { ...p, height: p.height ?? 192 } };
  if (typeName === 'EntityList')
    return { ...el, props: { ...p, size: 'small', header: undefined, footer: undefined } };
  if (typeName === 'ListBlock') return { ...el, props: { ...p, size: p.size ?? 'small' } };
  return node;
}

export function CompositeCardBlockRenderer({
  props,
  renderNode,
}: RenderProps<BlockLayoutProps & { items: unknown[] }>) {
  return (
    <BlockCardGrid
      layoutProps={props}
      items={props.items ?? []}
      size="medium"
      renderItem={(item, index, { clickable, activate }) => {
        const p = childProps<{
          id?: string;
          header?: unknown;
          body?: unknown[];
          footer?: { price?: unknown; button?: unknown };
        }>(item);
        const h = childProps<{
          title?: string;
          value?: string;
          subtitle?: string;
          subtext?: string;
          alt?: string;
        }>(p?.header);
        const label = h?.title ?? h?.value ?? h?.alt ?? p?.id ?? `Item ${index + 1}`;
        const bodyItems = Array.isArray(p?.body) ? p.body : [];
        const headerNode = p?.header ? <div className="min-w-0">{renderNode(p.header)}</div> : null;
        const bodyNode =
          bodyItems.length > 0 ? (
            <div className="flex min-w-0 flex-col gap-2">
              {keyedBy(bodyItems, (node) =>
                typeof node === 'object' && node !== null
                  ? String((node as { typeName?: unknown }).typeName ?? 'node')
                  : 'node',
              ).map(({ item: node, key }) => (
                <Fragment key={key}>{renderNode(normalizeCompositeBodyNode(node))}</Fragment>
              ))}
            </div>
          ) : null;
        const footerNode = p?.footer ? (
          <div className="mt-auto flex min-w-0 flex-col gap-2 border-t border-line pt-2">
            <div className="min-w-0">{renderNode(p.footer.price)}</div>
            {p.footer.button ? <div className="min-w-0">{renderNode(p.footer.button)}</div> : null}
          </div>
        ) : null;
        const ctx = {
          itemIndex: index,
          itemId: p?.id,
          itemTitle: label,
          itemHeaderSubtitle: h?.subtitle ?? h?.subtext,
          itemFooterPrice: childProps<{ value?: string }>(p?.footer?.price)?.value,
          itemFooterButtonLabel: childProps<{ label?: string }>(p?.footer?.button)?.label,
        };
        const interactiveBody = clickable && hasInteractiveNode(bodyItems);
        const cardClickable = clickable && (!interactiveBody || Boolean(headerNode));
        const splitFooter = interactiveBody
          ? Boolean(headerNode)
          : clickable && Boolean(p?.footer?.button);
        const footer = interactiveBody ? (
          <>
            {bodyNode}
            {footerNode}
          </>
        ) : (
          footerNode
        );
        return (
          <BlockCard
            key={p?.id ?? index}
            clickable={cardClickable}
            onActivate={() => activate(label, ctx)}
            {...(splitFooter ? { footer } : {})}
          >
            {headerNode}
            {!interactiveBody ? bodyNode : null}
            {splitFooter ? null : footerNode}
          </BlockCard>
        );
      }}
    />
  );
}
