import * as RL from '@openuidev/react-lang';
import { CircleAlert } from 'lucide-react';
import * as React from 'react';

import { Button as UiButton } from '../../components/ui/button.js';
import { Checkbox, CheckboxGroup } from '../../components/ui/checkbox.js';
import * as DP from '../../components/ui/date-picker.js';
import * as Fd from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import { Label } from '../../components/ui/label.js';
import { RadioGroup, RadioGroupItem } from '../../components/ui/radio-group.js';
import { Slider } from '../../components/ui/slider.js';
import { Switch } from '../../components/ui/switch.js';
import { Textarea } from '../../components/ui/textarea.js';
import { ToggleGroup, ToggleGroupItem } from '../../components/ui/toggle-group.js';
import { cn } from '../../lib/cn.js';
import * as Sh from './shared.js';

type Rules = Record<string, string | number | boolean | undefined>;
type FieldWiring = {
  controlId: string;
  labelId: string;
  label: string;
  required: boolean;
  describedBy?: string | undefined;
};
type BaseField = { name: string; rules?: Rules; value?: unknown };
type FP<T = object> = Sh.RenderProps<BaseField & T>;

const WiringCtx = React.createContext<FieldWiring | null>(null);
const EMPTY_RULES: readonly RL.ParsedRule[] = [];
const INVALID_DATE = '__openui_invalid_date__';
const INVALID_DATE_RULES: readonly RL.ParsedRule[] = [{ type: 'validDate' }];
const LABELABLE = new Set(['Input', 'TextArea', 'Select', 'DatePicker']);
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const BTN_V = { primary: 'default', secondary: 'outline', tertiary: 'ghost' } as const;
const BTN_SZ = { 'extra-small': 'xs', small: 'sm', medium: 'default', large: 'lg' } as const;
const ICON_SZ = { 'extra-small': 'icon-xs', small: 'icon-sm', medium: 'icon', large: 'icon-lg' } as const;
const D_GHOST = 'text-destructive hover:bg-danger-soft hover:text-destructive';
const D_STYLE = {
  primary: {
    variant: 'destructive' as const,
    className: 'bg-destructive text-destructive-foreground shadow-2xs hover:bg-destructive/90',
  },
  secondary: { variant: 'outline' as const, className: `border-destructive/40 ${D_GHOST}` },
  tertiary: { variant: 'ghost' as const, className: D_GHOST },
} as const;
const CARD_CLS = 'cds-card-surface rounded-card bg-surface p-3';

const checkBound = (v: unknown, arg: number | string | undefined, kind: 'min' | 'max') => {
  if (v == null || (Array.isArray(v) && !v.length)) return undefined;
  if (!Array.isArray(v)) return RL.builtInValidators[kind]?.(v, arg);
  const b = Number(arg);
  const bad = v.some((x) => {
    const n = typeof x === 'number' ? x : Number.parseFloat(String(x));
    return !Number.isNaN(n) && (kind === 'min' ? n < b : n > b);
  });
  return bad ? (kind === 'min' ? `Must be at least ${b}` : `Must be no more than ${b}`) : undefined;
};

