import {
  SliderControl,
  SliderIndicator,
  Slider as SliderPrimitive,
  SliderThumb,
  SliderTrack,
} from '@ui-sdk/react/slider';
import { type ComponentProps, useEffect, useRef } from 'react';
import { mergeClassName, type OptClass } from '@/components/ui/part-class';

function Slider({
  className,
  defaultValue,
  value,
  min = 0,
  max = 100,
  thumbLabels,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  'aria-describedby': ariaDescribedBy,
  'aria-invalid': ariaInvalid,
  ...props
}: OptClass<ComponentProps<typeof SliderPrimitive>> & {
  thumbLabels?: readonly string[] | undefined;
}) {
  const controlRef = useRef<HTMLDivElement | null>(null);
  const appliedInvalidRef = useRef(false);
  const appliedDescRef = useRef(false);
  const norm = <V,>(v: V) => (Array.isArray(v) ? (v.length > 0 ? v : [min]) : v);
  const normVal = norm(value);
  const normDef = norm(defaultValue);
  const values = Array.isArray(normVal) ? normVal : Array.isArray(normDef) ? normDef : [min];
  const isSingle = values.length === 1;
  const baseLabel = ariaLabel?.trim();

  useEffect(() => {
    const control = controlRef.current;
    if (!control || values.length === 0) return;
    const root = control.closest('[data-slot="slider"]');
    const syncDesc = !isSingle && ariaDescribedBy === undefined;
    const sync = () => {
      const nextInv =
        ariaInvalid === undefined
          ? (root?.getAttribute('aria-invalid') ?? null)
          : String(ariaInvalid);
      const nextDesc = syncDesc ? (root?.getAttribute('aria-describedby') ?? null) : null;
      for (const input of control.querySelectorAll<HTMLInputElement>('input[type="range"]')) {
        if (nextInv != null) {
          if (input.getAttribute('aria-invalid') !== nextInv)
            input.setAttribute('aria-invalid', nextInv);
        } else if (appliedInvalidRef.current) input.removeAttribute('aria-invalid');
        if (syncDesc) {
          if (nextDesc) {
            if (input.getAttribute('aria-describedby') !== nextDesc)
              input.setAttribute('aria-describedby', nextDesc);
          } else if (appliedDescRef.current) input.removeAttribute('aria-describedby');
        }
      }
      appliedInvalidRef.current = nextInv != null;
      if (syncDesc) appliedDescRef.current = Boolean(nextDesc);
    };
    sync();
    const attrs = [
      ...(ariaInvalid === undefined ? ['aria-invalid'] : []),
      ...(syncDesc ? ['aria-describedby'] : []),
    ];
    if (!attrs.length || !root || typeof MutationObserver === 'undefined') return;
    const observer = new MutationObserver(sync);
    observer.observe(root, { attributes: true, attributeFilter: attrs });
    return () => observer.disconnect();
  }, [ariaInvalid, ariaDescribedBy, isSingle, values.length]);

  return (
    <SliderPrimitive
      className={mergeClassName(
        'data-[orientation=horizontal]:w-full data-[orientation=vertical]:h-full',
        className,
      )}
      min={min}
      max={max}
      {...(normDef === undefined ? {} : { defaultValue: normDef })}
      {...(normVal === undefined ? {} : { value: normVal })}
      {...(ariaLabel === undefined ? {} : { 'aria-label': ariaLabel })}
      {...(ariaLabelledBy === undefined ? {} : { 'aria-labelledby': ariaLabelledBy })}
      {...(ariaDescribedBy === undefined ? {} : { 'aria-describedby': ariaDescribedBy })}
      {...(ariaInvalid === undefined ? {} : { 'aria-invalid': ariaInvalid })}
      {...props}
    >
      <SliderControl
        ref={controlRef}
        className="relative flex w-full touch-none items-center select-none data-disabled:opacity-50 data-[orientation=vertical]:h-full data-[orientation=vertical]:min-h-40 data-[orientation=vertical]:w-auto data-[orientation=vertical]:flex-col"
      >
        <SliderTrack className="relative grow overflow-hidden rounded-full bg-muted select-none data-[orientation=horizontal]:h-1 data-[orientation=horizontal]:w-full data-[orientation=vertical]:h-full data-[orientation=vertical]:w-1">
          <SliderIndicator className="bg-primary select-none data-[orientation=horizontal]:h-full data-[orientation=vertical]:w-full" />
        </SliderTrack>
        {Array.from({ length: values.length }, (_, i) => {
          const defLabel = values.length === 2 ? (i === 0 ? '最小值' : '最大值') : `滑块 ${i + 1}`;
          return (
            <SliderThumb
              key={
                isSingle
                  ? 'single'
                  : i === 0
                    ? 'start'
                    : i === values.length - 1
                      ? 'end'
                      : `thumb-${i}`
              }
              index={i}
              className="relative block size-3 shrink-0 rounded-full border border-control-boundary bg-surface ring-ring transition-[color,box-shadow] select-none after:absolute after:-inset-2 hover:border-transparent hover:ring-2 has-[:focus-visible]:border-transparent has-[:focus-visible]:ring-2 [&_input:focus-visible]:outline-none data-dragging:border-transparent data-dragging:ring-2 data-disabled:pointer-events-none data-disabled:opacity-50"
              {...(isSingle
                ? {
                    ...(ariaLabel === undefined ? {} : { 'aria-label': ariaLabel }),
                    ...(ariaLabelledBy === undefined ? {} : { 'aria-labelledby': ariaLabelledBy }),
                  }
                : {
                    'aria-label':
                      thumbLabels?.[i] ?? (baseLabel ? `${baseLabel} ${defLabel}` : defLabel),
                  })}
              {...(ariaDescribedBy === undefined ? {} : { 'aria-describedby': ariaDescribedBy })}
            />
          );
        })}
      </SliderControl>
    </SliderPrimitive>
  );
}

export { Slider };
