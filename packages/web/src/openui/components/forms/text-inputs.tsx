import { useId, useRef } from 'react';
import { Input } from '../../../components/ui/input.js';
import {
  NumberInput,
  NumberInputControl,
  NumberInputDecrement,
  NumberInputGroup,
  NumberInputIncrement,
} from '../../../components/ui/number-input.js';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../../components/ui/select.js';
import { Slider } from '../../../components/ui/slider.js';
import { Textarea } from '../../../components/ui/textarea.js';
import { childItems, type RenderProps } from '../shared.js';
import { type Rules, resolveSliderValues, useField } from './field-wiring.js';

const finiteNum = (v: unknown) =>
  typeof v === 'number'
    ? Number.isFinite(v)
      ? v
      : null
    : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))
      ? Number(v)
      : null;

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

export function TextAreaRenderer({
  props,
}: RenderProps<{
  name: string;
  placeholder?: string;
  rows?: number;
  rules?: Rules;
  value?: string;
}>) {
  const { common } = useTextProps(props);
  return <Textarea rows={props.rows ?? 3} {...common} />;
}

export function LabelRenderer({ props }: RenderProps<{ text: string }>) {
  return <span className="text-sm font-medium text-fg">{props.text}</span>;
}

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
