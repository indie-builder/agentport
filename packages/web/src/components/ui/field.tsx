import * as P from '@ui-sdk/react/field';
import { type ComponentProps, cloneElement, type ReactElement, useMemo } from 'react';
import {
  defined,
  mergeClassName,
  type OptClass,
  styled,
  vstyled,
} from '@/components/ui/part-class';
import { cn } from '@/lib/cn';

type DataFlag = boolean | string | undefined;
const flag = (v: DataFlag): true | undefined =>
  v === true || v === '' || v === 'true' ? true : undefined;
const TONE = {
  default: '',
  danger: 'text-destructive',
  muted: 'text-muted-foreground',
  fg: 'text-fg',
} as const;
const ORIENT = {
  vertical: 'flex-col *:w-full [&>.sr-only]:w-auto',
  horizontal:
    'flex-row items-center has-[>[data-slot=field-content]]:items-start *:data-[slot=field-label]:flex-auto has-[>[data-slot=field-content]]:[&>[role=checkbox],[role=radio]]:mt-px',
  responsive:
    'flex-col *:w-full @md/field-group:flex-row @md/field-group:items-center @md/field-group:*:w-auto @md/field-group:has-[>[data-slot=field-content]]:items-start @md/field-group:*:data-[slot=field-label]:flex-auto [&>.sr-only]:w-auto @md/field-group:has-[>[data-slot=field-content]]:[&>[role=checkbox],[role=radio]]:mt-px',
} as const;
const LBL_VAR = {
  default: 'w-fit items-center gap-2 font-medium',
  plain: 'w-fit items-center gap-2 font-normal',
  option:
    'w-full cursor-pointer items-start gap-2 rounded-item border border-line px-3 py-2.5 font-normal',
} as const;

export const FieldSet = ({
  className,
  variant = 'default',
  disabled,
  'data-disabled': dd,
  ...props
}: OptClass<ComponentProps<typeof P.FieldSet>> & {
  variant?: 'default' | 'aside' | null | undefined;
  'data-disabled'?: DataFlag;
}) => (
  <P.FieldSet
    {...defined({ disabled: disabled ?? flag(dd) })}
    className={mergeClassName(
      cn(
        'flex flex-col gap-4 has-[>[data-slot=checkbox-group]]:gap-3 has-[>[data-slot=radio-group]]:gap-3',
        variant === 'aside' && '@min-[800px]:border-l @min-[800px]:border-line @min-[800px]:pl-6',
      ),
      className,
    )}
    {...props}
  />
);
export const FieldLegend = vstyled(
  P.FieldLegend,
  'mb-1.5 font-medium data-[variant=label]:text-sm data-[variant=legend]:text-base data-disabled:opacity-50',
  {
    variant: { legend: '', label: '' },
    tone: { default: '', danger: 'text-destructive', muted: 'text-muted-foreground' },
    inline: 'flex items-center gap-2 select-none',
  },
  { defaults: { variant: 'legend' }, data: ['variant'] },
);
export const FieldGroup = styled(
  P.FieldGroup,
  'group/field-group @container/field-group flex w-full flex-col gap-5 data-[slot=checkbox-group]:gap-3 *:data-[slot=field-group]:gap-4',
);
export const Field = ({
  className,
  orientation = 'vertical',
  invalid,
  disabled,
  'data-invalid': di,
  'data-disabled': dd,
  ...props
}: OptClass<ComponentProps<typeof P.Field>> & {
  orientation?: keyof typeof ORIENT | null | undefined;
  'data-invalid'?: DataFlag;
  'data-disabled'?: DataFlag;
}) => (
  <P.Field
    data-orientation={orientation ?? 'vertical'}
    {...defined({ invalid: invalid ?? flag(di), disabled: disabled ?? flag(dd) })}
    className={mergeClassName(
      cn(
        'group/field flex w-full gap-2 data-invalid:text-destructive',
        ORIENT[orientation ?? 'vertical'],
      ),
      className,
    )}
    {...props}
  />
);
export const FieldContent = styled('div', 'group/field-content flex flex-1 flex-col gap-0.5', {
  'data-slot': 'field-content',
});
export const FieldTitle = vstyled(
  'div',
  'flex w-fit items-center gap-2 text-sm font-medium group-data-disabled/field:opacity-50',
  { tone: { default: '', fg: 'text-fg', muted: 'text-muted-foreground' } },
  { props: { 'data-slot': 'field-label' } },
);
export const FieldDescription = vstyled(
  P.FieldDescription,
  'text-start font-normal text-muted-foreground group-data-[orientation=horizontal]/field:text-balance [[data-variant=legend]+&]:-mt-1.5 last:mt-0 nth-last-2:-mt-1 [&>a]:underline [&>a]:underline-offset-4 [&>a:hover]:text-primary',
  { size: { default: 'text-sm', xs: 'text-xs' }, numeric: 'tabular-nums' },
);