const FORM_VALIDATORS: Record<string, RL.ValidatorFn> = {
  validDate: (v) => (v === INVALID_DATE ? '请输入有效的日期' : undefined),
  sliderNumeric: (v) =>
    v == null || (Array.isArray(v) && !v.length)
      ? undefined
      : Array.isArray(v)
        ? v.every((x) => typeof x === 'number' && Number.isFinite(x))
          ? undefined
          : 'Must be a number'
        : RL.builtInValidators.numeric?.(v),
  sliderMin: (v, a) => checkBound(v, a, 'min'),
  sliderMax: (v, a) => checkBound(v, a, 'max'),
};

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
  const [formName, valCtx, streaming, setFieldValue] = [
    RL.useFormName(),
    RL.useFormValidation(),
    RL.useIsStreaming(),
    RL.useSetFieldValue(),
  ];
  const wiring = React.useContext(WiringCtx);
  const { runDefaultSync, syncEpoch } = React.useContext(Sh.DefaultSyncContext);
  const [defVal, cType] = [field.isReactive ? undefined : opts?.defaultValue, opts?.componentType];
  React.useEffect(() => {
    if (!streaming && field.value === undefined && defVal !== undefined)
      runDefaultSync(() => setFieldValue(formName, cType, name, defVal, false), {
        formName,
        componentType: cType,
        name,
        value: defVal,
      });
  }, [defVal, field.value, formName, cType, name, streaming, setFieldValue, runDefaultSync, syncEpoch]);

  const extra = opts?.extraRules ?? EMPTY_RULES;
  const parsed = React.useMemo(() => [...extra, ...RL.parseStructuredRules(rules)], [rules, extra]);
  const hasRules = parsed.length > 0;
  const getter = React.useRef(opts?.getValidationValue ?? (() => field.value));
  getter.current = opts?.getValidationValue ?? (() => field.value);
  const [reg, unreg] = [valCtx?.registerField, valCtx?.unregisterField];
  React.useEffect(() => {
    if (streaming || !reg || !unreg || !hasRules) return undefined;
    reg(name, parsed, () => getter.current());
    return () => unreg(name);
  }, [name, parsed, reg, unreg, hasRules, streaming]);

  const error = valCtx?.errors[name];
  const inv = error ? (true as const) : undefined;
  const a11y = { 'aria-invalid': inv, 'aria-required': wiring?.required ? (true as const) : undefined };
  const clearError = () => hasRules && valCtx?.clearFieldError(name);
  const setValue = (next: unknown) => (field.setValue(next), clearError());
  const validate = (next: unknown = field.value) => hasRules && valCtx?.validateField(name, next, parsed);
  return {
    name,
    id: wiring?.controlId ?? name,
    wiring,
    value: field.value,
    error,
    streaming,
    a11y,
    groupA11y: { 'aria-labelledby': wiring?.labelId, ...a11y },
    itemA11y: { 'aria-invalid': inv, 'aria-describedby': wiring?.describedBy },
    setValue,
    validate,
    commit: (next: unknown) => (setValue(next), validate(next)),
    clearError,
  };
}

const LabelBlock = ({ label, description }: { label: string; description?: string | undefined }) => (
  <Fd.FieldContent className="gap-0">
    <Fd.FieldLabel variant="plain" tone="fg">
      {label}
    </Fd.FieldLabel>
    {description ? <Fd.FieldDescription>{description}</Fd.FieldDescription> : null}
  </Fd.FieldContent>
);

const textField = (multiline: boolean): Sh.AnyRenderer =>
  function TextField({
    props,
  }: FP<{ placeholder?: string; type?: 'text' | 'email' | 'password' | 'number' | 'url'; rows?: number }>) {
    const f = useOpenUiField(props.name, props.value, props.rules);
    const placeholder = props.placeholder ?? '';
    if (!multiline && props.type === 'number') {
      const cp = {
        id: f.id,
        placeholder,
        ...f.a11y,
        onBlur: (e: React.FocusEvent<HTMLInputElement>) => f.validate(e.currentTarget.value),
      };
      return (
        <Sh.OpenUiNumberInput
          name={f.name}
          value={f.value}
          disabled={f.streaming}
          onChange={f.setValue}
          onCommit={f.validate}
          controlProps={cp}
        />
      );
    }
    const common = {
      id: f.id,
      name: f.name,
      placeholder,
      value: Sh.str(f.value),
      disabled: f.streaming,
      ...f.a11y,
      onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => f.setValue(e.target.value),
      onBlur: (e: React.FocusEvent<HTMLInputElement | HTMLTextAreaElement>) => f.validate(e.target.value),
    };
    return multiline ? (
      <Textarea rows={props.rows ?? 3} {...common} />
    ) : (
      <Input type={props.type ?? 'text'} {...common} />
    );
  };

