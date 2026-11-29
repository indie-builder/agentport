import {
  ACTION_STEPS,
  FormNameContext,
  FormValidationContext,
  type ParsedRule,
  parseStructuredRules,
  useCreateFormValidation,
  useFormName,
  useFormValidation,
  useIsStreaming,
  useSetDefaultValue,
  useStateField,
  useTriggerAction,
} from '@openuidev/react-lang';
import { CircleAlert } from 'lucide-react';
import { createContext, useContext, useEffect, useId, useMemo, useRef } from 'react';
import { Button as UiButton } from '../../components/ui/button.js';
import {
  Field,
  FieldContent,
  FieldError as FieldControlError,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldTitle,
} from '../../components/ui/field.js';
import { Switch } from '../../components/ui/switch.js';
import { cn } from '../../lib/cn.js';
import { childItems, childProps, isActionPlan, type RenderProps } from './shared.js';

export type Rules = Record<string, string | number | boolean | undefined>;

export interface FieldWiring {
  controlId: string;
  labelId: string;
  label: string;
  required: boolean;
  describedBy: string | undefined;
}

const FieldWiringContext = createContext<FieldWiring | null>(null);

export function useField(
  name: string,
  value: unknown,
  rules: Rules | undefined,
  options?: {
    componentType?: string;
    defaultValue?: unknown;
    extraRules?: readonly ParsedRule[];
    getValidationValue?: () => unknown;
  },
) {
  const field = useStateField(name, value);
  const formName = useFormName();
  const wiring = useContext(FieldWiringContext);
  useSetDefaultValue({
    ...(formName ? { formName } : {}),
    ...(options?.componentType ? { componentType: options.componentType } : {}),
    name,
    existingValue: field.value,
    defaultValue: options?.defaultValue,
  });

  const validation = useFormValidation();
  const streaming = useIsStreaming();
  const extraRules = options?.extraRules;
  const parsed = useMemo(
    () => [...parseStructuredRules(rules), ...(extraRules ?? [])],
    [rules, extraRules],
  );
  const hasRules = parsed.length > 0;
  const getter = useRef(options?.getValidationValue ?? (() => field.value));
  getter.current = options?.getValidationValue ?? (() => field.value);

  useEffect(() => {
    if (streaming || !validation || !hasRules) return undefined;
    validation.registerField(name, parsed, () => getter.current());
    return () => validation.unregisterField(name);
  }, [name, parsed, validation, hasRules, streaming]);

  const error = validation?.errors[name];
  return {
    name,
    value: field.value,
    setValue: (next: unknown) => {
      field.setValue(next);
      if (hasRules) validation?.clearFieldError(name);
    },
    validate: (next: unknown = field.value) => {
      if (hasRules) validation?.validateField(name, next, parsed);
    },
    clearError: () => {
      if (hasRules) validation?.clearFieldError(name);
    },
    error,
    streaming,
    wiring,
    aria: {
      'aria-invalid': error ? (true as const) : undefined,
      'aria-required': wiring?.required ? (true as const) : undefined,
      disabled: streaming,
    },
  };
}

export function resolveSliderValues(
  fieldValue: unknown,
  defaultValue: unknown,
  min: number,
): number[] {
  const raw = fieldValue === undefined ? defaultValue : fieldValue;
  if (Array.isArray(raw)) {
    const nums = raw.filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    return nums.length > 0 ? nums : [min];
  }
  return typeof raw === 'number' && Number.isFinite(raw) ? [raw] : [min];
}

export function useCheckedGroup<T extends { name: string; defaultChecked?: boolean | undefined }>(
  name: string,
  rawItems: unknown[],
  value: Record<string, unknown> | undefined,
  rules: Rules | undefined,
  componentType: string,
) {
  const items = childItems<T>(rawItems);
  const defaultKey = items.some((item) => item.defaultChecked === true)
    ? JSON.stringify(items.map((item) => [item.name, Boolean(item.defaultChecked)]))
    : '';
  const defaultMap = useMemo(
    () =>
      defaultKey
        ? (Object.fromEntries(JSON.parse(defaultKey) as Array<[string, boolean]>) as Record<
            string,
            boolean
          >)
        : undefined,
    [defaultKey],
  );
  const field = useField(
    name,
    value,
    rules,
    defaultMap === undefined ? undefined : { componentType, defaultValue: defaultMap },
  );
  const stored =
    typeof field.value === 'object' && field.value !== null
      ? (field.value as Record<string, unknown>)
      : undefined;
  const aggregate = Object.fromEntries(
    items.map((item) => [
      item.name,
      field.value === null
        ? false
        : Boolean(stored ? (stored[item.name] ?? item.defaultChecked) : item.defaultChecked),
    ]),
  );
  return { items, field, aggregate };
}

