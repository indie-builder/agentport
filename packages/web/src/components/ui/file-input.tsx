'use client';

import * as P from '@ui-sdk/react/file-input';
import type { ComponentProps } from 'react';
import { type Button, buttonVariants } from '@/components/ui/button';
import { mergeClassName, type OptClass } from '@/components/ui/part-class';
import { cn } from '@/lib/cn';

export const createFileInputController = P.createFileInputController;
export const relativePath = P.relativePath;

export const FileInput = ({
  className,
  variant = 'default',
  ...props
}: OptClass<ComponentProps<typeof P.FileInput>> & {
  variant?: 'default' | 'inline' | undefined;
}) => {
  const base = variant === 'inline' ? 'flex flex-wrap items-center gap-2' : '';
  return (
    <P.FileInput
      {...(base === '' && className === undefined
        ? {}
        : { className: mergeClassName(base, className) })}
      {...props}
    />
  );
};

export const FileInputTrigger = ({
  className,
  variant = 'default',
  size = 'default',
  render,
  ...props
}: OptClass<ComponentProps<typeof P.FileInputTrigger>> &
  Pick<ComponentProps<typeof Button>, 'variant' | 'size'>) => (
  <P.FileInputTrigger
    {...(render === undefined ? { 'data-variant': variant, 'data-size': size } : { render })}
    {...(render !== undefined && className === undefined
      ? {}
      : {
          className: (s) =>
            cn(
              render === undefined ? buttonVariants({ variant, size }) : undefined,
              typeof className === 'function' ? className(s) : className,
            ),
        })}
    {...props}
  />
);