function SelectRenderer({
  props,
}: FP<{ items: unknown[]; placeholder?: string; size?: 'small' | 'medium' | 'large' }>) {
  const f = useOpenUiField(props.name, props.value, props.rules);
  const items = Sh.parseItems<{ value: string; label: string }>(props.items, (x) => Boolean(x.value));
  const tp = { id: f.id, size: (props.size === 'small' ? 'sm' : 'default') as 'sm' | 'default', ...f.a11y };
  return (
    <Sh.OpenUiSelect
      value={(typeof f.value === 'string' && f.value) || null}
      items={items}
      disabled={f.streaming}
      onChange={f.commit}
      placeholder={props.placeholder ?? '请选择...'}
      triggerProps={tp}
    />
  );
}

const isoDate = (v: unknown) => (typeof v === 'string' && ISO_DATE.test(v.slice(0, 10)) ? v.slice(0, 10) : null);
const afterMicro = (fn: () => void) => queueMicrotask(() => queueMicrotask(fn));

function DatePickerRenderer({ props }: FP<{ mode?: 'single' | 'range' }>) {
  const ref = React.useRef<HTMLDivElement>(null);
  const isInvalid = () => ref.current?.hasAttribute('data-invalid') ?? false;
  const inPicker = (t: EventTarget | null) => t instanceof Node && Boolean(ref.current?.contains(t));
  const latest = React.useRef<unknown>(props.value);
  const f = useOpenUiField(props.name, props.value, props.rules, {
    extraRules: INVALID_DATE_RULES,
    getValidationValue: () => (isInvalid() ? INVALID_DATE : latest.current),
  });
  latest.current = f.value;
  const isRange = props.mode === 'range';
  const rv =
    isRange && typeof f.value === 'object' && f.value !== null
      ? (f.value as { from?: unknown; to?: unknown })
      : undefined;
  const [selected, from, to] = [isRange ? null : isoDate(f.value), isoDate(rv?.from), isoDate(rv?.to)];
  const seed = selected ?? from;
  const sched = (rel: EventTarget | null = null) => {
    const within = isRange && inPicker(rel);
    afterMicro(() => (isInvalid() ? f.validate(INVALID_DATE) : !within && f.validate(latest.current)));
  };
  const h = {
    ...f.a11y,
    onInput: (e: React.FormEvent<HTMLInputElement>) => {
      const txt = e.currentTarget.value;
      afterMicro(() =>
        isInvalid() ? f.validate(INVALID_DATE) : !txt.trim() && !isRange ? f.validate(latest.current) : f.clearError(),
      );
    },
    onBlur: (e: React.FocusEvent<HTMLInputElement>) => sched(e.relatedTarget),
    onKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => e.key === 'Enter' && sched(e.currentTarget),
  };
  const endLabel = f.wiring?.label ? `${f.wiring.label} 结束日期` : '结束日期';
  const onChange: React.ComponentProps<typeof DP.DatePicker>['onValueChange'] = (next, d) => {
    const [s, e] = Array.isArray(next) ? next : [];
    const val = isRange
      ? typeof s === 'string' && s && typeof e === 'string' && e
        ? { from: s, to: e }
        : ''
      : typeof next === 'string'
        ? next
        : '';
    latest.current = val;
    if (!isRange) return void f.commit(val);
    f.setValue(val);
    const rel = d.event && 'relatedTarget' in d.event ? d.event.relatedTarget : null;
    if (!(d.reason === 'input-commit' && val === '' && (inPicker(rel) || inPicker(document.activeElement))))
      f.validate(val);
  };
  const dpVal = isRange ? (from && to ? ([from, to] as [string, string]) : null) : selected;
  return (
    <DP.DatePicker
      ref={ref}
      mode={isRange ? 'range' : 'single'}
      name={f.name}
      disabled={f.streaming}
      value={dpVal}
      {...(seed ? { defaultMonth: seed.slice(0, 7) } : {})}
      onValueChange={onChange}
    >
      <DP.DatePickerGroup>
        <DP.DatePickerInput id={f.id} placeholder={isRange ? '开始日期' : '选择日期'} {...h} />
        {isRange ? (
          <>
            <span aria-hidden="true" className="text-muted-foreground select-none">
              –
            </span>
            <DP.DatePickerInput
              end
              placeholder="结束日期"
              aria-label={endLabel}
              aria-describedby={f.wiring?.describedBy}
              {...h}
            />
          </>
        ) : null}
        <DP.DatePickerClear />
        <DP.DatePickerTrigger />
      </DP.DatePickerGroup>
      <DP.DatePickerContent />
    </DP.DatePicker>
  );
}

