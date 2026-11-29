import type { ParsedRule } from '@openuidev/react-lang';
import { type ReactNode, useId, useRef } from 'react';
import { Checkbox, CheckboxGroup } from '../../components/ui/checkbox.js';
import {
  DatePicker,
  DatePickerClear,
  DatePickerContent,
  DatePickerGroup,
  DatePickerInput,
  DatePickerTrigger,
} from '../../components/ui/date-picker.js';
import { Field, FieldContent, FieldDescription, FieldLabel } from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import { Label } from '../../components/ui/label.js';
import {
  NumberInput,
  NumberInputControl,
  NumberInputDecrement,
  NumberInputGroup,
  NumberInputIncrement,
} from '../../components/ui/number-input.js';
import { RadioGroup, RadioGroupItem } from '../../components/ui/radio-group.js';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../components/ui/select.js';
import { Slider } from '../../components/ui/slider.js';
import { Textarea } from '../../components/ui/textarea.js';
import { ToggleGroup, ToggleGroupItem } from '../../components/ui/toggle-group.js';
import { cn } from '../../lib/cn.js';
import {
  type Rules,
  resolveSliderValues,
  useCheckedGroup,
  useField,
  useSelectionField,
} from './forms.js';
import { childItems, finiteNum, type RenderProps } from './shared.js';

export function CheckBoxGroupRenderer({
  props,
}: RenderProps<{
  name: string;
  items: unknown[];
  rules?: Rules;
  value?: Record<string, unknown>;
}>) {
  const { items, field, aggregate } = useCheckedGroup<{
    label: string;
    description: string;
    name: string;
    defaultChecked?: boolean;
  }>(props.name, props.items, props.value, props.rules, 'CheckBoxGroup');

  if (items.length === 0) return null;
  return (
    <CheckboxGroup
      name={field.name}
      aria-labelledby={field.wiring?.labelId}
      {...field.aria}
      value={items.filter((item) => aggregate[item.name]).map((item) => item.name)}
      onValueChange={(nextValues) => {
        const selected = new Set(nextValues);
        const next = Object.fromEntries(items.map((item) => [item.name, selected.has(item.name)]));
        field.setValue(next);
        field.validate(next);
      }}
    >
      {items.map((item) => (
        <Field key={item.name} orientation="horizontal" className="items-start gap-2">
          <Checkbox
            value={item.name}
            aria-invalid={field.aria['aria-invalid']}
            aria-describedby={field.wiring?.describedBy}
            className="mt-0.5"
          />
          <FieldContent className="gap-0">
            <FieldLabel variant="plain" tone="fg">
              {item.label}
            </FieldLabel>
            {item.description ? <FieldDescription>{item.description}</FieldDescription> : null}
          </FieldContent>
        </Field>
      ))}
    </CheckboxGroup>
  );
}

export function RadioGroupRenderer({
  props,
}: RenderProps<{
  name: string;
  items: unknown[];
  defaultValue?: string;
  rules?: Rules;
  value?: string;
}>) {
  const field = useField(props.name, props.value, props.rules, {
    componentType: 'RadioGroup',
    defaultValue: props.defaultValue,
  });
  const items = childItems<{ label: string; description: string; value: string }>(props.items);
  if (items.length === 0) return null;

  const value =
    field.value === undefined
      ? (props.defaultValue ?? '')
      : typeof field.value === 'string'
        ? field.value
        : '';

  return (
    <RadioGroup
      allowNull
      aria-labelledby={field.wiring?.labelId}
      {...field.aria}
      value={value === '' ? null : value}
      onValueChange={(next) => {
        const selected = next ?? '';
        field.setValue(selected);
        field.validate(selected);
      }}
    >
      {items.map((item) => {
        const id = `${field.wiring?.controlId ?? field.name}-${item.value}`;
        return (
          <div key={item.value} className="flex items-start gap-2">
            <RadioGroupItem
              id={id}
              value={item.value}
              aria-invalid={field.aria['aria-invalid']}
              aria-describedby={field.wiring?.describedBy}
              className="mt-0.5"
            />
            <div className="flex min-w-0 flex-col">
              <Label htmlFor={id}>{item.label}</Label>
              {item.description ? (
                <span className="text-sm text-muted-foreground">{item.description}</span>
              ) : null}
            </div>
          </div>
        );
      })}
    </RadioGroup>
  );
}

