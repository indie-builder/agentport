import { useIsStreaming } from '@openuidev/react-lang';
import { Markdown } from '../../../components/markdown.js';
import { cn } from '../../../lib/cn.js';
import {
  BlockCard,
  BlockCardGrid,
  type BlockLayoutProps,
  childProps,
  type RenderProps,
} from '../shared.js';

function withElementProps(node: unknown, overrides: Record<string, unknown>) {
  if (typeof node !== 'object' || node === null) return node;
  const element = node as { type?: unknown; props?: Record<string, unknown> };
  return element.type === 'element'
    ? { ...element, props: { ...(element.props ?? {}), ...overrides } }
    : node;
}

export function SnippetCardBlockRenderer({
  props,
  renderNode,
}: RenderProps<BlockLayoutProps & { items: unknown[] }>) {
  return (
    <BlockCardGrid
      layoutProps={props}
      items={props.items ?? []}
      renderItem={(item, index, { clickable, activate }) => {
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
      }}
    />
  );
}

export function OverviewCardBlockRenderer({
  props,
  renderNode,
}: RenderProps<BlockLayoutProps & { items: unknown[] }>) {
  return (
    <BlockCardGrid
      layoutProps={props}
      items={props.items ?? []}
      size="overview"
      renderItem={(item, index, { clickable, activate }) => {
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
      }}
    />
  );
}

export function ContextCardBlockRenderer({
  props,
  renderNode,
}: RenderProps<BlockLayoutProps & { items: unknown[] }>) {
  const streaming = useIsStreaming();
  return (
    <BlockCardGrid
      layoutProps={props}
      items={props.items ?? []}
      renderItem={(item, index, { clickable, activate }) => {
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
        const tinted = itemProps?.bgColor === 'gray' || Boolean(itemProps?.bgImageSrc);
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
            {itemProps?.bgImageSrc ? (
              <img
                src={itemProps.bgImageSrc}
                alt={itemProps.bgImageAlt ?? ''}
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
      }}
    />
  );
}

export function VisualCardBlockRenderer({
  props,
  renderNode,
}: RenderProps<BlockLayoutProps & { items: unknown[] }>) {
  return (
    <BlockCardGrid
      layoutProps={props}
      items={props.items ?? []}
      size="medium"
      renderItem={(item, index, { clickable, activate }) => {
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
        const hasImage = Boolean(itemProps?.bgImageSrc);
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
            {itemProps?.bgImageSrc ? (
              <>
                <img
                  src={itemProps.bgImageSrc}
                  alt={itemProps.bgImageAlt ?? ''}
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
      }}
    />
  );
}
