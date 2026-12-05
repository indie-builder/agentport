import { type ReactNode, type RefObject, useCallback, useRef, useState } from 'react';
import { cn } from '../lib/cn.js';
import { InspectorSheet, type InspectorSheetProps } from './inspector-sheet.js';
import { type RecordRow, RecordRows } from './record-rows.js';

export type InspectorRow = RecordRow;
export type InspectorSectionSpec = {
  title?: string | undefined;
  badge?: ReactNode | undefined;
  rows?: RecordRow[] | undefined;
  content?: ReactNode | undefined;
};

export function useInspector<T>() {
  const [item, setItem] = useState<T | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const open = useCallback((next: T, trigger?: HTMLElement | null) => {
    if (trigger) triggerRef.current = trigger;
    setItem(next);
  }, []);
  const close = useCallback(() => setItem(null), []);
  return { item, open, close, triggerRef, setItem };
}

export const InspectorSection = ({
  title,
  badge,
  rows,
  divided = true,
  children,
  className,
}: {
  title?: string | undefined;
  badge?: ReactNode | undefined;
  rows?: RecordRow[] | undefined;
  divided?: boolean | undefined;
  children?: ReactNode | undefined;
  className?: string | undefined;
}) => (
  <section
    className={cn('flex min-w-0 flex-col gap-3', divided && 'border-t border-line pt-5', className)}
  >
    {(title || badge) && (
      <div className="flex items-center justify-between gap-2">
        {title && <h2 className="text-sm font-medium text-fg">{title}</h2>}
        {badge}
      </div>
    )}
    {rows && rows.length > 0 && <RecordRows rows={rows} />}
    {children}
  </section>
);

const pick = <T, R>(v: R | ((item: T) => R) | undefined, item: T): R | undefined =>
  typeof v === 'function' ? (v as (item: T) => R)(item) : v;

export type DetailInspectorProps<T> = {
  item: T | null;
  onClose: () => void;
  triggerRef?: RefObject<HTMLElement | null> | undefined;
  title: string | ((item: T) => string);
  description?: ReactNode | ((item: T) => ReactNode) | undefined;
  eyebrow?: ReactNode | ((item: T) => ReactNode) | undefined;
  actions?: ReactNode | ((item: T) => ReactNode) | undefined;
  footer?: ReactNode | ((item: T) => ReactNode) | undefined;
  rows?: ((item: T) => RecordRow[]) | undefined;
  sections?: ((item: T) => InspectorSectionSpec[]) | undefined;
  children?: ((item: T) => ReactNode) | undefined;
  size?: InspectorSheetProps['size'];
  closeDisabled?: boolean | undefined;
  className?: string | undefined;
};

export function DetailInspector<T>(p: DetailInspectorProps<T>) {
  const snapRef = useRef<T | null>(null);
  if (p.item !== null) snapRef.current = p.item;
  const shown = p.item ?? snapRef.current;
  const focus = p.triggerRef
    ? () => (p.triggerRef?.current?.isConnected ? p.triggerRef.current : null)
    : undefined;
  return (
    <InspectorSheet
      open={p.item !== null}
      onOpenChange={(open) => {
        if (!open) p.onClose();
      }}
      onOpenChangeComplete={(open) => {
        if (!open) snapRef.current = null;
      }}
      title={shown ? (pick(p.title, shown) ?? '') : ''}
      description={shown ? pick(p.description, shown) : undefined}
      eyebrow={shown ? pick(p.eyebrow, shown) : undefined}
      actions={shown ? pick(p.actions, shown) : undefined}
      footer={shown ? pick(p.footer, shown) : undefined}
      size={p.size ?? 'md'}
      closeDisabled={p.closeDisabled}
      className={p.className}
      finalFocus={focus}
    >
      {shown && (
        <div className="flex min-w-0 flex-col gap-6">
          {p.rows && <RecordRows rows={p.rows(shown)} />}
          {p.sections?.(shown).map((sec, idx) => (
            <InspectorSection
              key={sec.title ?? idx}
              title={sec.title}
              badge={sec.badge}
              rows={sec.rows}
              divided={idx > 0 || Boolean(p.rows)}
            >
              {sec.content}
            </InspectorSection>
          ))}
          {p.children?.(shown)}
        </div>
      )}
    </InspectorSheet>
  );
}
