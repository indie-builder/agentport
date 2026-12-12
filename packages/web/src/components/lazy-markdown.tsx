import { lazy, memo, Suspense } from 'react';

import { cn } from '../lib/cn.js';
import type { MarkdownProps } from './markdown.js';

const MarkdownInner = lazy(async () => ({ default: (await import('./markdown.js')).Markdown }));

export const LazyMarkdown = memo(function LazyMarkdown(props: MarkdownProps) {
  return (
    <Suspense
      fallback={
        <div
          className={cn(
            'min-w-0 whitespace-pre-wrap break-words',
            props.presentation !== 'inherit' && 'text-base text-fg',
            props.className,
          )}
        >
          {props.text}
        </div>
      }
    >
      <MarkdownInner {...props} />
    </Suspense>
  );
});
