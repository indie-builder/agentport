import { Textarea as TextareaPrimitive } from '@ui-sdk/react/textarea';

import { vstyled } from '@/components/ui/part-class';

const FOCUS =
  'flex rounded-lg cds-focus-glow focus-visible:border-subtle disabled:bg-sunken disabled:opacity-35 aria-invalid:border-destructive aria-invalid:focus-visible:border-destructive';

export const Textarea = vstyled(
  TextareaPrimitive,
  'field-sizing-content min-h-16 w-full px-2.5 py-2 text-sm transition-colors outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed',
  {
    variant: {
      default: `${FOCUS} border border-input bg-transparent`,
      ghost: `${FOCUS} border border-transparent bg-transparent`,
      sunken: `${FOCUS} border border-input bg-sunken text-muted-foreground`,
      bare: 'block resize-none rounded-none border-0 bg-transparent text-inherit focus-visible:border-transparent disabled:bg-transparent disabled:opacity-100 aria-invalid:border-transparent',
    },
  },
);
