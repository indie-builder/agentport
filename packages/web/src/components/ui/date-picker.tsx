'use client';

import * as P from '@ui-sdk/react/date-picker';
import { CalendarDays, ChevronLeft, ChevronRight, X } from 'lucide-react';
import { type ComponentProps, createContext, useContext } from 'react';
import { buttonVariants } from '@/components/ui/button';
import {
  defined,
  iconPart,
  mergeClassName,
  type OptClass,
  styled,
} from '@/components/ui/part-class';
import { cn } from '@/lib/cn';

type DPBase = OptClass<ComponentProps<typeof P.DatePicker>>;
type OptKeys =
  | 'value'
  | 'defaultValue'
  | 'month'
  | 'defaultMonth'
  | 'open'
  | 'defaultOpen'
  | 'months';
const MonthsCtx = createContext(1);
const navCls = buttonVariants({ variant: 'ghost', size: 'icon-sm' });
const groupBase =
  'group/date-picker-group relative flex h-8 w-full min-w-0 items-center gap-1 rounded-item border ps-1 pe-1 transition-colors outline-none has-[>[data-slot=date-picker-input]:first-child]:ps-2.5 has-[>[data-slot=date-picker-input]:last-child]:pe-2.5 group-data-disabled/date-picker:pointer-events-none group-data-disabled/date-picker:cursor-not-allowed group-data-disabled/date-picker:bg-sunken group-data-disabled/date-picker:opacity-35 has-[[data-slot=date-picker-input]:focus-visible]:border-input-focus has-[[data-slot=date-picker-input][aria-invalid=true]]:border-destructive has-[[data-slot=date-picker-input][aria-invalid=true]:focus-visible]:border-destructive has-[[data-slot=date-picker-input][data-invalid]]:border-destructive has-[[data-slot=date-picker-input][data-invalid]:focus-visible]:border-destructive';

export function DatePicker({
  className,
  value,
  defaultValue,
  month,
  defaultMonth,
  open,
  defaultOpen,
  months,
  children,
  ...props
}: Omit<DPBase, OptKeys> & { [K in OptKeys]?: DPBase[K] | undefined }) {
  return (
    <MonthsCtx.Provider value={months ?? 1}>
      <P.DatePicker
        {...defined({ value, defaultValue, month, defaultMonth, open, defaultOpen, months })}
        className={mergeClassName(
          'group/date-picker flex w-full min-w-0 flex-col gap-1.5',
          className,
        )}
        {...props}
      >
        {children ?? (
          <>
            <DatePickerGroup>
              <DatePickerInput />
              {props.mode === 'range' && (
                <>
                  <span aria-hidden="true" className="text-muted-foreground select-none">
                    –
                  </span>
                  <DatePickerInput end />
                </>
              )}
              <DatePickerClear />
              <DatePickerTrigger />
            </DatePickerGroup>
            <DatePickerContent />
          </>
        )}
      </P.DatePicker>
    </MonthsCtx.Provider>
  );
}

export const DatePickerGroup = ({
  className,
  variant = 'default',
  ...props
}: ComponentProps<'div'> & { variant?: 'default' | 'bare' | null | undefined }) => (
  <div
    data-slot="date-picker-group"
    className={cn(
      groupBase,
      variant === 'bare' ? 'border-transparent bg-transparent' : 'border-input bg-transparent',
      className,
    )}
    {...props}
  />
);

export const DatePickerInput = styled(
  P.DatePickerInput,
  'h-8 w-full min-w-0 flex-1 rounded-item border border-input bg-transparent px-2.5 py-1 text-sm text-fg tabular-nums transition-colors outline-none placeholder:text-muted-foreground focus-visible:border-input-focus disabled:cursor-not-allowed data-disabled:bg-sunken data-disabled:opacity-35 aria-invalid:border-destructive data-invalid:border-destructive in-data-[slot=date-picker-group]:h-full in-data-[slot=date-picker-group]:border-0 in-data-[slot=date-picker-group]:bg-transparent in-data-[slot=date-picker-group]:px-0 in-data-[slot=date-picker-group]:not-first:ps-1 in-data-[slot=date-picker-group]:not-last:pe-1 in-data-[slot=date-picker-group]:data-disabled:bg-transparent in-data-[slot=date-picker-group]:data-disabled:opacity-100',
);
export const DatePickerClear = iconPart(
  P.DatePickerClear,
  buttonVariants({
    variant: 'ghost',
    size: 'icon-xs',
    className:
      "shrink-0 rounded-icon text-muted-foreground hover:text-fg data-empty:hidden in-data-[slot=date-picker-group]:data-disabled:opacity-100 [&_svg:not([class*='size-'])]:size-3.5",
  }),
  <X aria-hidden="true" />,
  '清除日期',
);
export const DatePickerTrigger = iconPart(
  P.DatePickerTrigger,
  buttonVariants({
    variant: 'ghost',
    size: 'icon-xs',
    className:
      "shrink-0 rounded-icon text-muted-foreground hover:text-fg in-data-[slot=date-picker-group]:data-disabled:opacity-100 [&_svg:not([class*='size-'])]:size-4",
  }),
  <CalendarDays aria-hidden="true" />,
  '选择日期',
);

