import type { PublicOutputShare } from '@agentport/shared';
import { useParams } from '@tanstack/react-router';
import { Download } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { BrandMark } from '../components/brand.js';
import { BusinessIllustration } from '../components/business-illustration.js';
import { CodeBlock } from '../components/code-block.js';
import { Markdown } from '../components/markdown.js';
import { BlobImage } from '../components/media/blob-image.js';
import { BlobPdf } from '../components/media/blob-pdf.js';
import { EmptyState, ErrorState, LoadingState } from '../components/states.js';
import { Button } from '../components/ui/button.js';
import { ApiError, api } from '../lib/api.js';
import { downloadBlob } from '../lib/browser-files.js';
import { formatBytes, formatDateTime } from '../lib/format.js';
import { type SharePreviewKind, sharePreviewKind } from '../lib/output-preview.js';
import { usePublicOutputShare, usePublicOutputSharePreview } from '../lib/queries/chat.js';
import { toastError } from '../lib/toast.js';

type ShareFile = PublicOutputShare['file'];

const shareError = (err: unknown) =>
  new Error(
    err instanceof ApiError && err.status >= 500
      ? '服务暂时无法提供分享内容，请稍后重试；若仍失败请联系分享者。'
      : err instanceof ApiError && err.status === 0
        ? '网络连接失败，请检查网络后重试；若仍失败请联系分享者。'
        : err instanceof SyntaxError
          ? '分享内容格式异常，请稍后重试；若仍失败请联系分享者。'
          : '请稍后重试，若仍失败请联系分享者确认链接是否可用。',
    { cause: err },
  );

// Intercept `#anchor` clicks so fragment navigation doesn't overwrite the share token in window.location.hash.
function keepTokenOnAnchorClick(e: MouseEvent) {
  const a = (e.target as Element | null)?.closest('a[href^="#"]');
  if (!(a instanceof HTMLAnchorElement)) return;
  e.preventDefault();
  const frag = a.getAttribute('href')?.slice(1);
  if (!frag) return;
  try {
    document.getElementById(decodeURIComponent(frag))?.scrollIntoView({ block: 'start' });
  } catch {}
}

export function PublicSharePage() {
  const { shareId } = useParams({ from: '/s/$shareId' });
  const token = window.location.hash.slice(1) || null;
  const share = usePublicOutputShare(shareId, token);
  const loading = !share.isInvalid && (share.isPending || (share.isFetching && !share.data));
  const ready = !loading && !share.isInvalid && !share.isError && share.data && token;
  const titleName = share.isInvalid
    ? '链接无效或已撤销'
    : ready
      ? share.data.file.name
      : '共享文件';

  useEffect(() => {
    const meta = Object.assign(document.createElement('meta'), {
      name: 'referrer',
      content: 'no-referrer',
    });
    document.head.append(meta);
    return () => meta.remove();
  }, []);
  useEffect(() => {
    document.title = `${titleName} · PACE`;
  }, [titleName]);

  return (
    <div className="flex min-h-dvh flex-col bg-canvas">
      <main className="mx-auto flex w-full max-w-182 flex-1 flex-col gap-4 px-6 py-6">
        <BrandMark className="size-6" />
        {!ready && <h1 className="sr-only">{titleName}</h1>}
        {loading ? (
          <LoadingState rows={4} />
        ) : share.isInvalid ? (
          <EmptyState
            variant="permission"
            scale="page"
            illustration={<BusinessIllustration name="not-found" size="error" />}
            title="链接无效或已撤销"
            description="该分享可能已被关闭，请联系分享者获取新链接。"
          />
        ) : share.isError || !share.data ? (
          <ErrorState
            title="分享内容没有加载出来"
            error={shareError(share.error)}
            onRetry={() => void share.refetch()}
          />
        ) : token ? (
          <SharedFile shareId={shareId} token={token} file={share.data.file} />
        ) : null}
        <p className="mt-auto pt-4 text-xs text-muted-foreground">由 PACE 分享</p>
      </main>
    </div>
  );
}

function SharedFile({ shareId, token, file }: { shareId: string; token: string; file: ShareFile }) {
  const kind = sharePreviewKind(file.mediaType);
  const [downloading, setDownloading] = useState(false);
  const previewRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const node = previewRef.current;
    if (!node) return;
    node.addEventListener('click', keepTokenOnAnchorClick);
    return () => node.removeEventListener('click', keepTokenOnAnchorClick);
  }, []);

  const download = async () => {
    setDownloading(true);
    try {
      downloadBlob(await api.publicOutputShareDownload(shareId, token), file.name);
    } catch (error) {
      toastError(shareError(error));
    } finally {
      setDownloading(false);
    }
  };

  return (
    <section className="cds-card-surface overflow-hidden rounded-card bg-surface">
      <header className="flex flex-col gap-3 border-b px-6 py-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <h1 className="min-w-0 break-words text-lg font-medium tracking-heading text-fg">
            {file.name}
          </h1>
          <Button
            variant="default"
            onClick={() => void download()}
            disabled={downloading}
            aria-busy={downloading}
          >
            <Download data-icon="inline-start" />
            {downloading ? '正在下载…' : '下载'}
          </Button>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span>{formatBytes(file.size)}</span>
          <span>{formatDateTime(file.createdAt)}</span>
        </div>
      </header>
      {kind !== 'none' && (
        <div ref={previewRef} className="px-6 py-5">
          <SharePreview shareId={shareId} token={token} file={file} kind={kind} />
        </div>
      )}
    </section>
  );
}

function SharePreview(p: {
  shareId: string;
  token: string;
  file: ShareFile;
  kind: Exclude<SharePreviewKind, 'none'>;
}) {
  const preview = usePublicOutputSharePreview(p.shareId, p.token, p.kind);
  if (preview.isPending || (preview.isFetching && !preview.data)) return <LoadingState rows={5} />;
  if (preview.isError)
    return (
      <ErrorState
        error={shareError(preview.error)}
        title="预览没有加载出来"
        onRetry={() => void preview.refetch()}
      />
    );
  const data = preview.data;
  if (p.kind === 'image')
    return data?.kind === 'blob' ? (
      <BlobImage
        blob={data.blob}
        alt={p.file.name}
        className="mx-auto max-h-[70vh] max-w-full rounded-item object-contain"
      />
    ) : null;
  if (p.kind === 'pdf')
    return data?.kind === 'blob' ? (
      <BlobPdf
        blob={data.blob}
        title={p.file.name}
        className="h-[70vh] w-full rounded-item border"
      />
    ) : null;
  if (data?.kind !== 'text') return null;
  return p.kind === 'markdown' ? (
    <Markdown text={data.content} staticContent />
  ) : (
    <CodeBlock
      code={data.content}
      copyable={false}
      maxHeight="60vh"
      json={p.file.mediaType === 'application/json' || /\.json$/i.test(p.file.name)}
    />
  );
}