const resolveSlider = (val: unknown, def: unknown, min: number): number[] => {
  if (val == null || Array.isArray(val)) {
    const src = val ?? def;
    const a = Array.isArray(src) ? src.filter((x): x is number => typeof x === 'number' && Number.isFinite(x)) : [];
    return a.length ? a : [min];
  }
  return typeof val === 'number' && Number.isFinite(val) ? [val] : [min];
};

function SliderRenderer({
  props,
}: FP<{
  variant: 'continuous' | 'discrete';
  min: number;
  max: number;
  step?: number;
  defaultValue?: number[];
  label?: string;
}>) {
  const { baseRules, extraRules } = React.useMemo(() => {
    if (!props.rules) return { baseRules: undefined, extraRules: EMPTY_RULES };
    const [extra, rest]: [RL.ParsedRule[], Rules] = [[], {}];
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
  const [draft, setDraft] = React.useState<number[] | null>(null);
  const valKey = JSON.stringify(f.value ?? null);
  React.useEffect(() => setDraft(null), [valKey]);
  const standaloneId = React.useId();
  const values = draft ?? resolveSlider(f.value, props.defaultValue, props.min);
  const commit = (next: number | number[]) => (setDraft(null), f.commit(Sh.asArray(next)));
  const isMulti = values.length > 1;
  const step =
    typeof props.step === 'number' && Number.isFinite(props.step) && props.step > 0
      ? props.step
      : props.variant === 'continuous'
        ? Number((Math.abs(props.max - props.min) / 100).toPrecision(4)) || 0.01
        : 1;
  const trimmed = props.label?.trim() ?? '';
  const standalone = !f.wiring && Boolean(trimmed);
  const labelledBy = f.wiring ? (isMulti ? f.wiring.labelId : undefined) : standalone ? standaloneId : undefined;
  const ariaLabel = isMulti || (!f.wiring && !standalone) ? trimmed || f.wiring?.label.trim() || undefined : undefined;
  const sliderA11y = {
    ...(ariaLabel ? { 'aria-label': ariaLabel } : {}),
    ...(labelledBy ? { 'aria-labelledby': labelledBy } : {}),
    ...f.a11y,
    ...(f.wiring?.required ? { required: true } : {}),
  };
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
        {...sliderA11y}
        min={props.min}
        max={props.max}
        step={step}
        value={values}
        disabled={f.streaming}
        onValueCommit={commit}
        onValueChange={(next, d) =>
          d.reason === 'drag' || d.reason === 'track-press' || d.reason === 'step-key'
            ? (setDraft(Sh.asArray(next)), f.clearError())
            : commit(next)
        }
      />
      <div className="flex justify-between font-mono text-xs tabular-nums text-muted-foreground">
        <span>{props.min}</span>
        <span className="text-fg">{values.join(' – ')}</span>
        <span>{props.max}</span>
      </div>
    </div>
  );
}

const boolGroup = (isCheck: boolean): Sh.AnyRenderer =>
  function BoolGroup({ props }: FP<{ variant?: 'clear' | 'card' | 'sunk'; items: unknown[] }>) {
    const items = Sh.parseItems<{ label?: string; description?: string; name: string; defaultChecked?: boolean }>(
      props.items,
    );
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
      defaultValue ? { componentType: isCheck ? 'CheckBoxGroup' : 'SwitchGroup', defaultValue } : undefined,
    );
    const stored = typeof f.value === 'object' && f.value !== null ? (f.value as Record<string, unknown>) : undefined;
    const agg = Object.fromEntries(
      items.map((x) => [
        x.name,
        f.value === null
          ? false
          : Boolean(stored !== undefined ? (stored[x.name] ?? x.defaultChecked) : x.defaultChecked),
      ]),
    );
    if (!items.length) return null;
    const rows = items.map((x) => {
      const lbl = <LabelBlock label={x.label ?? x.name} description={x.description} />;
      return isCheck ? (
        <Fd.Field key={x.name} orientation="horizontal" className="items-start gap-2">
          <Checkbox value={x.name} {...f.itemA11y} className="mt-0.5" />
          {lbl}
        </Fd.Field>
      ) : (
        <Fd.Field key={x.name} orientation="horizontal" className="items-start justify-between gap-3">
          {lbl}
          <Switch
            checked={agg[x.name] ?? false}
            disabled={f.streaming}
            aria-invalid={f.error ? true : undefined}
            onCheckedChange={(c) => f.setValue({ ...agg, [x.name]: c === true })}
          />
        </Fd.Field>
      );
    });
    const switchCls = cn(
      'flex flex-col gap-2',
      props.variant === 'card' && CARD_CLS,
      props.variant === 'sunk' && 'rounded-card bg-sunken p-3',
    );
    return isCheck ? (
      <CheckboxGroup
        name={f.name}
        {...f.groupA11y}
        disabled={f.streaming}
        value={items.filter((x) => agg[x.name]).map((x) => x.name)}
        onValueChange={(vals) => {
          const s = new Set(vals);
          f.commit(Object.fromEntries(items.map((x) => [x.name, s.has(x.name)])));
        }}
      >
        {rows}
      </CheckboxGroup>
    ) : (
      <div
        role="group"
        aria-labelledby={f.wiring?.labelId}
        aria-describedby={f.wiring?.describedBy}
        className={switchCls}
      >
        {rows}
      </div>
    );
  };

