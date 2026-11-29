import { Fragment } from 'react';
import {
  BlockCard,
  BlockCardGrid,
  type BlockLayoutProps,
  childProps,
  keyedBy,
  type RenderProps,
} from '../shared.js';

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
        const label =
          headerProps?.title ??
          headerProps?.value ??
          headerProps?.alt ??
          itemProps?.id ??
          `Item ${index + 1}`;
        const bodyItems = Array.isArray(itemProps?.body) ? itemProps.body : [];
        const interactiveBody = hasInteractiveNode(bodyItems);
        const headerNode = itemProps?.header ? (
          <div className="min-w-0">{renderNode(itemProps.header)}</div>
        ) : null;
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
          itemHeaderSubtitle: headerProps?.subtitle ?? headerProps?.subtext,
          itemFooterPrice: childProps<{ value?: string }>(itemProps?.footer?.price)?.value,
          itemFooterButtonLabel: childProps<{ label?: string }>(itemProps?.footer?.button)?.label,
        };

        if (clickable && interactiveBody) {
          return headerNode ? (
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
          ) : (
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
      }}
    />
  );
}