function ChoiceToggleGroup<T extends { value: string; disabled?: boolean }>({
  items,
  type,
  state,
  variant,
  spacing,
  className,
  renderItem,
}: {
  items: T[];
  type: 'single' | 'multiple';
  state: ReturnType<typeof useSelectionField>;
  variant: 'pill' | 'card';
  spacing?: number;
  className: string;
  renderItem: (item: T, selected: boolean) => ReactNode;
}) {
  return (
    <ToggleGroup
      aria-labelledby={state.wiring?.labelId}
      aria-describedby={state.wiring?.describedBy}
      {...state.aria}
      multiple={type === 'multiple'}
      value={state.selection}
      onValueChange={state.setSelection}
      variant={variant}
      size={variant}
      {...(spacing !== undefined ? { spacing } : {})}
      className={className}
    >
      {items.map((item) => (
        <ToggleGroupItem
          key={item.value}
          value={item.value}
          aria-invalid={state.aria['aria-invalid']}
          aria-describedby={state.wiring?.describedBy}
          disabled={Boolean(item.disabled)}
        >
          {renderItem(item, state.selection.includes(item.value))}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}

export function ChipsRenderer({
  props,
  renderNode,
}: RenderProps<{
  name: string;
  type: 'single' | 'multiple';
  items: unknown[];
  rules?: Rules;
  defaultValue?: string | string[];
}>) {
  const type = props.type ?? 'multiple';
  const state = useSelectionField(props.name, type, props.defaultValue, props.rules, 'Chips');
  const items = childItems<{ value: string; label: string; icon?: unknown; disabled?: boolean }>(
    props.items,
    (item) => !!item.value,
  );
  if (items.length === 0) return null;
  return (
    <ChoiceToggleGroup
      items={items}
      type={type}
      state={state}
      variant="pill"
      spacing={1.5}
      className="flex w-full min-w-0 flex-wrap"
      renderItem={(item) => (
        <>
          {item.icon ? renderNode(item.icon) : null}
          {item.label}
        </>
      )}
    />
  );
}

export function OptionCardsRenderer({
  props,
  renderNode,
}: RenderProps<{
  name: string;
  type: 'single' | 'multiple';
  items: unknown[];
  rules?: Rules;
  defaultValue?: string | string[];
}>) {
  const type = props.type ?? 'single';
  const state = useSelectionField(props.name, type, props.defaultValue, props.rules, 'OptionCards');
  const items = childItems<{
    value: string;
    title: string;
    subtitle?: string;
    topContent?: unknown;
    disabled?: boolean;
  }>(props.items, (item) => !!item.value);
  if (items.length === 0) return null;
  return (
    <ChoiceToggleGroup
      items={items}
      type={type}
      state={state}
      variant="card"
      className="grid w-full min-w-0 grid-cols-1 items-stretch sm:grid-cols-2"
      renderItem={(item, selected) => (
        <>
          {item.topContent ? <span className="shrink-0">{renderNode(item.topContent)}</span> : null}
          <span className="flex min-w-0 flex-col gap-0.5">
            <span
              className={cn(
                'text-sm font-medium',
                selected ? 'text-selected-foreground' : 'text-fg',
              )}
            >
              {item.title}
            </span>
            {item.subtitle ? (
              <span className="text-sm text-muted-foreground">{item.subtitle}</span>
            ) : null}
          </span>
        </>
      )}
    />
  );
}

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

  const defer = (fn: () => void) => queueMicrotask(() => queueMicrotask(fn));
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

function useTextProps(props: {
  name: string;
  placeholder?: string;
  rules?: Rules;
  value?: string;
}) {
  const field = useField(props.name, props.value, props.rules);
  return {
    field,
    common: {
      id: field.wiring?.controlId ?? field.name,
      name: field.name,
      placeholder: props.placeholder ?? '',
      value: field.value == null ? '' : String(field.value),
      ...field.aria,
      onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
        field.setValue(e.target.value),
      onBlur: (e: React.FocusEvent<HTMLInputElement | HTMLTextAreaElement>) =>
        field.validate(e.target.value),
    },
  };
}

export function InputRenderer({
  props,
}: RenderProps<{
  name: string;
  placeholder?: string;
  type?: 'text' | 'email' | 'password' | 'number' | 'url';
  rules?: Rules;
  value?: string;
}>) {
  const { field, common } = useTextProps(props);
  const numRef = useRef<HTMLInputElement | null>(null);
  if (props.type !== 'number') return <Input type={props.type ?? 'text'} {...common} />;

  const min = finiteNum(props.rules?.min) ?? undefined;
  const max = finiteNum(props.rules?.max) ?? undefined;
  return (
    <NumberInput
      name={field.name}
      value={finiteNum(field.value)}
      {...(min === undefined ? {} : { min })}
      {...(max === undefined ? {} : { max })}
      format={{ useGrouping: false, maximumFractionDigits: 12 }}
      disabled={field.streaming}
      onValueChange={(next, details) => {
        if (details.reason === 'input-commit') {
          const parsed = finiteNum(numRef.current?.value);
          if (
            parsed !== null &&
            (min === undefined || parsed >= min) &&
            (max === undefined || parsed <= max)
          ) {
            details.cancel();
            return;
          }
        }
        field.setValue(next === null ? '' : String(next));
      }}
      onValueCommit={(next) => field.validate(next === null ? '' : String(next))}
    >
      <NumberInputGroup>
        <NumberInputDecrement />
        <NumberInputControl
          ref={numRef}
          id={common.id}
          placeholder={common.placeholder}
          aria-invalid={field.aria['aria-invalid']}
          aria-required={field.aria['aria-required']}
          onBlur={(e) => field.validate(e.currentTarget.value)}
        />
        <NumberInputIncrement />
      </NumberInputGroup>
    </NumberInput>
  );
}

export const TextAreaRenderer = ({
  props,
}: RenderProps<{
  name: string;
  placeholder?: string;
  rows?: number;
  rules?: Rules;
  value?: string;
}>) => <Textarea rows={props.rows ?? 3} {...useTextProps(props).common} />;

export const LabelRenderer = ({ props }: RenderProps<{ text: string }>) => (
  <span className="text-sm font-medium text-fg">{props.text}</span>
);

export function SelectRenderer({
  props,
}: RenderProps<{
  name: string;
  items: unknown[];
  placeholder?: string;
  rules?: Rules;
  value?: string;
  size?: 'small' | 'medium' | 'large';
}>) {
  const field = useField(props.name, props.value, props.rules);
  const items = childItems<{ value: string; label: string }>(props.items, (item) => !!item.value);
  const value = typeof field.value === 'string' ? field.value : '';
  return (
    <Select
      value={value === '' ? null : value}
      items={items.map((item) => ({ value: item.value, label: item.label }))}
      disabled={field.streaming}
      onValueChange={(next) => {
        const selected = typeof next === 'string' ? next : '';
        field.setValue(selected);
        field.validate(selected);
      }}
    >
      <SelectTrigger
        id={field.wiring?.controlId ?? field.name}
        size={props.size === 'small' ? 'sm' : 'default'}
        aria-invalid={field.aria['aria-invalid']}
        aria-required={field.aria['aria-required']}
        className="w-full"
      >
        <SelectValue placeholder={props.placeholder ?? '请选择...'} />
      </SelectTrigger>
      <SelectContent>
        {items.map((item) => (
          <SelectItem key={item.value} value={item.value}>
            {item.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export function SliderRenderer({
  props,
}: RenderProps<{
  name: string;
  variant: 'continuous' | 'discrete';
  min: number;
  max: number;
  step?: number;
  defaultValue?: number[];
  label?: string;
  rules?: Rules;
  value?: number[];
}>) {
  const field = useField(props.name, props.value, props.rules, {
    componentType: 'Slider',
    defaultValue: props.defaultValue,
  });
  const standaloneLabelId = useId();
  const values = resolveSliderValues(field.value, props.defaultValue, props.min);
  const isMulti = values.length > 1;
  const step =
    typeof props.step === 'number' && Number.isFinite(props.step) && props.step > 0
      ? props.step
      : props.variant === 'continuous'
        ? Number((Math.abs(props.max - props.min) / 100).toPrecision(4)) || 0.01
        : 1;
  const trimmedLabel = props.label?.trim() ?? '';
  const showStandalone = !field.wiring && trimmedLabel !== '';
  const showSupplement =
    Boolean(field.wiring) && trimmedLabel !== '' && trimmedLabel !== field.wiring?.label.trim();
  const contextLabel = trimmedLabel || field.wiring?.label.trim() || undefined;
  const labelledBy = field.wiring
    ? isMulti
      ? field.wiring.labelId
      : undefined
    : showStandalone
      ? standaloneLabelId
      : undefined;
  const ariaLabel = isMulti || (!field.wiring && !showStandalone) ? contextLabel : undefined;

  return (
    <div className="flex min-w-0 flex-col gap-2">
      {showStandalone ? (
        <span id={standaloneLabelId} className="text-sm font-medium text-fg">
          {trimmedLabel}
        </span>
      ) : showSupplement ? (
        <span className="text-xs text-muted-foreground">{trimmedLabel}</span>
      ) : null}
      <Slider
        {...(ariaLabel ? { 'aria-label': ariaLabel } : {})}
        {...(labelledBy ? { 'aria-labelledby': labelledBy } : {})}
        {...field.aria}
        {...(field.wiring?.required ? { required: true } : {})}
        min={props.min}
        max={props.max}
        step={step}
        value={values}
        onValueChange={(next) => field.setValue(Array.isArray(next) ? next : [next])}
        onValueCommit={(next) => field.validate(Array.isArray(next) ? next : [next])}
      />
      <div className="flex justify-between font-mono text-xs tabular-nums text-muted-foreground">
        <span>{props.min}</span>
        <span className="text-fg">{values.join(' – ')}</span>
        <span>{props.max}</span>
      </div>
    </div>
  );
}