function RadioGroupRenderer({ props }: FP<{ items: unknown[]; defaultValue?: string }>) {
  const f = useOpenUiField(props.name, props.value, props.rules, {
    componentType: 'RadioGroup',
    defaultValue: props.defaultValue,
  });
  const items = Sh.parseItems<{ label: string; description: string; value: string }>(props.items);
  const val = f.value === undefined ? (props.defaultValue ?? '') : typeof f.value === 'string' ? f.value : '';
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
              {x.description ? <span className="text-sm text-muted-foreground">{x.description}</span> : null}
            </div>
          </div>
        );
      })}
    </RadioGroup>
  );
}

const selectionToggle = (isChips: boolean): Sh.AnyRenderer =>
  function SelectionToggle({
    props,
    renderNode,
  }: FP<{ type: 'single' | 'multiple'; items: unknown[]; defaultValue?: string | string[] }>) {
    const single = (props.type ?? (isChips ? 'multiple' : 'single')) === 'single';
    const def = single && Array.isArray(props.defaultValue) ? props.defaultValue[0] : props.defaultValue;
    const f = useOpenUiField(props.name, undefined, props.rules, {
      componentType: isChips ? 'Chips' : 'OptionCards',
      defaultValue: def,
    });
    const items = Sh.parseItems<{
      value: string;
      label?: string;
      title?: string;
      subtitle?: string;
      icon?: unknown;
      topContent?: unknown;
      disabled?: boolean;
    }>(props.items, (x) => Boolean(x.value));
    const sel = React.useMemo(() => {
      if (f.value === null) return [];
      const src = f.value !== undefined ? f.value : def;
      if (single) {
        const v = typeof src === 'string' ? src : Array.isArray(src) && typeof src[0] === 'string' ? src[0] : '';
        return v ? [v] : [];
      }
      return Sh.asArray(src).filter((x): x is string => typeof x === 'string' && Boolean(x));
    }, [f.value, def, single]);
    if (!items.length) return null;
    const [mode, cls] = isChips
      ? (['pill', 'flex w-full min-w-0 flex-wrap'] as const)
      : (['card', 'grid w-full min-w-0 grid-cols-1 items-stretch sm:grid-cols-2'] as const);
    const onChange = (next: string[]) => (
      f.setValue(single ? (next[0] ?? '') : next),
      f.validate(single ? (next[0] ?? undefined) : next)
    );
    return (
      <ToggleGroup
        {...f.groupA11y}
        aria-describedby={f.wiring?.describedBy}
        disabled={f.streaming}
        multiple={!single}
        value={sel}
        variant={mode}
        size={mode}
        {...(isChips ? { spacing: 1.5 } : {})}
        onValueChange={onChange}
        className={cls}
      >
        {items.map((x) => (
          <ToggleGroupItem key={x.value} value={x.value} {...f.itemA11y} disabled={Boolean(x.disabled)}>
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
                      sel.includes(x.value) ? 'text-selected-foreground' : 'text-fg',
                    )}
                  >
                    {x.title}
                  </span>
                  {x.subtitle ? <span className="text-sm text-muted-foreground">{x.subtitle}</span> : null}
                </span>
              </>
            )}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
    );
  };

