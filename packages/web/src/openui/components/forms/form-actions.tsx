import {
  ACTION_STEPS,
  useFormName,
  useFormValidation,
  useIsStreaming,
  useStateField,
  useTriggerAction,
} from '@openuidev/react-lang';
import { CircleAlert } from 'lucide-react';
import { useId, useMemo } from 'react';
import { Button as UiButton } from '../../../components/ui/button.js';
import {
  Field,
  FieldError as FieldControlError,
  FieldDescription,
  FieldLabel,
  FieldTitle,
} from '../../../components/ui/field.js';
import { cn } from '../../../lib/cn.js';
import { childProps, isActionPlan, type RenderProps } from '../shared.js';
import {
  type FieldWiring,
  FieldWiringContext,
  type Rules,
  resolveSliderValues,
} from './field-wiring.js';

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

export function ButtonsRenderer({
  props,
  renderNode,
}: RenderProps<{ buttons: unknown[]; direction?: 'row' | 'column' }>) {
  return (
    <div
      className={cn(
        'flex flex-wrap items-center gap-2',
        props.direction === 'column' && 'flex-col items-stretch',
      )}
    >
      {renderNode(props.buttons)}
    </div>
  );
}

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
        ) {
          return;
        }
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