export function useSelectionField(
  name: string,
  type: 'single' | 'multiple',
  defaultValue: string | string[] | undefined,
  rules: Rules | undefined,
  componentType: string,
) {
  const storedDefault =
    type === 'single'
      ? typeof defaultValue === 'string'
        ? defaultValue
        : defaultValue?.[0]
      : defaultValue;
  const field = useField(name, undefined, rules, { componentType, defaultValue: storedDefault });
  const selection = useMemo(() => {
    const raw = field.value !== undefined ? field.value : storedDefault;
    if (raw == null) return [];
    if (type === 'single') {
      const first =
        typeof raw === 'string'
          ? raw
          : Array.isArray(raw) && typeof raw[0] === 'string'
            ? raw[0]
            : '';
      return first ? [first] : [];
    }
    if (Array.isArray(raw)) return raw.filter((v): v is string => typeof v === 'string');
    return typeof raw === 'string' && raw ? [raw] : [];
  }, [field.value, storedDefault, type]);

  const setSelection = (next: string[]) => {
    const val = type === 'single' ? (next[0] ?? '') : next;
    field.setValue(val);
    field.validate(type === 'single' ? (next[0] ?? undefined) : next);
  };
  return { ...field, selection, setSelection };
}

export function SwitchGroupRenderer({
  props,
}: RenderProps<{
  name: string;
  variant?: 'clear' | 'card' | 'sunk';
  items: unknown[];
  value?: Record<string, unknown>;
}>) {
  const { items, field, aggregate } = useCheckedGroup<{
    label?: string;
    description?: string;
    name: string;
    defaultChecked?: boolean;
  }>(props.name, props.items, props.value, undefined, 'SwitchGroup');
  if (items.length === 0) return null;
  return (
    /* biome-ignore lint/a11y/useSemanticElements: 标签由外层 FormControl 的 FieldTitle 承载，套无 legend 的 fieldset 反而违背语义。 */
    <div
      role="group"
      aria-labelledby={field.wiring?.labelId}
      aria-describedby={field.wiring?.describedBy}
      aria-invalid={field.aria['aria-invalid']}
      className={cn(
        'flex flex-col gap-2',
        props.variant === 'card' && 'cds-card-surface rounded-card bg-surface p-3',
        props.variant === 'sunk' && 'rounded-card bg-sunken p-3',
      )}
    >
      {items.map((item) => (
        <Field
          key={item.name}
          orientation="horizontal"
          className="items-start justify-between gap-3"
        >
          <FieldContent className="gap-0">
            <FieldLabel variant="plain" tone="fg">
              {item.label ?? item.name}
            </FieldLabel>
            {item.description ? <FieldDescription>{item.description}</FieldDescription> : null}
          </FieldContent>
          <Switch
            checked={aggregate[item.name] ?? false}
            disabled={field.streaming}
            aria-invalid={field.aria['aria-invalid']}
            onCheckedChange={(checked) =>
              field.setValue({ ...aggregate, [item.name]: checked === true })
            }
          />
        </Field>
      ))}
    </div>
  );
}

export function FormRenderer({
  props,
  renderNode,
}: RenderProps<{ name: string; buttons: unknown; fields: unknown[] }>) {
  const validation = useCreateFormValidation();
  return (
    <FormValidationContext.Provider value={validation}>
      <FormNameContext.Provider value={props.name}>
        {/* biome-ignore lint/a11y/useSemanticElements: 提交由 OpenUI 的 Buttons 触发，套 <form> 会多出一条浏览器原生提交路径。 */}
        <div role="form" aria-label={props.name} className="flex min-w-0 flex-col gap-4">
          <FieldGroup className="gap-4">{renderNode(props.fields)}</FieldGroup>
          {renderNode(props.buttons)}
        </div>
      </FormNameContext.Provider>
    </FormValidationContext.Provider>
  );
}

const LABELABLE_INPUTS = new Set(['Input', 'TextArea', 'Select', 'DatePicker']);

