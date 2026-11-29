import {
  type ParsedRule,
  parseStructuredRules,
  useFormName,
  useFormValidation,
  useIsStreaming,
  useSetDefaultValue,
  useStateField,
} from '@openuidev/react-lang';
import { createContext, useContext, useEffect, useMemo, useRef } from 'react';
import { childItems } from '../shared.js';

export type Rules = Record<string, string | number | boolean | undefined>;

export interface FieldWiring {
  controlId: string;
  labelId: string;
  label: string;
  required: boolean;
  describedBy: string | undefined;
}

export const FieldWiringContext = createContext<FieldWiring | null>(null);
const useFieldWiring = () => useContext(FieldWiringContext);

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
  const wiring = useFieldWiring();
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
  const cleared = field.value === null;
  const stored =
    typeof field.value === 'object' && field.value !== null
      ? (field.value as Record<string, unknown>)
      : undefined;
  const aggregate = Object.fromEntries(
    items.map((item) => [
      item.name,
      cleared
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
    field.setValue(type === 'single' ? (next[0] ?? '') : next);
    field.validate(type === 'single' ? (next[0] ?? undefined) : next);
  };
  return { ...field, selection, setSelection };
}