export function FieldLabel({
  className,
  variant = 'default',
  tone = 'default',
  htmlFor,
  render,
  ...props
}: OptClass<ComponentProps<typeof P.FieldLabel>> & {
  variant?: keyof typeof LBL_VAR | null | undefined;
  tone?: 'default' | 'fg' | 'muted' | null | undefined;
}) {
  const resolvedRender: ComponentProps<typeof P.FieldLabel>['render'] =
    htmlFor === undefined
      ? render
      : (partProps, state) => {
          if (render === undefined)
            return (
              <label {...partProps} htmlFor={htmlFor}>
                {partProps.children}
              </label>
            );
          const merged = { ...partProps, htmlFor };
          return typeof render === 'function'
            ? render(merged, state)
            : cloneElement(render as ReactElement<Record<string, unknown>>, merged);
        };
  return (
    <P.FieldLabel
      {...defined({ render: resolvedRender })}
      className={mergeClassName(
        cn(
          'group/field-label peer/field-label flex text-sm select-none data-disabled:pointer-events-none data-disabled:opacity-50 group-data-disabled/field:pointer-events-none group-data-disabled/field:opacity-50 peer-disabled:cursor-not-allowed peer-disabled:opacity-50 has-data-checked:border-primary/30 has-data-checked:bg-primary/5 has-[>[data-slot=field]]:w-full has-[>[data-slot=field]]:flex-col has-[>[data-slot=field]]:rounded-lg has-[>[data-slot=field]]:border has-[>[data-slot=field]]:not-has-[:disabled,[data-disabled]]:hover:bg-muted/50 has-[>[data-slot=field]]:has-[:focus-visible]:ring-2 has-[>[data-slot=field]]:has-[:focus-visible]:ring-ring *:data-[slot=field]:p-2.5',
          LBL_VAR[variant ?? 'default'],
          TONE[tone ?? 'default'],
        ),
        className,
      )}
      {...props}
    />
  );
}

export function FieldError(
  rawProps: OptClass<ComponentProps<typeof P.FieldError>> & {
    inline?: boolean | null | undefined;
    errors?: Array<{ message?: string } | undefined> | undefined;
  },
) {
  const hasExplicit = 'children' in rawProps || 'errors' in rawProps;
  const { className, inline = false, children, errors, match, role = 'alert', ...props } = rawProps;
  const content = useMemo(() => {
    if (typeof children === 'function' || children) return children;
    const msgs = [
      ...new Set(errors?.map((e) => e?.message).filter((m): m is string => Boolean(m)) ?? []),
    ];
    return msgs.length <= 1 ? (
      (msgs[0] ?? null)
    ) : (
      <ul className="ms-4 flex list-disc flex-col gap-1">
        {msgs.map((m) => (
          <li key={m}>{m}</li>
        ))}
      </ul>
    );
  }, [children, errors]);
  if (hasExplicit && typeof content !== 'function' && !content) return null;
  const resolvedMatch = hasExplicit && typeof content !== 'function' ? (match ?? true) : match;
  return (
    <P.FieldError
      role={role}
      {...defined({ match: resolvedMatch })}
      className={mergeClassName(
        cn('text-sm font-normal text-destructive', inline && 'flex items-center gap-1'),
        className,
      )}
      {...props}
    >
      {content}
    </P.FieldError>
  );
}
