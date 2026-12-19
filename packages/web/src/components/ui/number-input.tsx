import * as P from '@ui-sdk/react/number-input';
import { Minus, Plus } from 'lucide-react';
import type { ComponentProps } from 'react';

import { buttonVariants } from '@/components/ui/button';
import { defined, iconPart, mergeClassName, type OptClass, vstyled } from '@/components/ui/part-class';

const defaultFmt: Intl.NumberFormatOptions = { useGrouping: false, maximumFractionDigits: 12 };
const stepCls = buttonVariants({
  variant: 'ghost',
  size: 'icon-xs',
  className: "rounded-icon text-muted-foreground hover:text-fg [&_svg:not([class*='size-'])]:size-4",
});
type NIBase = OptClass<ComponentProps<typeof P.NumberInput>>;
type NIKeys = 'format' | 'value' | 'defaultValue' | 'onValueChange';

export const NumberInput = ({
  className,
  format = defaultFmt,
  value,
  defaultValue,
  onValueChange,
  cancelInputCommit = true,
  ...props
}: Omit<NIBase, NIKeys> & { [K in NIKeys]?: NIBase[K] | undefined } & {
  /** Cancel `@ui-sdk/react` blur/Enter `input-commit` clamp/snap so form validation owns invalid input. */
  cancelInputCommit?: boolean | undefined;
}) => {
  const handleValueChange: NIBase['onValueChange'] =
    cancelInputCommit || onValueChange
      ? (next, d) => {
          if (cancelInputCommit && d.reason === 'input-commit') {
            d.cancel();
            return;
          }
          onValueChange?.(next, d);
        }
      : undefined;
  return (
    <P.NumberInput
      format={format}
      {...defined({ value, defaultValue, onValueChange: handleValueChange })}
      className={mergeClassName('flex w-full min-w-0 flex-col gap-1.5', className)}
      {...props}
    />
  );
};
export const NumberInputGroup = vstyled(
  P.NumberInputGroup,
  'group/number-input-group relative flex h-8 w-full min-w-0 items-center gap-1 rounded-item border ps-1 pe-1 transition-colors outline-none has-[>[data-slot=number-input-control]:first-child]:ps-2.5 has-[>[data-slot=number-input-control]:last-child]:pe-2.5 data-disabled:pointer-events-none data-disabled:cursor-not-allowed data-disabled:bg-sunken data-disabled:opacity-35 has-[[data-slot=number-input-control]:focus-visible]:border-input-focus has-[[data-slot=number-input-control][aria-invalid=true]]:border-destructive has-[[data-slot=number-input-control][aria-invalid=true]:focus-visible]:border-destructive',
  {
    variant: { default: 'border-input bg-transparent', bare: 'border-transparent bg-transparent' },
  },
);
export const NumberInputControl = vstyled(
  P.NumberInputControl,
  'h-full w-full min-w-0 flex-1 rounded-item border-0 bg-transparent py-1 text-sm text-fg tabular-nums outline-none not-first:ps-1 not-last:pe-1 placeholder:text-muted-foreground disabled:cursor-not-allowed',
  { mono: 'font-mono' },
);
export const NumberInputDecrement = iconPart(P.NumberInputDecrement, stepCls, <Minus aria-hidden="true" />, '减少');
export const NumberInputIncrement = iconPart(P.NumberInputIncrement, stepCls, <Plus aria-hidden="true" />, '增加');
