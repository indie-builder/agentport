import { type PartProps, renderElement } from '@ui-sdk/react/primitive';
import type { ComponentProps, ElementType, JSX, ReactNode } from 'react';

import { cn } from '@/lib/cn';

export type OptClass<T extends { className?: unknown }> = Omit<T, 'className'> & {
  className?: T['className'] | undefined;
};

export type ElementPartProps<Tag extends keyof JSX.IntrinsicElements, State> = Omit<
  PartProps<Tag, State>,
  'className' | 'style' | 'render' | 'children'
> & {
  className?: PartProps<Tag, State>['className'] | undefined;
  style?: PartProps<Tag, State>['style'] | undefined;
  render?: PartProps<Tag, State>['render'] | undefined;
  children?: PartProps<Tag, State>['children'] | undefined;
};

export const mergeClassName = <S,>(base: string, className: string | ((state: S) => string | undefined) | undefined) =>
  typeof className === 'function' ? (state: S) => cn(base, className(state)) : cn(base, className);

export function defined<T extends Record<string, unknown>>(obj: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  const out: Record<string, unknown> = {};
  for (const k in obj) if (obj[k] !== undefined) out[k] = obj[k];
  return out as { [K in keyof T]?: Exclude<T[K], undefined> };
}

export function styled<C extends ElementType>(Comp: C, base: string, defaults?: Record<string, unknown>) {
  type Props = ComponentProps<C>;
  return ({ className, ...props }: Props extends { className?: unknown } ? OptClass<Props> : Props) => {
    const Tag = Comp as ElementType;
    return (
      <Tag
        {...defaults}
        {...props}
        className={mergeClassName(base, className as string | ((s: never) => string | undefined) | undefined)}
      />
    );
  };
}

type VDef = Record<string, string> | string | readonly [string, string];
type VMap = Record<string, VDef>;
type VProps<V extends VMap> = {
  [K in keyof V]?: (V[K] extends string | readonly [string, string] ? boolean : keyof V[K]) | null | undefined;
};

export function vstyled<C extends ElementType, V extends VMap>(
  Comp: C,
  base: string,
  variants: V,
  opts?: {
    defaults?: {
      [K in keyof V]?: V[K] extends string | readonly [string, string] ? boolean : keyof V[K];
    };
    data?: (keyof V)[];
    props?: Record<string, unknown>;
  },
) {
  type Props = ComponentProps<C>;
  type Base = Props extends { className?: unknown } ? OptClass<Props> : Props;
  return (raw: Omit<Base, keyof V> & VProps<V>) => {
    const rest: Record<string, unknown> = { ...opts?.props };
    const extra = [base];
    const dataAttrs: Record<string, unknown> = {};
    for (const k in raw) if (k !== 'className' && !(k in variants)) rest[k] = raw[k as keyof typeof raw];
    for (const k in variants) {
      const def = variants[k];
      const rawVal = (raw as Record<string, unknown>)[k];
      if (typeof def === 'string') {
        const on = Boolean(rawVal ?? opts?.defaults?.[k]);
        if (on) extra.push(def);
        if (opts?.data?.includes(k)) dataAttrs[`data-${k}`] = on;
      } else if (Array.isArray(def)) {
        const on = Boolean(rawVal ?? opts?.defaults?.[k]);
        extra.push(on ? def[0] : def[1]);
        if (opts?.data?.includes(k)) dataAttrs[`data-${k}`] = on;
      } else if (def) {
        const rawOpt = rawVal ?? opts?.defaults?.[k];
        const val =
          typeof rawOpt === 'string' || typeof rawOpt === 'number' || typeof rawOpt === 'boolean'
            ? String(rawOpt)
            : 'default';
        const map = def as Record<string, string>;
        if (val in map) extra.push(map[val] ?? '');
        if (opts?.data?.includes(k)) dataAttrs[`data-${k}`] = val;
      }
    }
    const Tag = Comp as ElementType;
    return (
      <Tag
        {...dataAttrs}
        {...rest}
        className={mergeClassName(
          cn(...extra),
          (raw as { className?: unknown }).className as string | ((s: never) => string | undefined) | undefined,
        )}
      />
    );
  };
}

export function iconPart<C extends ElementType>(Comp: C, base: string, icon: ReactNode, label: string) {
  type Props = ComponentProps<C>;
  return ({
    className,
    children,
    'aria-label': ariaLabel = label,
    ...props
  }: Props extends { className?: unknown } ? OptClass<Props> : Props) => {
    const Tag = Comp as ElementType;
    return (
      <Tag
        aria-label={ariaLabel}
        className={mergeClassName(base, className as string | ((s: never) => string | undefined) | undefined)}
        {...props}
      >
        {children ?? icon}
      </Tag>
    );
  };
}

export function renderPart<Tag extends keyof JSX.IntrinsicElements, Slot extends string>(
  tag: Tag,
  slot: Slot,
  base: string,
) {
  return ({ className, render, ...props }: ElementPartProps<Tag, { slot: Slot }>) =>
    renderElement(tag, { 'data-slot': slot, ...props, className: mergeClassName(base, className) }, render, { slot });
}

export const SEGMENT_INPUT_CLS =
  'flex h-8 w-full min-w-0 items-center rounded-item border border-input bg-transparent px-2.5 py-1 text-sm text-fg tabular-nums transition-colors outline-none has-[:focus-visible]:border-subtle data-disabled:pointer-events-none data-disabled:cursor-not-allowed data-disabled:bg-sunken data-disabled:opacity-35 aria-invalid:border-destructive aria-invalid:has-[:focus-visible]:border-destructive data-invalid:border-destructive data-invalid:has-[:focus-visible]:border-destructive';
export const SEGMENT_LITERAL_CLS = 'px-px text-muted-foreground whitespace-pre select-none';
export const SEGMENT_EDIT_CLS =
  'h-5.5 w-[calc(2ch+4px)] rounded-[calc(var(--radius-item)/2)] border-0 bg-transparent px-0.5 text-center font-[inherit] text-inherit caret-transparent outline-none placeholder:text-muted-foreground selection:bg-transparent focus:bg-primary focus:text-primary-foreground focus:placeholder:text-primary-foreground disabled:cursor-not-allowed data-[type=year]:w-[calc(4ch+4px)] data-[type=dayPeriod]:w-auto data-[type=dayPeriod]:min-w-[calc(2.6ch+4px)] data-[type=dayPeriod]:px-1';

export function segmentInput<
  R extends ElementType,
  S extends ElementType,
  State extends { segments: readonly { key: string; editable: boolean }[] },
>(Root: R, Segment: S) {
  type Base = OptClass<ComponentProps<R>>;
  type Keys = 'value' | 'defaultValue' | 'controller';
  return ({
    className,
    children,
    value,
    defaultValue,
    controller,
    ...props
  }: Omit<Base, Keys> & { [K in Keys & keyof Base]?: Base[K] | undefined }) => {
    const RootTag = Root as ElementType;
    const SegTag = Segment as ElementType;
    return (
      <RootTag
        {...defined({ value, defaultValue, controller })}
        className={mergeClassName(
          SEGMENT_INPUT_CLS,
          className as string | ((s: never) => string | undefined) | undefined,
        )}
        {...props}
      >
        {children ??
          ((s: State) =>
            s.segments.map((seg) => (
              <SegTag key={seg.key} segment={seg} className={seg.editable ? SEGMENT_EDIT_CLS : SEGMENT_LITERAL_CLS} />
            )))}
      </RootTag>
    );
  };
}
