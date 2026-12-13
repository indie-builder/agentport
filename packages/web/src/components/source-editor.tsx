import { lazy, Suspense } from 'react';

import { cn } from '../lib/cn.js';
import type { SourceEditorProps } from './source-editor-props.js';
import { Textarea } from './ui/textarea.js';

const LazySourceEditor = lazy(() => import('./source-editor-inner.js').then((m) => ({ default: m.SourceEditorInner })));

export function SourceEditor({
  value,
  onChange,
  id,
  'aria-label': ariaLabel,
  'aria-describedby': ariaDescribedBy,
  'aria-invalid': ariaInvalid = false,
  disabled = false,
  readOnly = false,
  language = 'text',
  className,
  onBlur,
  onModEnter,
}: SourceEditorProps) {
  const shared = {
    id,
    value,
    onBlur,
    'aria-label': ariaLabel,
    'aria-describedby': ariaDescribedBy,
    disabled,
    readOnly,
  };
  return (
    <div
      data-slot="source-editor"
      data-disabled={disabled || undefined}
      data-invalid={ariaInvalid || undefined}
      className={cn(
        'flex w-full overflow-hidden rounded-lg border border-input bg-transparent font-mono text-sm transition-colors',
        disabled
          ? 'cursor-not-allowed bg-control-boundary/50 opacity-50'
          : ariaInvalid
            ? 'border-destructive has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-solid has-[:focus-visible]:outline-ring has-[:focus-visible]:outline-offset-2'
            : 'focus-within:border-input-focus',
        className,
      )}
    >
      <Suspense
        fallback={
          <Textarea
            {...shared}
            variant="bare"
            onValueChange={onChange}
            aria-invalid={ariaInvalid || undefined}
            onKeyDown={
              onModEnter
                ? (e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                      e.preventDefault();
                      onModEnter();
                    }
                  }
                : undefined
            }
          />
        }
      >
        <LazySourceEditor
          {...shared}
          onChange={onChange}
          aria-invalid={ariaInvalid}
          language={language}
          onModEnter={onModEnter}
        />
      </Suspense>
    </div>
  );
}
