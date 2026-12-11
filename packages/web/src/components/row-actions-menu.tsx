import { createMenuController, type MenuController } from '@ui-sdk/react/menu';
import { EllipsisVertical, type LucideIcon } from 'lucide-react';
import { Fragment, useState } from 'react';

import { Button } from './ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from './ui/dropdown-menu.js';
import { defined } from './ui/part-class.js';

export type RowActionItem = {
  key?: string | undefined;
  label: string;
  icon?: LucideIcon | undefined;
  danger?: boolean | undefined;
  disabled?: boolean | undefined;
  separatorBefore?: boolean | undefined;
  href?: string | undefined;
  download?: boolean | string | undefined;
  onSelect?: (() => void) | undefined;
};

export const useRowActionsMenu = <T,>() => useState(() => createMenuController<T>())[0];

export const RowActionTrigger = <T,>({
  menu,
  row,
  label,
  onTrigger,
}: {
  menu: MenuController<T>;
  row: T;
  label: string;
  onTrigger?: ((el: HTMLElement) => void) | undefined;
}) => (
  <DropdownMenuTrigger
    controller={menu}
    payload={row}
    render={
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label={label}
        title={label}
        {...defined({
          onClick: onTrigger ? (e: { currentTarget: HTMLElement }) => onTrigger(e.currentTarget) : undefined,
        })}
      >
        <EllipsisVertical aria-hidden="true" />
      </Button>
    }
  />
);

export const RowActionsMenu = <T,>({
  menu,
  items,
  align = 'end',
}: {
  menu: MenuController<T>;
  items: (row: T) => readonly (RowActionItem | null | false | undefined)[];
  align?: 'start' | 'center' | 'end' | undefined;
}) => (
  <DropdownMenu controller={menu}>
    <DropdownMenuContent<T> align={align}>
      {({ payload }) =>
        payload === undefined
          ? null
          : items(payload)
              .filter((x): x is RowActionItem => Boolean(x))
              .map((it, idx) => (
                <Fragment key={it.key ?? it.label}>
                  {it.separatorBefore && idx > 0 && <DropdownMenuSeparator />}
                  <DropdownMenuItem
                    {...defined({
                      variant: it.danger ? ('destructive' as const) : undefined,
                      disabled: it.disabled,
                      onSelect: it.onSelect,
                      render: it.href ? (
                        <a href={it.href} download={it.download ?? true} aria-label={it.label} />
                      ) : undefined,
                    })}
                  >
                    {it.icon && <it.icon />}
                    {it.label}
                  </DropdownMenuItem>
                </Fragment>
              ))
      }
    </DropdownMenuContent>
  </DropdownMenu>
);
