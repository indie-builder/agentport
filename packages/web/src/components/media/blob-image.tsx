import { useEffect, useState } from 'react';
import { cn } from '../../lib/cn.js';
import { LoadingState } from '../states.js';

export function BlobImage({
  blob,
  alt,
  className,
}: {
  blob: Blob;
  alt: string;
  className?: string;
}) {
  const [src, setSrc] = useState<{ blob: Blob; url: string } | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');

  useEffect(() => {
    const url = URL.createObjectURL(blob);
    setSrc({ blob, url });
    setState('loading');
    return () => URL.revokeObjectURL(url);
  }, [blob]);

  const active = src?.blob === blob ? src : null;
  const loading = !active || state === 'loading';
  return (
    <div className="flex min-w-0 flex-col gap-2" aria-busy={loading}>
      {active && (
        <img
          src={active.url}
          alt={alt}
          className={cn(className, state !== 'ready' && 'hidden')}
          onLoad={() => setState('ready')}
          onError={() => setState('error')}
        />
      )}
      {loading && <LoadingState rows={3} />}
      {active && state === 'error' && (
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
