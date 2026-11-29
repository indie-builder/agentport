import type { ReactNode } from 'react';
import { Checkbox, CheckboxGroup } from '../../../components/ui/checkbox.js';
import { Field, FieldContent, FieldDescription, FieldLabel } from '../../../components/ui/field.js';
import { Label } from '../../../components/ui/label.js';
import { RadioGroup, RadioGroupItem } from '../../../components/ui/radio-group.js';
import { ToggleGroup, ToggleGroupItem } from '../../../components/ui/toggle-group.js';
import { cn } from '../../../lib/cn.js';
import { childItems, type RenderProps } from '../shared.js';
import { type Rules, useCheckedGroup, useField, useSelectionField } from './field-wiring.js';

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
