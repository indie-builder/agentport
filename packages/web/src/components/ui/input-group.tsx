import { InputGroup as InputGroupPrimitive } from '@ui-sdk/react/input';
import { Textarea as TextareaPrimitive } from '@ui-sdk/react/textarea';
import type { ComponentProps } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { vstyled } from '@/components/ui/part-class';
import { cn } from '@/lib/cn';

export const InputGroup = vstyled(
  InputGroupPrimitive,
  'group/input-group relative flex w-full min-w-0 items-center border border-input transition-colors outline-none has-[:is([data-slot=input],[data-slot=textarea]):disabled]:bg-sunken has-[[data-slot][aria-invalid=true]]:border-destructive has-[[data-slot][aria-invalid=true]]:has-[:is([data-slot=input],[data-slot=textarea]):focus-visible]:border-destructive has-[[data-slot][aria-invalid=true]]:has-[:is([data-slot=input],[data-slot=textarea]):focus-visible]:outline-2 has-[[data-slot][aria-invalid=true]]:has-[:is([data-slot=input],[data-slot=textarea]):focus-visible]:outline-solid has-[[data-slot][aria-invalid=true]]:has-[:is([data-slot=input],[data-slot=textarea]):focus-visible]:outline-ring has-[[data-slot][aria-invalid=true]]:has-[:is([data-slot=input],[data-slot=textarea]):focus-visible]:outline-offset-2 has-[>[data-align=block-end]]:h-auto has-[>[data-align=block-end]]:flex-col has-[>[data-align=block-start]]:h-auto has-[>[data-align=block-start]]:flex-col has-[>textarea]:h-auto has-[>[data-align=block-end]]:[&>input]:pt-3 has-[>[data-align=block-start]]:[&>input]:pb-3 has-[>[data-align=inline-end]]:[&>input]:pe-1.5 has-[>[data-align=inline-start]]:[&>input]:ps-1.5',
  {
    variant: {
      default:
        'h-8 rounded-lg has-[:is([data-slot=input],[data-slot=textarea]):focus-visible]:border-subtle',
      composer:
        'h-auto rounded-composer bg-surface shadow-composer hover:shadow-composer-hover has-[:is([data-slot=input],[data-slot=textarea]):focus-visible]:border-input has-[:is([data-slot=input],[data-slot=textarea]):focus-visible]:shadow-composer-focus',
    },
  },
);
export const InputGroupAddon = vstyled(
  'div',
  "flex h-auto cursor-text items-center justify-center gap-2 py-1.5 text-sm font-medium text-muted-foreground select-none group-data-disabled/input-group:opacity-50 [&>kbd]:rounded-tag [&>svg:not([class*='size-'])]:size-4",
  {
    align: {
      'inline-start': 'order-first ps-2 has-[>button]:ms-[-0.3rem] has-[>kbd]:ms-[-0.15rem]',
      'inline-end': 'order-last pe-2 has-[>button]:me-[-0.3rem] has-[>kbd]:me-[-0.15rem]',
      'block-start':
        'order-first w-full justify-start px-2.5 pt-2 group-has-[>input]/input-group:pt-2 [.border-b]:pb-2',
      'block-end':
        'order-last w-full justify-start px-2.5 pb-2 group-has-[>input]/input-group:pb-2 [.border-t]:pt-2',
    },
    variant: { default: '', composer: 'justify-between gap-3 px-4 pt-0 pb-3' },
  },
  {
    defaults: { align: 'inline-start' },
    data: ['align'],
    props: { 'data-slot': 'input-group-addon' },
  },
);
const BTN_SIZE = {
  xs: "h-6 gap-1 rounded-lg px-1.5 [&>svg:not([class*='size-'])]:size-3.5",
  sm: '',
  'icon-xs': "size-6 rounded-lg p-0 has-[>svg]:p-0 [&_svg:not([class*='size-'])]:size-3",
  'icon-sm': 'size-8 p-0 has-[>svg]:p-0',
} as const;
export const InputGroupButton = ({
  className,
  type = 'button',
  variant = 'ghost',
  size = 'xs',
  ...props
}: Omit<ComponentProps<typeof Button>, 'size' | 'type'> & {
  size?: keyof typeof BTN_SIZE | null | undefined;
  type?: 'button' | 'submit' | 'reset';
}) => (
  <Button
    type={type}
    data-size={size ?? 'xs'}
    variant={variant}
    className={cn('flex items-center gap-2 text-sm shadow-none', BTN_SIZE[size ?? 'xs'], className)}
    {...props}
  />
);
export const InputGroupInput = vstyled(
  Input,
  'flex-1 rounded-none border-0 bg-transparent shadow-none ring-0 focus-visible:ring-0 disabled:bg-transparent aria-invalid:ring-0 aria-invalid:focus-visible:outline-0',
  { variant: { default: '', flush: 'px-0' } },
);
export const InputGroupTextarea = vstyled(
  TextareaPrimitive,
  'flex flex-1 field-sizing-content min-h-16 w-full resize-none rounded-none border-0 bg-transparent shadow-none transition-colors outline-none placeholder:text-muted-foreground focus-visible:border-transparent disabled:cursor-not-allowed disabled:bg-transparent disabled:opacity-35 aria-invalid:border-destructive aria-invalid:focus-visible:border-destructive aria-invalid:focus-visible:outline-0',
  {
    variant: {
      default: 'px-2.5 py-2 text-sm',
      composer: 'max-h-40 min-w-0 px-4 pt-4 pb-2 text-base md:text-base',
    },
  },
);
