import {
  PasswordInputControl as PasswordInputControlPrimitive,
  PasswordInput as PasswordInputPrimitive,
  type PasswordInputState,
  PasswordInputToggle as PasswordInputTogglePrimitive,
} from '@ui-sdk/react/password-input';
import { Eye, EyeOff } from 'lucide-react';
import type { ComponentProps } from 'react';
import { mergeClassName, type OptClass, styled } from '@/components/ui/part-class';

const PasswordInput = styled(
  PasswordInputPrimitive,
  'group/password-input relative flex h-8 w-full min-w-0 items-center gap-1 rounded-item border border-input bg-transparent pe-1.5 transition-colors outline-none data-disabled:pointer-events-none data-disabled:cursor-not-allowed data-disabled:bg-sunken data-disabled:opacity-35 has-[[data-slot=password-input-control]:focus-visible]:border-input-focus has-[[data-slot=password-input-control][aria-invalid=true]]:border-destructive has-[[data-slot=password-input-control][aria-invalid=true]:focus-visible]:border-destructive',
);
const PasswordInputControl = styled(
  PasswordInputControlPrimitive,
  'h-full w-full min-w-0 flex-1 rounded-item border-0 bg-transparent px-2.5 py-1 text-sm text-fg outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed',
);

function PasswordInputToggle({
  className,
  children,
  'aria-label': ariaLabel = '显示密码',
  ...props
}: OptClass<ComponentProps<typeof PasswordInputTogglePrimitive>>) {
  return (
    <PasswordInputTogglePrimitive
      aria-label={ariaLabel}
      className={mergeClassName(
        "inline-flex size-6 shrink-0 items-center justify-center rounded-icon text-muted-foreground transition-colors outline-none hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring data-disabled:pointer-events-none data-disabled:opacity-35 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        className,
      )}
      {...props}
    >
      {children ??
        ((s: PasswordInputState) =>
          s.visible ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />)}
    </PasswordInputTogglePrimitive>
  );
}

export { PasswordInput, PasswordInputControl, PasswordInputToggle };
