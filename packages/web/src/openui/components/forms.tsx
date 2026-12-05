import * as RL from '@openuidev/react-lang';
import { CircleAlert } from 'lucide-react';
import * as React from 'react';
import { Button as UiButton } from '../../components/ui/button.js';
import { Checkbox, CheckboxGroup } from '../../components/ui/checkbox.js';
import {
  DatePicker,
  DatePickerClear,
  DatePickerContent,
  DatePickerGroup,
  DatePickerInput,
  DatePickerTrigger,
} from '../../components/ui/date-picker.js';
import {
  Field,
  FieldContent,
  FieldError as FieldControlError,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldTitle,
} from '../../components/ui/field.js';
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
import { Switch } from '../../components/ui/switch.js';
import { Textarea } from '../../components/ui/textarea.js';
import { ToggleGroup, ToggleGroupItem } from '../../components/ui/toggle-group.js';
import { cn } from '../../lib/cn.js';
import { type AnyRenderer, childProps, isActionPlan, type RenderProps } from './shared.js';

type Rules = Record<string, string | number | boolean | undefined>;
type FieldWiring = {
  controlId: string;
  labelId: string;
  label: string;
  required: boolean;
  describedBy: string | undefined;
};
type BaseField = { name: string; rules?: Rules; value?: unknown };

const WiringCtx = React.createContext<FieldWiring | null>(null);
const LABELABLE = new Set(['Input', 'TextArea', 'Select', 'DatePicker']);
const EMPTY_RULES: readonly RL.ParsedRule[] = [];
const INVALID_DATE = '__openui_invalid_date__';
const INVALID_DATE_RULES: readonly RL.ParsedRule[] = [{ type: 'validDate' }];
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const BTN_VARIANTS = { primary: 'default', secondary: 'outline', tertiary: 'ghost' } as const;
const BTN_SIZES = { 'extra-small': 'xs', small: 'sm', medium: 'default', large: 'lg' } as const;
const ICON_SIZES = {
  'extra-small': 'icon-xs',
  small: 'icon-sm',
  medium: 'icon',
  large: 'icon-lg',
} as const;
const DESTRUCTIVE_GHOST = 'text-destructive hover:bg-danger-soft hover:text-destructive';
const DESTRUCTIVE_STYLES = {
  primary: {
    variant: 'destructive' as const,
    className: 'bg-destructive text-destructive-foreground shadow-2xs hover:bg-destructive/90',
  },
  secondary: {
    variant: 'outline' as const,
    className: `border-destructive/40 ${DESTRUCTIVE_GHOST}`,
  },
  tertiary: { variant: 'ghost' as const, className: DESTRUCTIVE_GHOST },
} as const;

const checkSliderBound = (v: unknown, arg: number | string | undefined, kind: 'min' | 'max') => {
  if (v == null || (Array.isArray(v) && !v.length)) return undefined;
  if (!Array.isArray(v)) return RL.builtInValidators[kind]?.(v, arg);
  const b = Number(arg);
  const fails = v.some((x) => {
    const n = typeof x === 'number' ? x : Number.parseFloat(String(x));
    return !Number.isNaN(n) && (kind === 'min' ? n < b : n > b);
  });
  return fails
    ? kind === 'min'
      ? `Must be at least ${b}`
      : `Must be no more than ${b}`
    : undefined;
};

const VALIDATORS: Record<string, RL.ValidatorFn> = {
  validDate: (v) => (v === INVALID_DATE ? '请输入有效的日期' : undefined),
  sliderNumeric: (v) =>
    v == null || (Array.isArray(v) && !v.length)
      ? undefined
      : Array.isArray(v)
        ? v.every((x) => typeof x === 'number' && Number.isFinite(x))
          ? undefined
          : 'Must be a number'
        : RL.builtInValidators.numeric?.(v),
  sliderMin: (v, a) => checkSliderBound(v, a, 'min'),
  sliderMax: (v, a) => checkSliderBound(v, a, 'max'),
};

const parseItems = <T extends object>(
  items: unknown[] | undefined,
  keep?: (x: T) => boolean,
): T[] =>
  (items ?? [])
    .map((raw) => childProps<T>(raw))
    .filter((x): x is T => Boolean(x) && (!keep || keep(x as T)));

