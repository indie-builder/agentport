import { useEffect, useState } from 'react';

import { cn } from '../../lib/cn.js';
import { LoadingState } from '../states.js';

export function BlobImage({ blob, alt, className }: { blob: Blob; alt: string; className?: string }) {
  const [src, setSrc] = useState<{ blob: Blob; url: string; status: 'loading' | 'ready' | 'error' } | null>(null);

  useEffect(() => {
    let dead = false;
    const url = URL.createObjectURL(blob);
    queueMicrotask(() => {
      if (!dead) setSrc({ blob, url, status: 'loading' });
    });
    return () => {
      dead = true;
      URL.revokeObjectURL(url);
    };
  }, [blob]);

  const active = src?.blob === blob ? src : null;
  const status = active?.status ?? 'loading';
  const loading = status === 'loading';
  return (
    <div className="flex min-w-0 flex-col gap-2" aria-busy={loading}>
      {active && (
        <img
          src={active.url}
          alt={alt}
          className={cn(className, status !== 'ready' && 'hidden')}
          onLoad={() => setSrc((s) => (s?.blob === blob ? { ...s, status: 'ready' } : s))}
          onError={() => setSrc((s) => (s?.blob === blob ? { ...s, status: 'error' } : s))}
        />
      )}
      {loading && <LoadingState rows={3} />}
      {active && status === 'error' && (
        <p
          role="alert"
          className="rounded-card border border-dashed border-line-strong/70 px-3 py-4 text-sm text-muted-foreground"
        >
          图片无法解码，请下载原件查看。
        </p>
      )}
    </div>
  );
}
