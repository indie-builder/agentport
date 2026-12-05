import { useEffect, useState } from 'react';
import { cn } from '../../lib/cn.js';
import { LoadingState } from '../states.js';

const NOTICE_CLS =
  'rounded-card border border-dashed border-line-strong/70 px-3 py-4 text-sm text-muted-foreground';
const MSG = {
  unsupported: '当前浏览器不支持 PDF 预览，请下载原件查看。',
  invalid: '文件不是可预览的 PDF，请下载原件查看。',
  readerror: 'PDF 读取失败，请下载原件查看。',
} as const;
type PdfState =
  | { blob: Blob; status: 'checking' | 'invalid' | 'readerror' }
  | { blob: Blob; status: 'ready'; url: string };

export function BlobPdf(p: { blob: Blob; title: string; className?: string; page?: number }) {
  const ok = (navigator as Navigator & { pdfViewerEnabled?: boolean }).pdfViewerEnabled === true;
  const [st, setSt] = useState<PdfState | null>(null);

  useEffect(() => {
    if (!ok) return;
    let dead = false;
    let url: string | null = null;
    setSt({ blob: p.blob, status: 'checking' });
    p.blob
      .slice(0, 5)
      .arrayBuffer()
      .then(
        (buf) => {
          if (dead) return;
          if (new TextDecoder().decode(buf) !== '%PDF-')
            return setSt({ blob: p.blob, status: 'invalid' });
          url = URL.createObjectURL(p.blob.slice(0, p.blob.size, 'application/pdf'));
          setSt({ blob: p.blob, status: 'ready', url });
        },
        () => !dead && setSt({ blob: p.blob, status: 'readerror' }),
      );
    return () => {
      dead = true;
      if (url !== null) URL.revokeObjectURL(url);
    };
  }, [p.blob, ok]);

  const cur = st?.blob === p.blob ? st : null;
  if (!ok)
    return (
      <p role="alert" className={NOTICE_CLS}>
        {MSG.unsupported}
      </p>
    );
  if (cur?.status === 'invalid' || cur?.status === 'readerror')
    return (
      <p role="alert" className={NOTICE_CLS}>
        {MSG[cur.status]}
      </p>
    );
  if (cur?.status !== 'ready')
    return (
      <div className="flex min-w-0 flex-col gap-2" aria-busy="true">
        <LoadingState rows={3} />
      </div>
    );
  const pg =
    p.page !== undefined && Number.isInteger(p.page) && p.page > 0 ? `#page=${p.page}` : '';
  return <iframe title={p.title} src={`${cur.url}${pg}`} className={cn(p.className)} />;
}
