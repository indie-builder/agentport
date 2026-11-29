import {
  FormNameContext,
  FormValidationContext,
  useCreateFormValidation,
} from '@openuidev/react-lang';
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from '../../components/ui/field.js';
import { Switch } from '../../components/ui/switch.js';
import { cn } from '../../lib/cn.js';
import { useCheckedGroup } from './forms/field-wiring.js';
import type { RenderProps } from './shared.js';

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

export {
  CheckBoxGroupRenderer,
  ChipsRenderer,
  OptionCardsRenderer,
  RadioGroupRenderer,
} from './forms/choice-groups.js';
export { DatePickerRenderer } from './forms/date-picker.js';
export {
  ButtonRenderer,
  ButtonsRenderer,
  FormControlRenderer,
  IconButtonRenderer,
} from './forms/form-actions.js';
export {
  InputRenderer,
  LabelRenderer,
  SelectRenderer,
  SliderRenderer,
  TextAreaRenderer,
} from './forms/text-inputs.js';
