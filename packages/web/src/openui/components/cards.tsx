import { useIsStreaming, useTriggerAction } from '@openuidev/react-lang';
import { Fragment, type ReactNode, useState } from 'react';

import { Markdown } from '../../components/markdown.js';
import { cn } from '../../lib/cn.js';
import {
  type AnyRenderer,
  BlockCard,
  CardBlockGrid,
  childProps,
  type RenderProps,
  safeUrl,
  str,
  uniqueKeys,
  withItemContext,
} from './shared.js';

type BlockProps = {
  layout: 'grid' | 'carousel';
  responsive: boolean;
  action?: unknown;
  gap?: number | string;
  items: unknown[];
};
type ElNode = { type?: unknown; typeName?: unknown; props?: Record<string, unknown> };
type ItemCtx = {
  item: unknown;
  i: number;
  clickable: boolean;
  streaming: boolean;
  activate: (label: string, context: Record<string, unknown>) => void;
  renderNode: (v: unknown) => ReactNode;
};

const INTERACTIVE = new Set([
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
const CARD_CHARTS = new Set(['BarChart', 'LineChart', 'AreaChart']);
const asEl = (n: unknown): ElNode | null =>
  typeof n === 'object' && n !== null && (n as ElNode).type === 'element' ? (n as ElNode) : null;

function hasInteractiveNode(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(hasInteractiveNode);
  const el = asEl(node);
  if (!el) return false;
  const name = str(el.typeName);
  if (INTERACTIVE.has(name)) return true;
  if (name === 'ListItem') return el.props?.action != null;
  return name === 'ListBlock' && Array.isArray(el.props?.items) && el.props.items.some(hasInteractiveNode);
}

function normalizeBodyNode(node: unknown) {
  const el = asEl(node);
  if (!el) return node;
  const name = str(el.typeName);
  const p = el.props ?? {};
  if (CARD_CHARTS.has(name)) return { ...el, props: { ...p, height: p.height ?? 192 } };
  if (name === 'EntityList') return { ...el, props: { ...p, size: 'small', header: undefined, footer: undefined } };
  if (name === 'ListBlock') return { ...el, props: { ...p, size: p.size ?? 'small' } };
  return node;
}

function CardBlockView({
  props,
  renderNode,
  size,
  renderItem,
}: {
  props: BlockProps;
  renderNode: (v: unknown) => ReactNode;
  size?: 'small' | 'medium' | 'overview';
  renderItem: (ctx: ItemCtx) => ReactNode;
}) {
  const trigger = useTriggerAction();
  const streaming = useIsStreaming();
  const items = props.items ?? [];
  if (!items.length) return null;
  const clickable = props.action != null && !streaming;
  const activate = (label: string, context: Record<string, unknown>) => {
    if (clickable)
      void trigger(label || 'Open', undefined, withItemContext(props.action, context) as Parameters<typeof trigger>[2]);
  };
  return (
    <CardBlockGrid
      layout={props.layout ?? 'grid'}
      responsive={props.responsive !== false}
      gap={props.gap}
      count={items.length}
      {...(size ? { size } : {})}
    >
      {items.map((item, i) => renderItem({ item, i, clickable, streaming, activate, renderNode }))}
    </CardBlockGrid>
  );
}

const cardBlock =
  (size: 'small' | 'medium' | 'overview' | undefined, renderItem: (ctx: ItemCtx) => ReactNode) =>
  ({ props, renderNode }: RenderProps<BlockProps>) => (
    <CardBlockView props={props} renderNode={renderNode} {...(size ? { size } : {})} renderItem={renderItem} />
  );

function ContextCardView({ item, i, clickable, streaming, activate, renderNode }: ItemCtx) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const p = childProps<{
    id?: string;
    title?: unknown;
    body?: string;
    bgColor?: string;
    bgImageSrc?: string;
    bgImageAlt?: string;
  }>(item);
  const raw = p?.title;
  const title = (typeof raw === 'string' ? raw : childProps<{ text?: string }>(raw)?.text) ?? p?.id ?? `Item ${i + 1}`;
  const bgSrc = safeUrl(p?.bgImageSrc);
  const showBg = Boolean(bgSrc && failedSrc !== bgSrc);
  const ctx = {
    itemIndex: i,
    itemId: p?.id,
    itemTitle: title,
    itemBody: p?.body,
    itemBgColor: p?.bgColor,
    itemBgImageSrc: p?.bgImageSrc,
    itemBgImageAlt: p?.bgImageAlt,
  };
  return (
    <BlockCard
      clickable={clickable}
      onActivate={() => activate(title, ctx)}
      className={cn('relative overflow-hidden', (p?.bgColor === 'gray' || showBg) && 'bg-sunken')}
    >
      {showBg && bgSrc ? (
        <img
          src={bgSrc}
          alt={p?.bgImageAlt ?? ''}
          loading="lazy"
          onError={() => setFailedSrc(bgSrc)}
          className="absolute inset-0 h-full w-full object-cover opacity-20"
        />
      ) : null}
      <div className="relative flex min-w-0 flex-col gap-1">
        {typeof raw === 'string' ? (
          <span className="text-base font-medium break-words text-fg">{raw}</span>
        ) : raw ? (
          renderNode(raw)
        ) : null}
        {p?.body ? (
          <div className="min-w-0 text-sm break-words text-muted-foreground">
            <Markdown text={p.body} streaming={streaming} presentation="inherit" />
          </div>
        ) : null}
      </div>
    </BlockCard>
  );
}

function VisualCardView({ item, i, clickable, activate, renderNode }: ItemCtx) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const p = childProps<{
    id?: string;
    body?: unknown;
    tag?: unknown;
    bgImageSrc?: string;
    bgImageAlt?: string;
  }>(item);
  const body = childProps<{ value?: string; subtext?: string }>(p?.body);
  const tag = childProps<{ text?: string }>(p?.tag);
  const label = body?.value ?? tag?.text ?? p?.id ?? `Item ${i + 1}`;
  const bgSrc = safeUrl(p?.bgImageSrc);
  const showBg = Boolean(bgSrc && failedSrc !== bgSrc);
  const ctx = {
    itemIndex: i,
    itemId: p?.id,
    itemBody: body?.value,
    itemBodySubtext: body?.subtext,
    itemTag: tag?.text,
    itemBgImageSrc: p?.bgImageSrc,
    itemBgImageAlt: p?.bgImageAlt,
  };
  return (
    <BlockCard
      clickable={clickable}
      onActivate={() => activate(label, ctx)}
      className="relative isolate min-h-40 justify-end overflow-hidden bg-sunken p-0"
    >
      {showBg && bgSrc ? (
        <>
          <img
            src={bgSrc}
            alt={p?.bgImageAlt ?? ''}
            loading="lazy"
            onError={() => setFailedSrc(bgSrc)}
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
        {p?.tag ? <div className="relative">{renderNode(p.tag)}</div> : null}
        {p?.body ? (
          <div
            className={cn(
              'relative',
              showBg &&
                'text-primary-foreground [&_.text-fg]:text-primary-foreground [&_.text-muted-foreground]:text-primary-foreground/85',
            )}
          >
            {renderNode(p.body)}
          </div>
        ) : null}
      </div>
    </BlockCard>
  );
}

export const CARD_RENDERERS: Record<string, AnyRenderer> = {
  SnippetCardBlock: cardBlock(undefined, ({ item, i, clickable, activate, renderNode }) => {
    const p = childProps<{ id?: string; lhs?: unknown; rhs?: unknown }>(item);
    const lhs = childProps<{ title?: string; subtitle?: string }>(p?.lhs);
    const title = lhs?.title ?? p?.id ?? `Item ${i + 1}`;
    const rhsEl = asEl(p?.rhs);
    const ctx = {
      itemIndex: i,
      itemId: p?.id,
      itemTitle: lhs?.title,
      itemSubtitle: lhs?.subtitle,
      itemValue: childProps<{ value?: string }>(p?.rhs)?.value,
    };
    return (
      <BlockCard key={p?.id ?? i} clickable={clickable} onActivate={() => activate(title, ctx)}>
        <div className="flex min-w-0 items-center justify-between gap-2">
          <div className="min-w-0">{renderNode(p?.lhs)}</div>
          {p?.rhs ? (
            <div className="shrink-0 text-right">
              {renderNode(rhsEl ? { ...rhsEl, props: { ...rhsEl.props, size: 'xs' } } : p.rhs)}
            </div>
          ) : null}
        </div>
      </BlockCard>
    );
  }),

  OverviewCardBlock: cardBlock('overview', ({ item, i, clickable, activate, renderNode }) => {
    const p = childProps<{ id?: string; top?: unknown; bottom?: unknown }>(item);
    const top = childProps<{ title?: string; value?: string; subtitle?: string; subtext?: string }>(p?.top);
    const title = top?.title ?? top?.value ?? p?.id ?? `Item ${i + 1}`;
    const ctx = {
      itemIndex: i,
      itemId: p?.id,
      itemTitle: title,
      itemSubtitle: top?.subtitle ?? top?.subtext,
      itemMetricValue: childProps<{ value?: string }>(p?.bottom)?.value,
    };
    return (
      <BlockCard key={p?.id ?? i} clickable={clickable} onActivate={() => activate(title, ctx)}>
        {renderNode(p?.top)}
        {p?.bottom ? <div className="mt-auto min-w-0">{renderNode(p.bottom)}</div> : null}
      </BlockCard>
    );
  }),

  ContextCardBlock: cardBlock(undefined, (ctx) => (
    <ContextCardView key={childProps<{ id?: string }>(ctx.item)?.id ?? ctx.i} {...ctx} />
  )),

  VisualCardBlock: cardBlock('medium', (ctx) => (
    <VisualCardView key={childProps<{ id?: string }>(ctx.item)?.id ?? ctx.i} {...ctx} />
  )),

  CompositeCardBlock: cardBlock('medium', ({ item, i, clickable, activate, renderNode }) => {
    const p = childProps<{
      id?: string;
      header?: unknown;
      body?: unknown[];
      footer?: { price?: unknown; button?: unknown };
    }>(item);
    const hdr = childProps<{
      title?: string;
      value?: string;
      subtitle?: string;
      subtext?: string;
      alt?: string;
    }>(p?.header);
    const label = hdr?.title ?? hdr?.value ?? hdr?.alt ?? p?.id ?? `Item ${i + 1}`;
    const bodyItems = Array.isArray(p?.body) ? p.body : [];
    const bodyKeys = uniqueKeys(bodyItems, (n) =>
      typeof n === 'object' && n !== null ? str((n as ElNode).typeName, 'node') : typeof n,
    );
    const headerNode = p?.header ? <div className="min-w-0">{renderNode(p.header)}</div> : null;
    const bodyNode = bodyItems.length ? (
      <div className="flex min-w-0 flex-col gap-2">
        {bodyItems.map((n, j) => (
          <Fragment key={bodyKeys[j]}>{renderNode(normalizeBodyNode(n))}</Fragment>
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
      itemIndex: i,
      itemId: p?.id,
      itemTitle: label,
      itemHeaderSubtitle: hdr?.subtitle ?? hdr?.subtext,
      itemFooterPrice: childProps<{ value?: string }>(p?.footer?.price)?.value,
      itemFooterButtonLabel: childProps<{ label?: string }>(p?.footer?.button)?.label,
    };
    if (clickable && hasInteractiveNode(bodyItems)) {
      return headerNode ? (
        <BlockCard
          key={p?.id ?? i}
          clickable
          onActivate={() => activate(label, ctx)}
          footer={
            <>
              {bodyNode}
              {footerNode}
            </>
          }
        >
          {headerNode}
        </BlockCard>
      ) : (
        <BlockCard key={p?.id ?? i} clickable={false}>
          {bodyNode}
          {footerNode}
        </BlockCard>
      );
    }
    const split = clickable && Boolean(p?.footer?.button);
    return (
      <BlockCard
        key={p?.id ?? i}
        clickable={clickable}
        onActivate={() => activate(label, ctx)}
        {...(split ? { footer: footerNode } : {})}
      >
        {headerNode}
        {bodyNode}
        {split ? null : footerNode}
      </BlockCard>
    );
  }),
};