export function FormControlRenderer({
  props,
  renderNode,
}: RenderProps<{ label: string; input: unknown; hint?: string }>) {
  const validation = useFormValidation();
  const streaming = useIsStreaming();
  const inputProps = childProps<{
    name?: string;
    rules?: Rules;
    value?: unknown;
    defaultValue?: unknown;
  }>(props.input);
  const fieldName = inputProps?.name;
  const error = fieldName ? validation?.errors[fieldName] : undefined;
  const required = inputProps?.rules?.required === true;
  const controlId = useId();
  const labelId = `${controlId}-label`;
  const hintId = props.hint ? `${controlId}-hint` : undefined;
  const errorId = error ? `${controlId}-error` : undefined;
  const inputType = (props.input as { typeName?: string } | null | undefined)?.typeName ?? '';
  const sliderField = useStateField(
    inputType === 'Slider' ? (fieldName ?? '') : '',
    inputType === 'Slider' ? inputProps?.value : undefined,
  );
  const isSingleSlider =
    inputType === 'Slider' &&
    resolveSliderValues(sliderField.value, inputProps?.defaultValue, 0).length <= 1;
  const labelable = LABELABLE_INPUTS.has(inputType) || isSingleSlider;
  const wiring = useMemo<FieldWiring>(
    () => ({
      controlId,
      labelId,
      label: props.label,
      required,
      describedBy: [hintId, errorId].filter(Boolean).join(' ') || undefined,
    }),
    [controlId, labelId, props.label, required, hintId, errorId],
  );
  const LabelTag = labelable ? FieldLabel : FieldTitle;

  return (
    <Field
      className="gap-1.5"
      data-invalid={error ? 'true' : undefined}
      data-disabled={streaming ? 'true' : undefined}
    >
      <LabelTag
        id={labelId}
        {...(labelable && !isSingleSlider ? { htmlFor: controlId } : {})}
        tone="fg"
      >
        {props.label}
        {required ? (
          <span className="ml-0.5 text-danger" aria-hidden="true">
            *
          </span>
        ) : null}
      </LabelTag>
      <FieldWiringContext.Provider value={wiring}>
        {renderNode(props.input)}
      </FieldWiringContext.Provider>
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

export const ButtonsRenderer = ({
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
);

const BUTTON_VARIANTS = { primary: 'default', secondary: 'outline', tertiary: 'ghost' } as const;
const BUTTON_SIZES = { 'extra-small': 'xs', small: 'sm', medium: 'default', large: 'lg' } as const;
const ICON_SIZES = {
  'extra-small': 'icon-xs',
  small: 'icon-sm',
  medium: 'icon',
  large: 'icon-lg',
} as const;
const DESTRUCTIVE = {
  primary: {
    variant: 'destructive' as const,
    className: 'bg-destructive text-destructive-foreground shadow-2xs hover:bg-destructive/90',
  },
  secondary: {
    variant: 'outline' as const,
    className: 'border-destructive/40 text-destructive hover:bg-danger-soft hover:text-destructive',
  },
  tertiary: {
    variant: 'ghost' as const,
    className: 'text-destructive hover:bg-danger-soft hover:text-destructive',
  },
} as const;

const needsValidation = (action: unknown) =>
  !isActionPlan(action) ||
  action.steps.some(
    (s) =>
      s.type === ACTION_STEPS.ToAssistant ||
      s.type === 'custom_action' ||
      (s.type === ACTION_STEPS.Run && s.refType === 'mutation'),
  );

export function ButtonRenderer({
  props,
}: RenderProps<{
  label: string;
  action?: unknown;
  variant?: keyof typeof BUTTON_VARIANTS;
  type?: 'normal' | 'destructive';
  size?: keyof typeof BUTTON_SIZES;
}>) {
  const trigger = useTriggerAction();
  const formName = useFormName();
  const streaming = useIsStreaming();
  const validation = useFormValidation();
  const variant = props.variant ?? 'primary';
  const destructive = props.type === 'destructive' ? DESTRUCTIVE[variant] : undefined;

  return (
    <UiButton
      type="button"
      variant={destructive ? destructive.variant : BUTTON_VARIANTS[variant]}
      {...(destructive ? { className: destructive.className } : {})}
      size={BUTTON_SIZES[props.size ?? 'medium']}
      {...(props.type === 'destructive'
        ? { 'data-agent-confirm': `执行危险操作「${props.label}」` }
        : {})}
      disabled={streaming}
      onClick={() => {
        if (
          variant === 'primary' &&
          validation &&
          needsValidation(props.action) &&
          !validation.validateForm()
        )
          return;
        void trigger(props.label, formName, props.action as Parameters<typeof trigger>[2]);
      }}
    >
      {props.label}
    </UiButton>
  );
}

export function IconButtonRenderer({
  props,
  renderNode,
}: RenderProps<{
  name: string;
  icon: unknown;
  action?: unknown;
  variant?: keyof typeof BUTTON_VARIANTS;
  size?: keyof typeof ICON_SIZES;
  shape?: 'square' | 'circle';
}>) {
  const trigger = useTriggerAction();
  const formName = useFormName();
  const streaming = useIsStreaming();
  return (
    <UiButton
      type="button"
      aria-label={props.name}
      title={props.name}
      variant={BUTTON_VARIANTS[props.variant ?? 'secondary']}
      size={ICON_SIZES[props.size ?? 'medium']}
      {...(props.shape === 'circle' ? { className: 'rounded-full' } : {})}
      disabled={streaming}
      onClick={() =>
        void trigger(props.name, formName, props.action as Parameters<typeof trigger>[2])
      }
    >
      {renderNode(props.icon)}
    </UiButton>
  );
}
