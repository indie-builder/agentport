import {
  CheckboxGroup as CheckboxGroupPrimitive,
  CheckboxIndicator,
  Checkbox as CheckboxPrimitive,
} from '@ui-sdk/react/checkbox';
import { CheckIcon } from 'lucide-react';
import type { ComponentProps } from 'react';
import { mergeClassName, type OptClass } from '@/components/ui/part-class';

function CheckboxGroup<T extends string = string>({
  className,
  ...props
}: OptClass<ComponentProps<typeof CheckboxGroupPrimitive<T>>>) {
  return (
    <CheckboxGroupPrimitive<T>
      className={mergeClassName('flex flex-col gap-2', className)}
      {...props}
    />
  );
}

type CBBase = OptClass<ComponentProps<typeof CheckboxPrimitive>>;
type CBDetails = Parameters<NonNullable<CBBase['onCheckedChange']>>[1];

function Checkbox({
  className,
  checked,
  defaultChecked,
  indeterminate,
  onCheckedChange,
  ...props
}: Omit<CBBase, 'checked' | 'defaultChecked' | 'onCheckedChange'> & {
  checked?: CBBase['checked'] | undefined;
  defaultChecked?: CBBase['defaultChecked'] | undefined;
  indeterminate?: boolean | undefined;
  onCheckedChange?: ((checked: boolean, details: CBDetails) => void) | undefined;
}) {
  return (
    <CheckboxPrimitive
      {...(indeterminate
        ? { checked: 'indeterminate' as const }
        : checked === undefined
          ? {}
          : { checked })}
      {...(defaultChecked === undefined ? {} : { defaultChecked })}
      {...(onCheckedChange === undefined
        ? {}
        : { onCheckedChange: (n, d) => onCheckedChange(n === true, d) })}
      className={mergeClassName(
        'peer relative flex size-4 shrink-0 items-center justify-center rounded-[4px] border border-control-boundary transition-colors outline-none group-has-disabled/field:opacity-35 group-[:has(>[data-slot=field]):has(:focus-visible)]/field-label:ring-0 group-[:has(>[data-slot=field]):has(:focus-visible)]/field-label:focus-visible:outline-none group-[:has(>[data-slot=field]):has(:focus-visible)]/field-label:not-aria-invalid:not-data-invalid:not-data-checked:border-control-boundary after:absolute after:-inset-x-3 after:-inset-y-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring data-checked:focus-visible:ring-0 data-checked:focus-visible:outline-2 data-checked:focus-visible:outline-solid data-checked:outline-ring data-checked:focus-visible:outline-offset-2 data-disabled:cursor-not-allowed data-disabled:opacity-35 aria-invalid:border-destructive aria-invalid:data-checked:border-destructive data-invalid:border-destructive data-invalid:data-checked:border-destructive data-checked:border-primary data-checked:bg-primary data-checked:text-primary-foreground group-[:has(>[data-slot=field]):has(:focus-visible)]/field-label:not-aria-invalid:not-data-invalid:data-checked:border-primary',
        className,
      )}
      {...props}
    >
      <CheckboxIndicator className="grid place-content-center text-current transition-none [&>svg]:size-3.5">
        <CheckIcon />
      </CheckboxIndicator>
    </CheckboxPrimitive>
  );
}

export { Checkbox, CheckboxGroup };
