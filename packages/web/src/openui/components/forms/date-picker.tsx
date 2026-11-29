import type { ParsedRule } from '@openuidev/react-lang';
import { useRef } from 'react';
import {
  DatePicker,
  DatePickerClear,
  DatePickerContent,
  DatePickerGroup,
  DatePickerInput,
  DatePickerTrigger,
} from '../../../components/ui/date-picker.js';
import type { RenderProps } from '../shared.js';
import { type Rules, useField } from './field-wiring.js';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const INVALID_DATE_SENTINEL = '__openui_invalid_date__';
const INVALID_DATE_RULES: readonly ParsedRule[] = [
  { type: 'pattern', arg: `^(?!${INVALID_DATE_SENTINEL}$)` },
];

const isoDate = (value: unknown) =>
  typeof value === 'string' && ISO_DATE.test(value.slice(0, 10)) ? value.slice(0, 10) : null;

export function DatePickerRenderer({
  props,
}: RenderProps<{ name: string; mode?: 'single' | 'range'; rules?: Rules; value?: unknown }>) {
  const pickerRef = useRef<HTMLDivElement>(null);
  const invalidText = () => pickerRef.current?.hasAttribute('data-invalid') ?? false;
  const latestRef = useRef<unknown>(props.value);
  const field = useField(props.name, props.value, props.rules, {
    extraRules: INVALID_DATE_RULES,
    getValidationValue: () => (invalidText() ? INVALID_DATE_SENTINEL : latestRef.current),
  });
  latestRef.current = field.value;

  const mode = props.mode ?? 'single';
  const selected = mode === 'range' ? null : isoDate(field.value);
  const rangeObj =
    mode === 'range' && typeof field.value === 'object' && field.value !== null
      ? (field.value as { from?: unknown; to?: unknown })
      : undefined;
  const from = mode === 'range' ? isoDate(rangeObj?.from) : null;
  const to = mode === 'range' ? isoDate(rangeObj?.to) : null;
  const monthSeed = selected ?? from;

  const defer = (fn: () => void) =>
    queueMicrotask(() => {
      queueMicrotask(fn);
    });
  const validateSoon = () =>
    defer(() => field.validate(invalidText() ? INVALID_DATE_SENTINEL : latestRef.current));
  const inputEvents = {
    onInput: (e: React.FormEvent<HTMLInputElement>) => {
      const text = e.currentTarget.value;
      defer(() => {
        if (invalidText()) field.validate(INVALID_DATE_SENTINEL);
        else if (text.trim() === '') field.validate(latestRef.current);
        else field.clearError();
      });
    },
    onBlur: validateSoon,
    onKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'Enter') validateSoon();
    },
  };

  return (
    <DatePicker
      ref={pickerRef}
      mode={mode}
      name={field.name}
      value={mode === 'range' ? (from && to ? [from, to] : null) : selected}
      {...(monthSeed ? { defaultMonth: monthSeed.slice(0, 7) } : {})}
      disabled={field.streaming}
      onValueChange={(next) => {
        const value =
          mode === 'range'
            ? Array.isArray(next) &&
              typeof next[0] === 'string' &&
              next[0] &&
              typeof next[1] === 'string' &&
              next[1]
              ? { from: next[0], to: next[1] }
              : ''
            : typeof next === 'string'
              ? next
              : '';
        latestRef.current = value;
        field.setValue(value);
        field.validate(value);
      }}
    >
      <DatePickerGroup>
        <DatePickerInput
          id={field.wiring?.controlId ?? field.name}
          placeholder={mode === 'range' ? '开始日期' : '选择日期'}
          aria-invalid={field.aria['aria-invalid']}
          aria-required={field.aria['aria-required']}
          {...inputEvents}
        />
        {mode === 'range' ? (
          <>
            <span aria-hidden="true" className="text-muted-foreground select-none">
              –
            </span>
            <DatePickerInput
              end
              placeholder="结束日期"
              aria-label={field.wiring?.label ? `${field.wiring.label} 结束日期` : '结束日期'}
              aria-invalid={field.aria['aria-invalid']}
              aria-required={field.aria['aria-required']}
              aria-describedby={field.wiring?.describedBy}
              {...inputEvents}
            />
          </>
        ) : null}
        <DatePickerClear />
        <DatePickerTrigger />
      </DatePickerGroup>
      <DatePickerContent />
    </DatePicker>
  );
}
