import { type ComponentProps, type ReactNode, useState } from 'react';
import { ErrorState, LoadingState } from './states.js';
import { StatusBadge } from './status-badge.js';
import {
  Combobox,
  ComboboxChip,
  ComboboxChipRemove,
  ComboboxChips,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from './ui/combobox.js';

export interface ResourceMultiPickerOption {
  id: string;
  label: string;
  subtitle?: string | undefined;
  badge?: string | undefined;
  badgeTone?: ComponentProps<typeof StatusBadge>['tone'] | undefined;
  keywords?: readonly string[] | undefined;
  disabled?: boolean | undefined;
}

export interface ResourceMultiPickerProps {
  options: readonly ResourceMultiPickerOption[];
  value: readonly string[];
  onValueChange: (next: string[]) => void;
  disabled?: boolean | undefined;
  invalid?: boolean | undefined;
  isLoading?: boolean | undefined;
  error?: unknown;
  onRetry?: (() => void) | undefined;
  emptyState?: ReactNode | undefined;
  chipsLabel: string;
  inputLabel: string;
  placeholder: string;
  searchEmptyText?: string | undefined;
  id?: string | undefined;
  'aria-describedby'?: string | undefined;
}

export function ResourceMultiPicker({
  options,
  value,
  onValueChange,
  disabled = false,
  invalid = false,
  isLoading = false,
  error,
  onRetry,
  emptyState,
  chipsLabel,
  inputLabel,
  placeholder,
  searchEmptyText = '没有匹配项',
  id,
  'aria-describedby': ariaDescribedBy,
}: ResourceMultiPickerProps) {
  const [anchor, setAnchor] = useState<HTMLDivElement | null>(null);

  if (isLoading) return <LoadingState rows={1} />;
  if (error && options.length === 0) {
    return <ErrorState error={error} {...(onRetry === undefined ? {} : { onRetry })} />;
  }
  if (options.length === 0) return <>{emptyState ?? null}</>;

  const optionById = new Map(options.map((option) => [option.id, option]));
  const selectedOptions = value
    .map((itemId) => optionById.get(itemId))
    .filter((option): option is ResourceMultiPickerOption => option !== undefined);

  return (
    <div className="flex flex-col gap-2">
      {error ? <ErrorState error={error} {...(onRetry === undefined ? {} : { onRetry })} /> : null}
      <Combobox disabled={disabled} multiple value={[...value]} onValueChange={onValueChange}>
        <ComboboxChips
          aria-label={chipsLabel}
          data-disabled={disabled ? '' : undefined}
          ref={setAnchor}
        >
          {selectedOptions.map((option) => (
            <ComboboxChip key={option.id} value={option.id} aria-label={option.label}>
              {option.label}
              <ComboboxChipRemove aria-label={`移除 ${option.label}`} />
            </ComboboxChip>
          ))}
          <ComboboxInput
            {...(id === undefined ? {} : { id })}
            aria-label={inputLabel}
            placeholder={placeholder}
            aria-invalid={invalid || undefined}
            {...(ariaDescribedBy === undefined ? {} : { 'aria-describedby': ariaDescribedBy })}
          />
        </ComboboxChips>
        <ComboboxContent anchor={anchor}>
          <ComboboxEmpty>{searchEmptyText}</ComboboxEmpty>
          <ComboboxList>
            {options.map((option) => (
              <ComboboxItem
                key={option.id}
                value={option.id}
                label={option.label}
                {...(option.keywords?.length ? { keywords: [...option.keywords] } : {})}
                {...(option.disabled === undefined ? {} : { disabled: option.disabled })}
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{option.label}</span>
                  {option.subtitle ? (
                    <span className="block truncate text-xs text-muted-foreground">
                      {option.subtitle}
                    </span>
                  ) : null}
                </span>
                {option.badge ? (
                  <StatusBadge tone={option.badgeTone ?? 'default'}>{option.badge}</StatusBadge>
                ) : null}
              </ComboboxItem>
            ))}
          </ComboboxList>
        </ComboboxContent>
      </Combobox>
    </div>
  );
}