function useOpenUiField(
  name: string,
  value: unknown,
  rules: Rules | undefined,
  opts?: {
    componentType?: string;
    defaultValue?: unknown;
    extraRules?: readonly RL.ParsedRule[];
    getValidationValue?: () => unknown;
  },
) {
  const field = RL.useStateField(name, value);
  const formName = RL.useFormName();
  const validation = RL.useFormValidation();
  const streaming = RL.useIsStreaming();
  const wiring = React.useContext(WiringCtx);
  RL.useSetDefaultValue({
    ...(formName ? { formName } : {}),
    ...(opts?.componentType ? { componentType: opts.componentType } : {}),
    name,
    existingValue: field.value,
    defaultValue: field.isReactive ? undefined : opts?.defaultValue,
  });
  const extra = opts?.extraRules ?? EMPTY_RULES;
  const parsed = React.useMemo(() => [...extra, ...RL.parseStructuredRules(rules)], [rules, extra]);
  const hasRules = parsed.length > 0;
  const getter = React.useRef(opts?.getValidationValue ?? (() => field.value));
  getter.current = opts?.getValidationValue ?? (() => field.value);
  React.useEffect(() => {
    if (streaming || !validation || !hasRules) return undefined;
    validation.registerField(name, parsed, () => getter.current());
    return () => validation.unregisterField(name);
  }, [name, parsed, validation, hasRules, streaming]);
  const error = validation?.errors[name];
  const a11y = {
    'aria-invalid': error ? (true as const) : undefined,
    'aria-required': wiring?.required ? (true as const) : undefined,
  };
  const setValue = (next: unknown) => {
    field.setValue(next);
    if (hasRules) validation?.clearFieldError(name);
  };
  const validate = (next: unknown = field.value) => {
    if (hasRules) validation?.validateField(name, next, parsed);
  };
  return {
    name,
    id: wiring?.controlId ?? name,
    wiring,
    value: field.value,
    error,
    streaming,
    a11y,
    groupA11y: { 'aria-labelledby': wiring?.labelId, ...a11y },
    itemA11y: {
      'aria-invalid': error ? (true as const) : undefined,
      'aria-describedby': wiring?.describedBy,
    },
    setValue,
    validate,
    commit: (next: unknown) => {
      setValue(next);
      validate(next);
    },
    clearError: () => {
      if (hasRules) validation?.clearFieldError(name);
    },
  };
}

const LabelBlock = ({
  label,
  description,
}: {
  label: string;
  description?: string | undefined;
}) => (
  <FieldContent className="gap-0">
    <FieldLabel variant="plain" tone="fg">
      {label}
    </FieldLabel>
    {description ? <FieldDescription>{description}</FieldDescription> : null}
  </FieldContent>
);

type TextInputProps = BaseField & {
  placeholder?: string;
  type?: 'text' | 'email' | 'password' | 'number' | 'url';
  rows?: number;
};

