import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { type ReactNode, useState } from 'react';
import { cn } from '../../../lib/cn.js';
import { SelectInput } from '../../form-fields.js';

export interface DraftCallbacks {
  onDirtyChange?: ((dirty: boolean) => void) | undefined;
  onPendingChange?: ((pending: boolean) => void) | undefined;
}

export function useSwitchGuard<T>(
  dirty: boolean,
  pending: boolean,
  onApply: (action: T) => unknown,
) {
  const [pendingAction, setPendingAction] = useState<T | null>(null);

  const request = (action: T, forceConfirm = false): void => {
    if (pending) return;
    if (dirty || forceConfirm) setPendingAction(action);
    else void onApply(action);
  };

  const cancel = (): void => {
    if (!pending) setPendingAction(null);
  };

  const confirm = async (): Promise<void> => {
    if (pending || pendingAction === null) return;
    const action = pendingAction;
    await onApply(action);
    setPendingAction(null);
  };

  return { pendingAction, request, cancel, confirm };
}

export interface SidebarNavItem {
  key: string;
  value: string;
  label: string;
  trailing?: ReactNode;
}

export function SidebarNavList({
  items,
  selected,
  disabled,
  ariaLabel,
  placeholder,
  mono = false,
  onSelect,
}: {
  items: readonly SidebarNavItem[];
  selected: string | null;
  disabled: boolean;
  ariaLabel: string;
  placeholder?: string | undefined;
  mono?: boolean | undefined;
  onSelect: (value: string) => void;
}) {
  return (
    <>
      <ul className="hidden flex-col gap-0.5 md:flex">
        {items.map((item) => {
          const active = item.value === selected;
          return (
            <li key={item.key} className="min-w-0 max-w-full">
              <ButtonPrimitive
                aria-current={active ? 'true' : undefined}
                disabled={disabled}
                onClick={() => onSelect(item.value)}
                className={cn(
                  'flex w-full max-w-full min-w-0 items-center gap-1.5 rounded-item px-2 py-1.5 text-left transition-colors duration-150 ease-out-soft',
                  mono ? 'font-mono text-xs' : 'text-sm',
                  active
                    ? 'bg-selected font-medium text-selected-foreground'
                    : 'text-muted-foreground hover:bg-hover',
                )}
              >
                <span className="truncate" title={item.label}>
                  {item.label}
                </span>
                {item.trailing}
              </ButtonPrimitive>
            </li>
          );
        })}
      </ul>
      <div className="md:hidden">
        <SelectInput
          value={selected ?? undefined}
          disabled={disabled}
          aria-label={ariaLabel}
          {...(placeholder ? { placeholder } : {})}
          options={items.map((item) => ({ value: item.value, label: item.label }))}
          onValueChange={onSelect}
        />
      </div>
    </>
  );
}