function FormRenderer({ props, renderNode }: Sh.RenderProps<{ name: string; buttons: unknown; fields: unknown[] }>) {
  const [errors, setErrors] = React.useState<Record<string, string | undefined>>({});
  const errorsRef = React.useRef(errors);
  errorsRef.current = errors;
  const fieldsRef = React.useRef<Record<string, { rules: RL.ParsedRule[]; getValue: () => unknown }>>({});
  const actions = React.useMemo<Omit<RL.FormValidationContextValue, 'errors'>>(
    () => ({
      getFieldError: (n) => errorsRef.current[n],
      validateField: (n, v, rules) => {
        const err = RL.validate(v, rules, FORM_VALIDATORS);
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
        const next: Record<string, string | undefined> = {};
        let ok = true;
        for (const [n, reg] of Object.entries(fieldsRef.current)) {
          const raw = reg.getValue();
          const val =
            raw != null && typeof raw === 'object' && 'value' in raw && 'componentType' in raw
              ? (raw as { value: unknown }).value
              : raw;
          if ((next[n] = RL.validate(val, reg.rules, FORM_VALIDATORS))) ok = false;
        }
        setErrors(next);
        return ok;
      },
      clearFieldError: (n) => setErrors((p) => (p[n] === undefined ? p : { ...p, [n]: undefined })),
    }),
    [],
  );
  const validation = React.useMemo<RL.FormValidationContextValue>(() => ({ errors, ...actions }), [errors, actions]);
  return (
    <RL.FormValidationContext.Provider value={validation}>
      <RL.FormNameContext.Provider value={props.name}>
        <div role="form" aria-label={props.name} className="flex min-w-0 flex-col gap-4">
          <Fd.FieldGroup className="gap-4">{renderNode(props.fields)}</Fd.FieldGroup>
          {renderNode(props.buttons)}
        </div>
      </RL.FormNameContext.Provider>
    </RL.FormValidationContext.Provider>
  );
}

function FormControlRenderer({ props, renderNode }: Sh.RenderProps<{ label: string; input: unknown; hint?: string }>) {
  const [validation, streaming] = [RL.useFormValidation(), RL.useIsStreaming()];
  const inp = Sh.childProps<{ name?: string; rules?: Rules; value?: unknown; defaultValue?: unknown }>(props.input);
  const [error, required, controlId] = [
    inp?.name ? validation?.errors[inp.name] : undefined,
    inp?.rules?.required === true,
    React.useId(),
  ];
  const [labelId, hintId, errorId] = [
    `${controlId}-label`,
    props.hint ? `${controlId}-hint` : undefined,
    error ? `${controlId}-error` : undefined,
  ];
  const inputType = (props.input as { typeName?: string } | null | undefined)?.typeName ?? '';
  const sliderField = RL.useStateField(
    inputType === 'Slider' ? (inp?.name ?? '') : '',
    inputType === 'Slider' ? inp?.value : undefined,
  );
  const isSingleSlider = inputType === 'Slider' && resolveSlider(sliderField.value, inp?.defaultValue, 0).length <= 1;
  const describedBy = [hintId, errorId].filter(Boolean).join(' ') || undefined;
  const wiring = React.useMemo<FieldWiring>(
    () => ({ controlId, labelId, label: props.label, required, describedBy }),
    [controlId, labelId, props.label, required, describedBy],
  );
  const LabelEl = LABELABLE.has(inputType) || isSingleSlider ? Fd.FieldLabel : Fd.FieldTitle;
  return (
    <Fd.Field
      className="gap-1.5"
      data-invalid={error ? 'true' : undefined}
      data-disabled={streaming ? 'true' : undefined}
    >
      <LabelEl id={labelId} {...(LABELABLE.has(inputType) ? { htmlFor: controlId } : {})} tone="fg">
        {props.label}
        {required ? (
          <span className="ml-0.5 text-danger" aria-hidden="true">
            *
          </span>
        ) : null}
      </LabelEl>
      <WiringCtx.Provider value={wiring}>{renderNode(props.input)}</WiringCtx.Provider>
      {props.hint ? <Fd.FieldDescription id={hintId}>{props.hint}</Fd.FieldDescription> : null}
      <Fd.FieldError id={errorId} inline>
        {error ? (
          <>
            <CircleAlert aria-hidden="true" />
            {error}
          </>
        ) : undefined}
      </Fd.FieldError>
    </Fd.Field>
  );
}