const CalendarPrev = iconPart(
  P.CalendarPrevious,
  navCls,
  <ChevronLeft aria-hidden="true" className="rtl:rotate-180" />,
  '上个月',
);
const CalendarNextBtn = iconPart(
  P.CalendarNext,
  navCls,
  <ChevronRight aria-hidden="true" className="rtl:rotate-180" />,
  '下个月',
);
const Heading = styled(P.CalendarHeading, 'text-sm font-medium select-none');
const Grid = styled(P.CalendarGrid, 'w-full border-collapse');
const Weekday = styled(
  P.CalendarWeekday,
  'h-7 p-0 text-xs font-normal text-muted-foreground select-none',
);

function CalendarDay({
  className,
  children,
  ...props
}: OptClass<ComponentProps<typeof P.CalendarDay>>) {
  return (
    <P.CalendarDay
      className={(s) =>
        cn(
          'size-(--cell-size) p-0 text-center align-middle text-sm tabular-nums select-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
          s.disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer',
          !s.disabled && !s.selected && 'hover:bg-hover',
          s.outside && 'text-muted-foreground',
          s.selected && 'bg-selected text-selected-foreground',
          s.today && !s.selected && !s.inRange && 'bg-muted',
          (!s.inRange || (s.rangeStart && s.rangeEnd)) && 'rounded-(--cell-radius)',
          s.rangeStart && !s.rangeEnd && 'rounded-s-(--cell-radius) rounded-e-none',
          s.rangeEnd && !s.rangeStart && 'rounded-e-(--cell-radius) rounded-s-none',
          s.inRange && !s.rangeStart && !s.rangeEnd && 'rounded-none',
          typeof className === 'function' ? className(s) : className,
        )
      }
      {...props}
    >
      {children ?? ((s) => Number(s.date.slice(8, 10)))}
    </P.CalendarDay>
  );
}

function DatePickerCalendar() {
  const count = useContext(MonthsCtx);
  const offsets = Array.from({ length: count }, (_, i) => i);
  return (
    <div className="flex w-fit flex-col gap-3 [--cell-radius:var(--radius-md)] [--cell-size:--spacing(7)]">
      <div className="relative flex items-center justify-between gap-1">
        <CalendarPrev />
        <Heading className="flex-1 text-center" />
        <CalendarNextBtn />
      </div>
      <div className={cn(count > 1 && 'flex items-start gap-4')}>
        {offsets.map((offset) => (
          <Grid key={offset} offset={offset}>
            <P.CalendarWeekdays>{(i) => <Weekday index={i} />}</P.CalendarWeekdays>
            <P.CalendarWeeks className="[&_tr]:h-9">
              {(c) => <CalendarDay value={c.date} />}
            </P.CalendarWeeks>
          </Grid>
        ))}
      </div>
    </div>
  );
}

export function DatePickerContent({
  className,
  align = 'start',
  alignOffset = 0,
  side = 'bottom',
  sideOffset = 4,
  children,
  ...props
}: OptClass<ComponentProps<typeof P.DatePickerContent>>) {
  return (
    <P.DatePickerContent
      {...{ align, alignOffset, side, sideOffset }}
      className={mergeClassName(
        'z-50 flex w-fit max-h-(--available-height) max-w-(--available-width) flex-col gap-2.5 overflow-y-auto overscroll-contain rounded-popover bg-surface p-2.5 text-sm text-fg shadow-overlay ring-1 ring-line outline-none cds-overlay-enter',
        className,
      )}
      {...props}
    >
      {children ?? <DatePickerCalendar />}
    </P.DatePickerContent>
  );
}
