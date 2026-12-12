import * as RL from '@openuidev/react-lang';
import { CircleAlert } from 'lucide-react';
import * as React from 'react';

import { Button as UiButton } from '../../components/ui/button.js';
import * as Fd from '../../components/ui/field.js';
import { cn } from '../../lib/cn.js';
import {
  FIELD_RENDERERS,
  type FieldWiring,
  FORM_VALIDATORS,
  resolveSlider,
  type Rules,
  WiringCtx,
} from './form-fields.js';
import * as Sh from './shared.js';

const LABELABLE = new Set(['Input', 'TextArea', 'Select', 'DatePicker']);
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

function FormRenderer({ props, renderNode }: Sh.RenderProps<{ name: string; buttons: unknown; fields: unknown[] }>) {
  const [errors, setErrors] = React.useState<Record<string, string | undefined>>({});
  const errorsRef = React.useRef(errors);
  React.useLayoutEffect(() => {
    errorsRef.current = errors;
  }, [errors]);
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
  ...FIELD_RENDERERS,
  Form: FormRenderer,
  FormControl: FormControlRenderer,
  Label: ({ props }: Sh.RenderProps<{ text: string }>) => (
    <span className="text-sm font-medium text-fg">{props.text}</span>
  ),
  Button: actionButton(false),
  IconButton: actionButton(true),
  Buttons: ({ props, renderNode }: Sh.RenderProps<{ buttons: unknown[]; direction?: 'row' | 'column' }>) => (
    <div className={cn('flex flex-wrap items-center gap-2', props.direction === 'column' && 'flex-col items-stretch')}>
      {renderNode(props.buttons)}
    </div>
  ),
};