type BtnProps = {
  label?: string;
  name?: string;
  icon?: unknown;
  action?: unknown;
  variant?: keyof typeof BTN_V;
  type?: 'normal' | 'destructive';
  size?: keyof typeof BTN_SZ;
  shape?: 'square' | 'circle';
};

const actionButton = (iconOnly: boolean): Sh.AnyRenderer =>
  function ActionButton({ props, renderNode }: Sh.RenderProps<BtnProps>) {
    const [trigger, formName, streaming, validation] = [
      RL.useTriggerAction(),
      RL.useFormName(),
      RL.useIsStreaming(),
      RL.useFormValidation(),
    ];
    const variant = props.variant ?? (iconOnly ? 'secondary' : 'primary');
    const dest = !iconOnly && props.type === 'destructive' ? D_STYLE[variant] : undefined;
    const label = iconOnly ? (props.name ?? '') : (props.label ?? '');
    const extra = {
      ...(iconOnly ? { 'aria-label': label, title: label } : {}),
      ...(dest
        ? { className: dest.className, 'data-agent-confirm': `执行危险操作「${label}」` }
        : iconOnly && props.shape === 'circle'
          ? { className: 'rounded-full' }
          : {}),
    };
    const onClick = () => {
      if (!iconOnly && variant === 'primary' && validation) {
        const needsVal =
          !Sh.isActionPlan(props.action) ||
          props.action.steps.some(
            (s) =>
              s.type === RL.ACTION_STEPS.ToAssistant ||
              s.type === 'custom_action' ||
              (s.type === RL.ACTION_STEPS.Run && s.refType === 'mutation'),
          );
        if (needsVal && !validation.validateForm()) return;
      }
      return trigger(label, formName, props.action as Parameters<typeof trigger>[2]);
    };
    return (
      <UiButton
        type="button"
        variant={dest ? dest.variant : BTN_V[variant]}
        size={(iconOnly ? ICON_SZ : BTN_SZ)[props.size ?? 'medium']}
        disabled={streaming}
        onClick={onClick}
        {...extra}
      >
        {iconOnly ? renderNode(props.icon) : label}
      </UiButton>
    );
  };

export const FORM_RENDERERS: Record<string, Sh.AnyRenderer> = {
  Form: FormRenderer,
  FormControl: FormControlRenderer,
  Label: ({ props }: Sh.RenderProps<{ text: string }>) => (
    <span className="text-sm font-medium text-fg">{props.text}</span>
  ),
  Input: textField(false),
  TextArea: textField(true),
  Select: SelectRenderer,
  DatePicker: DatePickerRenderer,
  Slider: SliderRenderer,
  CheckBoxGroup: boolGroup(true),
  RadioGroup: RadioGroupRenderer,
  SwitchGroup: boolGroup(false),
  Chips: selectionToggle(true),
  OptionCards: selectionToggle(false),
  Button: actionButton(false),
  IconButton: actionButton(true),
  Buttons: ({ props, renderNode }: Sh.RenderProps<{ buttons: unknown[]; direction?: 'row' | 'column' }>) => (
    <div className={cn('flex flex-wrap items-center gap-2', props.direction === 'column' && 'flex-col items-stretch')}>
      {renderNode(props.buttons)}
    </div>
  ),
};