function TextFieldControl({ multiline, props }: { multiline: boolean; props: TextInputProps }) {
  const f = useOpenUiField(props.name, props.value, props.rules);
  const numRef = React.useRef<HTMLInputElement | null>(null);
  if (!multiline && props.type === 'number') {
    const num =
      typeof f.value === 'number'
        ? f.value
        : typeof f.value === 'string' && f.value.trim()
          ? Number(f.value.trim())
          : Number.NaN;
    return (
      <NumberInput
        name={f.name}
        value={Number.isFinite(num) ? num : null}
        format={{ useGrouping: false, maximumFractionDigits: 12 }}
        disabled={f.streaming}
        onValueChange={(next, d) => {
          const raw = numRef.current?.value.trim() ?? '';
          if (d.reason === 'input-commit' && raw && Number.isFinite(Number(raw))) {
            d.cancel();
            return;
          }
          f.setValue(next === null ? '' : String(next));
        }}
        onValueCommit={(next) => f.validate(next === null ? '' : String(next))}
      >
        <NumberInputGroup>
          <NumberInputDecrement />
          <NumberInputControl
            ref={numRef}
            id={f.id}
            placeholder={props.placeholder ?? ''}
            {...f.a11y}
            onBlur={(e) => f.validate(e.currentTarget.value)}
          />
          <NumberInputIncrement />
        </NumberInputGroup>
      </NumberInput>
    );
  }
  const common = {
    id: f.id,
    name: f.name,
    placeholder: props.placeholder ?? '',
    value: f.value == null ? '' : String(f.value),
    disabled: f.streaming,
    ...f.a11y,
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      f.setValue(e.target.value),
    onBlur: (e: React.FocusEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      f.validate(e.target.value),
  };
  return multiline ? (
    <Textarea rows={props.rows ?? 3} {...common} />
  ) : (
    <Input type={props.type ?? 'text'} {...common} />
  );
}

function SelectRenderer({
  props,
}: RenderProps<
  BaseField & { items: unknown[]; placeholder?: string; size?: 'small' | 'medium' | 'large' }
>) {
  const f = useOpenUiField(props.name, props.value, props.rules);
  const items = parseItems<{ value: string; label: string }>(props.items, (x) => Boolean(x.value));
  const val = typeof f.value === 'string' ? f.value : '';
  return (
    <Select
      value={val || null}
      items={items}
      disabled={f.streaming}
      onValueChange={(next) => f.commit(typeof next === 'string' ? next : '')}
    >
      <SelectTrigger
        id={f.id}
        size={props.size === 'small' ? 'sm' : 'default'}
        {...f.a11y}
        className="w-full"
      >
        <SelectValue placeholder={props.placeholder ?? '请选择...'} />
      </SelectTrigger>
      <SelectContent>
        {items.map((x) => (
          <SelectItem key={x.value} value={x.value}>
            {x.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

const isoDate = (v: unknown) =>
  typeof v === 'string' && ISO_DATE.test(v.slice(0, 10)) ? v.slice(0, 10) : null;
const afterMicrotasks = (fn: () => void) => queueMicrotask(() => queueMicrotask(fn));

function DatePickerRenderer({ props }: RenderProps<BaseField & { mode?: 'single' | 'range' }>) {
  const pickerRef = React.useRef<HTMLDivElement>(null);
  const isInvalid = () => pickerRef.current?.hasAttribute('data-invalid') ?? false;
  const inPicker = (t: EventTarget | null) =>
    t instanceof Node && Boolean(pickerRef.current?.contains(t));
  const latestRef = React.useRef<unknown>(props.value);
  const f = useOpenUiField(props.name, props.value, props.rules, {
    extraRules: INVALID_DATE_RULES,
    getValidationValue: () => (isInvalid() ? INVALID_DATE : latestRef.current),
  });
  latestRef.current = f.value;
  const mode = props.mode ?? 'single';
  const rv =
    mode === 'range' && typeof f.value === 'object' && f.value !== null
      ? (f.value as { from?: unknown; to?: unknown })
      : undefined;
  const selected = mode === 'range' ? null : isoDate(f.value);
  const [from, to] = [isoDate(rv?.from), isoDate(rv?.to)];
  const seed = selected ?? from;
  const scheduleVal = (rel: EventTarget | null = null) => {
    const within = mode === 'range' && inPicker(rel);
    afterMicrotasks(() => {
      if (isInvalid()) f.validate(INVALID_DATE);
      else if (!within) f.validate(latestRef.current);
    });
  };
  const handlers = {
    onInput: (e: React.FormEvent<HTMLInputElement>) => {
      const text = e.currentTarget.value;
      afterMicrotasks(() => {
        if (isInvalid()) f.validate(INVALID_DATE);
        else if (!text.trim() && mode !== 'range') f.validate(latestRef.current);
        else f.clearError();
      });
    },
    onBlur: (e: React.FocusEvent<HTMLInputElement>) => scheduleVal(e.relatedTarget),
    onKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'Enter') scheduleVal(e.currentTarget);
    },
  };
  return (
    <DatePicker
      ref={pickerRef}
      mode={mode}
      name={f.name}
      value={mode === 'range' ? (from && to ? ([from, to] as [string, string]) : null) : selected}
      {...(seed ? { defaultMonth: seed.slice(0, 7) } : {})}
      disabled={f.streaming}
      onValueChange={(next, d) => {
        if (mode === 'range') {
          const [s, e] = Array.isArray(next) ? next : [];
          const val =
            typeof s === 'string' && s && typeof e === 'string' && e ? { from: s, to: e } : '';
          latestRef.current = val;
          f.setValue(val);
          const rel = d.event && 'relatedTarget' in d.event ? d.event.relatedTarget : null;
          if (
            !(
              d.reason === 'input-commit' &&
              val === '' &&
              (inPicker(rel) || inPicker(document.activeElement))
            )
          )
            f.validate(val);
          return;
        }
        const val = typeof next === 'string' ? next : '';
        latestRef.current = val;
        f.commit(val);
      }}
    >
      <DatePickerGroup>
        <DatePickerInput
          id={f.id}
          placeholder={mode === 'range' ? '开始日期' : '选择日期'}
          {...f.a11y}
          {...handlers}
        />
        {mode === 'range' ? (
          <>
            <span aria-hidden="true" className="text-muted-foreground select-none">
              –
            </span>
            <DatePickerInput
              end
              placeholder="结束日期"
              aria-label={f.wiring?.label ? `${f.wiring.label} 结束日期` : '结束日期'}
              {...f.a11y}
              aria-describedby={f.wiring?.describedBy}
              {...handlers}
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

const finiteNums = (v: unknown) =>
  Array.isArray(v) ? v.filter((x): x is number => typeof x === 'number' && Number.isFinite(x)) : [];
const resolveSlider = (val: unknown, def: unknown, min: number): number[] => {
  if (val == null || Array.isArray(val)) {
    const a = finiteNums(val ?? def);
    return a.length ? a : [min];
  }
  return typeof val === 'number' && Number.isFinite(val) ? [val] : [min];
};

function SliderRenderer({
  props,
}: RenderProps<
  BaseField & {
    variant: 'continuous' | 'discrete';
    min: number;
    max: number;
    step?: number;
    defaultValue?: number[];
    label?: string;
  }
>) {
  const { baseRules, extraRules } = React.useMemo(() => {
    if (!props.rules) return { baseRules: undefined, extraRules: EMPTY_RULES };
    const extra: RL.ParsedRule[] = [];
    const rest: Rules = {};
    for (const [k, v] of Object.entries(props.rules)) {
      if (k === 'numeric' && v === true) extra.push({ type: 'sliderNumeric' });
      else if ((k === 'min' || k === 'max') && typeof v === 'number' && Number.isFinite(v))
        extra.push({ type: k === 'min' ? 'sliderMin' : 'sliderMax', arg: v });
      else if (k !== 'min' && k !== 'max' && k !== 'numeric') rest[k] = v;
    }
    return { baseRules: rest, extraRules: extra.length ? extra : EMPTY_RULES };
  }, [props.rules]);
  const f = useOpenUiField(props.name, props.value, baseRules, {
    componentType: 'Slider',
    defaultValue: props.defaultValue,
    extraRules,
  });
  const standaloneId = React.useId();
  const values = resolveSlider(f.value, props.defaultValue, props.min);
  const isMulti = values.length > 1;
  const step =
    typeof props.step === 'number' && Number.isFinite(props.step) && props.step > 0
      ? props.step
      : props.variant === 'continuous'
        ? Number((Math.abs(props.max - props.min) / 100).toPrecision(4)) || 0.01
        : 1;
  const trimmed = props.label?.trim() ?? '';
  const standalone = !f.wiring && Boolean(trimmed);
  const labelledBy = f.wiring
    ? isMulti
      ? f.wiring.labelId
      : undefined
    : standalone
      ? standaloneId
      : undefined;
  const ariaLabel =
    isMulti || (!f.wiring && !standalone)
      ? trimmed || f.wiring?.label.trim() || undefined
      : undefined;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {standalone ? (
        <span id={standaloneId} className="text-sm font-medium text-fg">
          {trimmed}
        </span>
      ) : f.wiring && trimmed && trimmed !== f.wiring.label.trim() ? (
        <span className="text-xs text-muted-foreground">{trimmed}</span>
      ) : null}
      <Slider
        {...(ariaLabel ? { 'aria-label': ariaLabel } : {})}
        {...(labelledBy ? { 'aria-labelledby': labelledBy } : {})}
        {...f.a11y}
        {...(f.wiring?.required ? { required: true } : {})}
        min={props.min}
        max={props.max}
        step={step}
        value={values}
        disabled={f.streaming}
        onValueChange={(next) => f.setValue(Array.isArray(next) ? next : [next])}
        onValueCommit={(next) => f.validate(Array.isArray(next) ? next : [next])}
      />
      <div className="flex justify-between font-mono text-xs tabular-nums text-muted-foreground">
        <span>{props.min}</span>
        <span className="text-fg">{values.join(' – ')}</span>
        <span>{props.max}</span>
      </div>
    </div>
  );
}

type BoolGroupProps = BaseField & { variant?: 'clear' | 'card' | 'sunk'; items: unknown[] };

function BooleanGroupControl({
  kind,
  props,
}: {
  kind: 'checkbox' | 'switch';
  props: BoolGroupProps;
}) {
  const isCheck = kind === 'checkbox';
  const items = parseItems<{
    label?: string;
    description?: string;
    name: string;
    defaultChecked?: boolean;
  }>(props.items);
  const key = items.some((x) => x.defaultChecked === true)
    ? JSON.stringify(items.map((x) => [x.name, Boolean(x.defaultChecked)]))
    : '';
  const defaultValue = React.useMemo(
    () => (key ? (Object.fromEntries(JSON.parse(key)) as Record<string, boolean>) : undefined),
    [key],
  );
  const f = useOpenUiField(
    props.name,
    props.value,
    isCheck ? props.rules : undefined,
    defaultValue
      ? { componentType: isCheck ? 'CheckBoxGroup' : 'SwitchGroup', defaultValue }
      : undefined,
  );
  const stored =
    typeof f.value === 'object' && f.value !== null
      ? (f.value as Record<string, unknown>)
      : undefined;
  const aggregate = Object.fromEntries(
    items.map((x) => [
      x.name,
      f.value === null
        ? false
        : Boolean(stored !== undefined ? (stored[x.name] ?? x.defaultChecked) : x.defaultChecked),
    ]),
  );
  if (!items.length) return null;
  if (isCheck) {
    return (
      <CheckboxGroup
        name={f.name}
        {...f.groupA11y}
        disabled={f.streaming}
        value={items.filter((x) => aggregate[x.name]).map((x) => x.name)}
        onValueChange={(vals) => {
          const set = new Set(vals);
          f.commit(Object.fromEntries(items.map((x) => [x.name, set.has(x.name)])));
        }}
      >
        {items.map((x) => (
          <Field key={x.name} orientation="horizontal" className="items-start gap-2">
            <Checkbox value={x.name} {...f.itemA11y} className="mt-0.5" />
            <LabelBlock label={x.label ?? x.name} description={x.description} />
          </Field>
        ))}
      </CheckboxGroup>
    );
  }
  return (
    /* biome-ignore lint/a11y/useSemanticElements: 标签由外层 FormControl 的 FieldTitle 承载，套无 legend 的 fieldset 反而违背语义。 */
    <div
      role="group"
      aria-labelledby={f.wiring?.labelId}
      aria-describedby={f.wiring?.describedBy}
      aria-invalid={f.error ? true : undefined}
      className={cn(
        'flex flex-col gap-2',
        props.variant === 'card' && 'cds-card-surface rounded-card bg-surface p-3',
        props.variant === 'sunk' && 'rounded-card bg-sunken p-3',
      )}
    >
      {items.map((x) => (
        <Field key={x.name} orientation="horizontal" className="items-start justify-between gap-3">
          <LabelBlock label={x.label ?? x.name} description={x.description} />
          <Switch
            checked={aggregate[x.name] ?? false}
            disabled={f.streaming}
            aria-invalid={f.error ? true : undefined}
            onCheckedChange={(c) => f.setValue({ ...aggregate, [x.name]: c === true })}
          />
        </Field>
      ))}
    </div>
  );
}

function RadioGroupRenderer({
  props,
}: RenderProps<BaseField & { items: unknown[]; defaultValue?: string }>) {
  const f = useOpenUiField(props.name, props.value, props.rules, {
    componentType: 'RadioGroup',
    defaultValue: props.defaultValue,
  });
  const items = parseItems<{ label: string; description: string; value: string }>(props.items);
  const val =
    f.value === undefined ? (props.defaultValue ?? '') : typeof f.value === 'string' ? f.value : '';
  if (!items.length) return null;
  return (
    <RadioGroup
      allowNull
      {...f.groupA11y}
      value={val || null}
      disabled={f.streaming}
      onValueChange={(next) => f.commit(next ?? '')}
    >
      {items.map((x) => {
        const id = `${f.id}-${x.value}`;
        return (
          <div key={x.value} className="flex items-start gap-2">
            <RadioGroupItem id={id} value={x.value} {...f.itemA11y} className="mt-0.5" />
            <div className="flex min-w-0 flex-col">
              <Label htmlFor={id}>{x.label}</Label>
              {x.description ? (
                <span className="text-sm text-muted-foreground">{x.description}</span>
              ) : null}
            </div>
          </div>
        );
      })}
    </RadioGroup>
  );
}

type SelectionProps = {
  name: string;
  type: 'single' | 'multiple';
  items: unknown[];
  rules?: Rules;
  defaultValue?: string | string[];
};

function SelectionToggle({
  kind,
  props,
  renderNode,
}: {
  kind: 'chips' | 'cards';
  props: SelectionProps;
  renderNode: (v: unknown) => React.ReactNode;
}) {
  const isChips = kind === 'chips';
  const type = props.type ?? (isChips ? 'multiple' : 'single');
  const storedDefault =
    type === 'single'
      ? typeof props.defaultValue === 'string'
        ? props.defaultValue
        : props.defaultValue?.[0]
      : props.defaultValue;
  const f = useOpenUiField(props.name, undefined, props.rules, {
    componentType: isChips ? 'Chips' : 'OptionCards',
    defaultValue: storedDefault,
  });
  const items = parseItems<{
    value: string;
    label?: string;
    title?: string;
    subtitle?: string;
    icon?: unknown;
    topContent?: unknown;
    disabled?: boolean;
  }>(props.items, (x) => Boolean(x.value));
  const selection = React.useMemo(() => {
    if (f.value === null) return [];
    const src = f.value !== undefined ? f.value : storedDefault;
    if (type === 'single')
      return typeof src === 'string'
        ? src
          ? [src]
          : []
        : Array.isArray(src) && typeof src[0] === 'string' && src[0]
          ? [src[0]]
          : [];
    return Array.isArray(src)
      ? src.filter((x): x is string => typeof x === 'string')
      : typeof src === 'string' && src
        ? [src]
        : [];
  }, [f.value, storedDefault, type]);
  if (!items.length) return null;
  return (
    <ToggleGroup
      {...f.groupA11y}
      aria-describedby={f.wiring?.describedBy}
      disabled={f.streaming}
      multiple={type === 'multiple'}
      value={selection}
      onValueChange={(next: string[]) => {
        f.setValue(type === 'single' ? (next[0] ?? '') : next);
        f.validate(type === 'single' ? (next[0] ?? undefined) : next);
      }}
      variant={isChips ? 'pill' : 'card'}
      size={isChips ? 'pill' : 'card'}
      {...(isChips ? { spacing: 1.5 } : {})}
      className={
        isChips
          ? 'flex w-full min-w-0 flex-wrap'
          : 'grid w-full min-w-0 grid-cols-1 items-stretch sm:grid-cols-2'
      }
    >
      {items.map((x) => (
        <ToggleGroupItem
          key={x.value}
          value={x.value}
          {...f.itemA11y}
          disabled={Boolean(x.disabled)}
        >
          {isChips ? (
            <>
              {x.icon ? renderNode(x.icon) : null}
              {x.label}
            </>
          ) : (
            <>
              {x.topContent ? <span className="shrink-0">{renderNode(x.topContent)}</span> : null}
              <span className="flex min-w-0 flex-col gap-0.5">
                <span
                  className={cn(
                    'text-sm font-medium',
                    selection.includes(x.value) ? 'text-selected-foreground' : 'text-fg',
                  )}
                >
                  {x.title}
                </span>
                {x.subtitle ? (
                  <span className="text-sm text-muted-foreground">{x.subtitle}</span>
                ) : null}
              </span>
            </>
          )}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}

function FormRenderer({
  props,
  renderNode,
}: RenderProps<{ name: string; buttons: unknown; fields: unknown[] }>) {
  const [errors, setErrors] = React.useState<Record<string, string | undefined>>({});
  const errorsRef = React.useRef(errors);
  errorsRef.current = errors;
  const fieldsRef = React.useRef<
    Record<string, { rules: RL.ParsedRule[]; getValue: () => unknown }>
  >({});
  const validation = React.useMemo<RL.FormValidationContextValue>(
    () => ({
      errors,
      getFieldError: (n) => errorsRef.current[n],
      validateField: (n, v, rules) => {
        const err = RL.validate(v, rules, VALIDATORS);
        setErrors((p) => (p[n] === err ? p : { ...p, [n]: err }));
        return !err;
      },
      registerField: (n, rules, getValue) => {
        fieldsRef.current[n] = { rules, getValue };
      },
      unregisterField: (n) => {
        delete fieldsRef.current[n];
      },
      validateForm: () => {
        let ok = true;
        const next: Record<string, string | undefined> = {};
        for (const [n, reg] of Object.entries(fieldsRef.current)) {
          const raw = reg.getValue();
          const val =
            raw != null && typeof raw === 'object' && 'value' in raw && 'componentType' in raw
              ? (raw as { value: unknown }).value
              : raw;
          next[n] = RL.validate(val, reg.rules, VALIDATORS);
          if (next[n]) ok = false;
        }
        setErrors(next);
        return ok;
      },
      clearFieldError: (n) => setErrors((p) => (p[n] === undefined ? p : { ...p, [n]: undefined })),
    }),
    [errors],
  );
  return (
    <RL.FormValidationContext.Provider value={validation}>
      <RL.FormNameContext.Provider value={props.name}>
        {/* biome-ignore lint/a11y/useSemanticElements: 提交由 OpenUI 的 Buttons 触发，套 <form> 会多出一条浏览器原生提交路径。 */}
        <div role="form" aria-label={props.name} className="flex min-w-0 flex-col gap-4">
          <FieldGroup className="gap-4">{renderNode(props.fields)}</FieldGroup>
          {renderNode(props.buttons)}
        </div>
      </RL.FormNameContext.Provider>
    </RL.FormValidationContext.Provider>
  );
}

function FormControlRenderer({
  props,
  renderNode,
}: RenderProps<{ label: string; input: unknown; hint?: string }>) {
  const validation = RL.useFormValidation();
  const streaming = RL.useIsStreaming();
  const inp = childProps<{ name?: string; rules?: Rules; value?: unknown; defaultValue?: unknown }>(
    props.input,
  );
  const error = inp?.name ? validation?.errors[inp.name] : undefined;
  const required = inp?.rules?.required === true;
  const controlId = React.useId();
  const labelId = `${controlId}-label`;
  const [hintId, errorId] = [
    props.hint ? `${controlId}-hint` : undefined,
    error ? `${controlId}-error` : undefined,
  ];
  const inputType = (props.input as { typeName?: string } | null | undefined)?.typeName ?? '';
  const sliderField = RL.useStateField(
    inputType === 'Slider' ? (inp?.name ?? '') : '',
    inputType === 'Slider' ? inp?.value : undefined,
  );
  const isSingleSlider =
    inputType === 'Slider' && resolveSlider(sliderField.value, inp?.defaultValue, 0).length <= 1;
  const describedBy = [hintId, errorId].filter(Boolean).join(' ') || undefined;
  const wiring = React.useMemo<FieldWiring>(
    () => ({ controlId, labelId, label: props.label, required, describedBy }),
    [controlId, labelId, props.label, required, describedBy],
  );
  const mark = required ? (
    <span className="ml-0.5 text-danger" aria-hidden="true">
      *
    </span>
  ) : null;
  return (
    <Field
      className="gap-1.5"
      data-invalid={error ? 'true' : undefined}
      data-disabled={streaming ? 'true' : undefined}
    >
      {LABELABLE.has(inputType) || isSingleSlider ? (
        <FieldLabel id={labelId} {...(isSingleSlider ? {} : { htmlFor: controlId })} tone="fg">
          {props.label}
          {mark}
        </FieldLabel>
      ) : (
        <FieldTitle id={labelId} tone="fg">
          {props.label}
          {mark}
        </FieldTitle>
      )}
      <WiringCtx.Provider value={wiring}>{renderNode(props.input)}</WiringCtx.Provider>
      {props.hint ? <FieldDescription id={hintId}>{props.hint}</FieldDescription> : null}
      <FieldControlError id={errorId} inline>
        {error ? (
          <>
            <CircleAlert aria-hidden="true" />
            {error}
          </>
        ) : undefined}
      </FieldControlError>
    </Field>
  );
}

type BtnProps = {
  label?: string;
  name?: string;
  icon?: unknown;
  action?: unknown;
  variant?: keyof typeof BTN_VARIANTS;
  type?: 'normal' | 'destructive';
  size?: keyof typeof BTN_SIZES;
  shape?: 'square' | 'circle';
};

function ActionButton({
  iconOnly,
  props,
  renderNode,
}: {
  iconOnly: boolean;
  props: BtnProps;
  renderNode: (v: unknown) => React.ReactNode;
}) {
  const trigger = RL.useTriggerAction();
  const formName = RL.useFormName();
  const streaming = RL.useIsStreaming();
  const validation = RL.useFormValidation();
  const variant = props.variant ?? (iconOnly ? 'secondary' : 'primary');
  const destructive =
    !iconOnly && props.type === 'destructive' ? DESTRUCTIVE_STYLES[variant] : undefined;
  const label = iconOnly ? (props.name ?? '') : (props.label ?? '');
  return (
    <UiButton
      type="button"
      {...(iconOnly ? { 'aria-label': label, title: label } : {})}
      variant={destructive ? destructive.variant : BTN_VARIANTS[variant]}
      {...(destructive
        ? { className: destructive.className }
        : iconOnly && props.shape === 'circle'
          ? { className: 'rounded-full' }
          : {})}
      size={(iconOnly ? ICON_SIZES : BTN_SIZES)[props.size ?? 'medium']}
      {...(!iconOnly && props.type === 'destructive'
        ? { 'data-agent-confirm': `执行危险操作「${label}」` }
        : {})}
      disabled={streaming}
      onClick={() => {
        if (!iconOnly && variant === 'primary' && validation) {
          const needsVal =
            !isActionPlan(props.action) ||
            props.action.steps.some(
              (s) =>
                s.type === RL.ACTION_STEPS.ToAssistant ||
                s.type === 'custom_action' ||
                (s.type === RL.ACTION_STEPS.Run && s.refType === 'mutation'),
            );
          if (needsVal && !validation.validateForm()) return;
        }
        void trigger(label, formName, props.action as Parameters<typeof trigger>[2]);
      }}
    >
      {iconOnly ? renderNode(props.icon) : label}
    </UiButton>
  );
}

export const FORM_RENDERERS: Record<string, AnyRenderer> = {
  Form: FormRenderer,
  FormControl: FormControlRenderer,
  Label: ({ props }: RenderProps<{ text: string }>) => (
    <span className="text-sm font-medium text-fg">{props.text}</span>
  ),
  Input: ({ props }: RenderProps<TextInputProps>) => (
    <TextFieldControl multiline={false} props={props} />
  ),
  TextArea: ({ props }: RenderProps<TextInputProps>) => (
    <TextFieldControl multiline props={props} />
  ),
  Select: SelectRenderer,
  DatePicker: DatePickerRenderer,
  Slider: SliderRenderer,
  CheckBoxGroup: ({ props }: RenderProps<BoolGroupProps>) => (
    <BooleanGroupControl kind="checkbox" props={props} />
  ),
  RadioGroup: RadioGroupRenderer,
  SwitchGroup: ({ props }: RenderProps<BoolGroupProps>) => (
    <BooleanGroupControl kind="switch" props={props} />
  ),
  Chips: ({ props, renderNode }: RenderProps<SelectionProps>) => (
    <SelectionToggle kind="chips" props={props} renderNode={renderNode} />
  ),
  OptionCards: ({ props, renderNode }: RenderProps<SelectionProps>) => (
    <SelectionToggle kind="cards" props={props} renderNode={renderNode} />
  ),
  Button: ({ props, renderNode }: RenderProps<BtnProps>) => (
    <ActionButton iconOnly={false} props={props} renderNode={renderNode} />
  ),
  IconButton: ({ props, renderNode }: RenderProps<BtnProps>) => (
    <ActionButton iconOnly props={props} renderNode={renderNode} />
  ),
  Buttons: ({
    props,
    renderNode,
  }: RenderProps<{ buttons: unknown[]; direction?: 'row' | 'column' }>) => (
    <div
      className={cn(
        'flex flex-wrap items-center gap-2',
        props.direction === 'column' && 'flex-col items-stretch',
      )}
    >
      {renderNode(props.buttons)}
    </div>
  ),
};
