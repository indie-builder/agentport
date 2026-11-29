import { Download, FileArchive } from 'lucide-react';
import { outputPreviewKind } from '../../lib/output-preview.js';
import { CodeBlock } from '../code-block.js';
import { Markdown } from '../markdown.js';
import { EmptyState, ErrorState, LoadingState } from '../states.js';
import { buttonVariants } from '../ui/button.js';
import { BlobImage } from './blob-image.js';
import { BlobPdf } from './blob-pdf.js';

interface PreviewQuery<T> {
  isPending: boolean;
  isError: boolean;
  error: unknown;
  data?: T | undefined;
  refetch: () => unknown;
}

export function OutputFilePreview({
  kind,
  path,
  mediaType,
  downloadUrl,
  mode = 'read',
  fileError,
  onRetryFile,
  blob,
  content,
}: {
  kind: 'markdown' | 'text' | 'image' | 'pdf' | 'binary' | null;
  path: string;
  mediaType?: string | undefined;
  downloadUrl: string;
  mode?: 'read' | 'source' | undefined;
  fileError?: unknown;
  onRetryFile?: (() => void) | undefined;
  blob: PreviewQuery<Blob>;
  content: PreviewQuery<{ content: string; file?: { mediaType: string; path: string } }>;
}) {
  if (kind === null) {
    return fileError ? (
      <ErrorState
        error={fileError}
        title="这个文件无法在面板内预览"
        {...(onRetryFile ? { onRetry: onRetryFile } : {})}
      />
    ) : (
      <LoadingState rows={3} />
    );
  }
  if (kind === 'binary') {
    return (
      <EmptyState
        variant="idle"
        scale="panel"
        icon={<FileArchive className="size-5" aria-hidden="true" />}
        title="此格式不支持在线预览"
        description="可下载原件到本地查看。"
        action={
          <a
            href={downloadUrl}
            download={path.split('/').at(-1) ?? path}
            className={buttonVariants({ variant: 'outline', size: 'sm' })}
          >
            <Download data-icon="inline-start" aria-hidden="true" />
            下载原件
          </a>
        }
      />
    );
  }
  if (kind === 'image' || kind === 'pdf') {
    if (blob.isError) {
      return (
        <ErrorState
          error={blob.error}
          title="这个文件无法在面板内预览"
          onRetry={() => void blob.refetch()}
        />
      );
    }
    if (blob.isPending) return <LoadingState rows={3} />;
    if (!blob.data) return null;
    return kind === 'image' ? (
      <BlobImage
        blob={blob.data}
        alt={path}
        className="max-h-[50vh] w-full rounded-card border border-line object-contain"
      />
    ) : (
      <BlobPdf
        blob={blob.data}
        title={path}
        className="h-[50vh] w-full rounded-card border border-line"
      />
    );
  }
  if (content.isPending) return <LoadingState rows={3} />;
  if (content.isError) {
    return (
      <ErrorState
        error={content.error}
        title="这个文件无法在面板内预览"
        onRetry={() => void content.refetch()}
      />
    );
  }
  if (!content.data) return null;
  const resolvedMedia = content.data.file?.mediaType ?? mediaType ?? '';
  const resolvedPath = content.data.file?.path ?? path;
  if (mode === 'read' && outputPreviewKind(resolvedMedia) === 'markdown') {
    return <Markdown text={content.data.content} staticContent />;
  }
  return (
    <CodeBlock
      code={content.data.content}
      maxHeight="50vh"
      copyable={false}
      json={resolvedMedia === 'application/json' || /\.json$/i.test(resolvedPath)}
    />
  );
}
