import type { KnowledgeAudioMetadata, KnowledgeDocument } from '@agentport/shared';
import { Download, FileText, Minus, Play, Plus, RotateCcw } from 'lucide-react';
import { type CSSProperties, useEffect, useMemo, useRef, useState } from 'react';

import { api } from '../../lib/api.js';
import { cn } from '../../lib/cn.js';
import { formatBytes } from '../../lib/format.js';
import { useKnowledgeOriginalBlob } from '../../lib/queries.js';
import { CodeBlock } from '../code-block.js';
import { LazyMarkdown as Markdown } from '../lazy-markdown.js';
import { BlobPdf } from '../media/blob-pdf.js';
import { EmptyState, ErrorState, LoadingState } from '../states.js';
import { Button, buttonVariants } from '../ui/button.js';
import * as T from '../ui/table.js';
import { docFileType, isAudioMimeType } from './knowledge-common.js';

type PreviewKind = 'pdf' | 'image' | 'audio' | 'csv' | 'markdown' | 'code' | 'fallback';

const CODE_EXT_LANG: Record<string, string> = {
  json: 'json',
  ts: 'typescript',
  tsx: 'tsx',
  js: 'javascript',
  jsx: 'jsx',
  py: 'python',
  sql: 'sql',
  yaml: 'yaml',
  yml: 'yaml',
  sh: 'bash',
  bash: 'bash',
  css: 'css',
  html: 'html',
  htm: 'html',
  xml: 'xml',
  txt: 'text',
  log: 'text',
};

const MAX_CSV_PREVIEW_ROWS = 500;
const MAX_TEXT_PREVIEW_BYTES = 2 * 1024 * 1024;

function extOf(name: string | null | undefined): string {
  if (!name) return '';
  const idx = name.lastIndexOf('.');
  return idx >= 0 ? name.slice(idx + 1).toLowerCase() : '';
}

function detectPreviewKind(mimeType: string, filename?: string | null): PreviewKind {
  const mime = (mimeType.split(';')[0] ?? '').trim().toLowerCase();
  const ext = extOf(filename);
  if (mime === 'application/pdf' || ext === 'pdf') return 'pdf';
  if (mime.startsWith('image/') || ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'].includes(ext)) return 'image';
  if (isAudioMimeType(mime) || mime.startsWith('audio/') || ['mp3', 'wav', 'm4a', 'flac', 'ogg'].includes(ext))
    return 'audio';
  if (mime === 'text/csv' || mime === 'text/tab-separated-values' || ext === 'csv' || ext === 'tsv') return 'csv';
  if (mime === 'text/markdown' || ext === 'md' || ext === 'mdx') return 'markdown';
  if (
    mime === 'application/json' ||
    mime === 'application/xml' ||
    mime === 'text/xml' ||
    mime === 'text/html' ||
    mime === 'text/plain' ||
    ext in CODE_EXT_LANG
  ) {
    return 'code';
  }
  return 'fallback';
}

export function defaultViewerTab(mimeType: string, filename?: string | null): 'preview' | 'markdown' {
  const mime = (mimeType.split(';')[0] ?? '').trim().toLowerCase();
  const ext = extOf(filename);
  if (
    mime === 'application/pdf' ||
    ext === 'pdf' ||
    mime.startsWith('image/') ||
    isAudioMimeType(mime) ||
    mime.startsWith('audio/') ||
    mime === 'text/csv' ||
    mime === 'text/tab-separated-values' ||
    mime.includes('spreadsheet') ||
    mime.includes('excel') ||
    ['png', 'jpg', 'jpeg', 'webp', 'gif', 'mp3', 'wav', 'm4a', 'flac', 'ogg', 'csv', 'tsv', 'xlsx', 'xls'].includes(ext)
  ) {
    return 'preview';
  }
  return 'markdown';
}

function formatAudioClock(ms: number, withHours: boolean): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return withHours ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

type CsvTable = {
  headers: Array<{ key: string; label: string }>;
  rows: Array<{ key: string; rowNum: number; cells: Array<{ key: string; value: string }> }>;
  truncated: boolean;
};

function parseDelimitedTable(text: string, delimiter: ',' | '\t'): CsvTable {
  const records: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  let truncated = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(cell);
      cell = '';
      if (row.some((c) => c.trim() !== '')) {
        records.push(row);
        if (records.length > MAX_CSV_PREVIEW_ROWS + 1) {
          truncated = true;
          break;
        }
      }
      row = [];
    } else {
      cell += ch;
    }
  }
  if (!truncated && (cell.length > 0 || row.length > 0)) {
    row.push(cell);
    if (row.some((c) => c.trim() !== '')) records.push(row);
  }
  if (!records.length) return { headers: [], rows: [], truncated: false };
  const rawHeaders = records[0] ?? [];
  const headers = rawHeaders.map((label, col) => ({ key: `col-${col}-${label}`, label }));
  const rows = records.slice(1, MAX_CSV_PREVIEW_ROWS + 1).map((cells, r) => ({
    key: `row-${r + 1}`,
    rowNum: r + 1,
    cells: headers.map((h, c) => ({ key: `${r + 1}:${h.key}`, value: cells[c] ?? '' })),
  }));
  return { headers, rows, truncated };
}

function useBlobObjectUrl(blob: Blob | undefined): string | null {
  const url = useMemo(() => (blob ? URL.createObjectURL(blob) : null), [blob]);
  useEffect(() => {
    if (!url) return;
    return () => URL.revokeObjectURL(url);
  }, [url]);
  return url;
}

function useBlobText(
  blob: Blob | undefined,
  enabled: boolean,
): { text: string | null; loading: boolean; error: string | null } {
  const tooLarge = Boolean(blob && enabled && blob.size > MAX_TEXT_PREVIEW_BYTES);
  const [state, setState] = useState<{ blob: Blob; text: string | null; error: string | null } | null>(null);
  useEffect(() => {
    if (!blob || !enabled || tooLarge) return;
    let cancelled = false;
    blob.text().then(
      (text) => {
        if (!cancelled) setState({ blob, text, error: null });
      },
      () => {
        if (!cancelled) setState({ blob, text: null, error: '文本读取失败，请下载原件查看。' });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [blob, enabled, tooLarge]);
  if (!blob || !enabled) return { text: null, loading: false, error: null };
  if (tooLarge) return { text: null, loading: false, error: '文件体积超过 2 MB，请下载原件或查看解析正文。' };
  if (state?.blob !== blob) return { text: null, loading: true, error: null };
  return { text: state.text, loading: false, error: state.error };
}

function ImageBlobPreview({ blob, title }: { blob: Blob; title: string }) {
  const url = useBlobObjectUrl(blob);
  const [zoom, setZoom] = useState(1);

  if (!url) return <LoadingState rows={3} />;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex items-center justify-between gap-2 rounded-item border border-line bg-sunken px-3 py-1.5">
        <span className="text-xs text-muted-foreground">滚轮或按钮缩放</span>
        <div className="flex items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="缩小"
            onClick={() => setZoom((z) => Math.max(0.25, Number((z - 0.25).toFixed(2))))}
          >
            <Minus aria-hidden="true" />
          </Button>
          <span className="w-12 text-center font-mono text-xs tabular-nums text-fg">{Math.round(zoom * 100)}%</span>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="放大"
            onClick={() => setZoom((z) => Math.min(4, Number((z + 0.25).toFixed(2))))}
          >
            <Plus aria-hidden="true" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="重置缩放"
            title="重置缩放"
            onClick={() => setZoom(1)}
          >
            <RotateCcw aria-hidden="true" />
          </Button>
        </div>
      </div>
      <div
        className="flex h-[calc(100dvh-16rem)] min-h-80 items-center justify-center overflow-auto rounded-card border border-line bg-sunken p-4"
        onWheel={(e) => {
          if (!e.ctrlKey && !e.metaKey) return;
          e.preventDefault();
          setZoom((z) => Math.min(4, Math.max(0.25, Number((z + (e.deltaY < 0 ? 0.15 : -0.15)).toFixed(2)))));
        }}
      >
        <img
          src={url}
          alt={title}
          className="max-h-full max-w-full origin-center object-contain transition-transform duration-150 ease-out-soft [transform:scale(var(--img-zoom))]"
          style={{ '--img-zoom': String(zoom) } as CSSProperties}
        />
      </div>
    </div>
  );
}

function AudioBlobPreview({
  blob,
  audioMeta,
  markdown,
}: {
  blob: Blob;
  audioMeta: KnowledgeAudioMetadata | null;
  markdown: string | undefined;
}) {
  const url = useBlobObjectUrl(blob);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [currentMs, setCurrentMs] = useState(-1);

  const segments = useMemo(() => {
    if (!audioMeta?.segments.length) return [];
    const src = markdown ?? '';
    return audioMeta.segments.map((seg, idx) => ({
      key: `${seg.timeFromMs}-${seg.timeToMs}-${idx}`,
      timeFromMs: seg.timeFromMs,
      timeToMs: seg.timeToMs,
      text: src.slice(seg.startOffset, seg.endOffset).trim(),
    }));
  }, [audioMeta, markdown]);

  const withHours = (audioMeta?.durationMs ?? 0) >= 3_600_000 || segments.some((s) => s.timeToMs >= 3_600_000);

  if (!url) return <LoadingState rows={3} />;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="rounded-card border border-line bg-sunken p-3">
        <audio
          ref={audioRef}
          controls
          src={url}
          className="w-full"
          onTimeUpdate={(e) => setCurrentMs(Math.round(e.currentTarget.currentTime * 1000))}
        >
          <track kind="captions" />
        </audio>
      </div>
      {segments.length > 0 ? (
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>转写时码（点击跳转播放）</span>
            <span className="tabular-nums">{segments.length} 段</span>
          </div>
          <ul className="divide-y divide-line overflow-hidden rounded-card border border-line bg-surface">
            {segments.map((seg) => {
              const active = currentMs >= seg.timeFromMs && currentMs <= seg.timeToMs;
              return (
                <li key={seg.key}>
                  <button
                    type="button"
                    onClick={() => {
                      const el = audioRef.current;
                      if (!el) return;
                      el.currentTime = seg.timeFromMs / 1000;
                      setCurrentMs(seg.timeFromMs);
                      void el.play().catch(() => undefined);
                    }}
                    className={cn(
                      'flex w-full items-start gap-3 px-3 py-2.5 text-left text-sm transition-colors duration-150 ease-out-soft outline-none focus-visible:ring-2 focus-visible:ring-ring',
                      active ? 'bg-selected text-fg' : 'text-fg hover:bg-hover',
                    )}
                  >
                    <span className="mt-0.5 inline-flex shrink-0 items-center gap-1 rounded-tag bg-chip px-1.5 py-0.5 font-mono text-2xs tabular-nums text-muted-foreground">
                      <Play className="size-2.5" aria-hidden="true" />
                      {formatAudioClock(seg.timeFromMs, withHours)}
                    </span>
                    <span className="min-w-0 flex-1 whitespace-pre-wrap break-words leading-relaxed">
                      {seg.text || '（无文本）'}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">该音频暂无逐段时码，可切换到「解析正文」查看完整转写文本。</p>
      )}
    </div>
  );
}

function CsvBlobPreview({ blob, isTsv }: { blob: Blob; isTsv: boolean }) {
  const { text, loading, error } = useBlobText(blob, true);
  const parsed = useMemo(() => (text !== null ? parseDelimitedTable(text, isTsv ? '\t' : ',') : null), [text, isTsv]);

  if (loading) return <LoadingState rows={4} />;
  if (error) return <p className="text-sm text-muted-foreground">{error}</p>;
  if (!parsed || !parsed.headers.length) {
    return <EmptyState variant="idle" scale="inline" icon={<FileText aria-hidden="true" />} title="表格内容为空" />;
  }

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex items-center justify-between text-xs text-muted-foreground">
        <span className="tabular-nums">
          {parsed.headers.length} 列 · {parsed.rows.length} 行{parsed.truncated ? '（仅预览前 500 行）' : ''}
        </span>
      </div>
      <div className="max-h-[calc(100dvh-16rem)] overflow-auto rounded-card border border-line">
        <T.Table aria-label="表格原件预览">
          <T.TableHeader>
            <T.TableRow>
              <T.TableHead className="w-10 text-right font-mono text-2xs">#</T.TableHead>
              {parsed.headers.map((h) => (
                <T.TableHead key={h.key} className="whitespace-nowrap">
                  {h.label || h.key}
                </T.TableHead>
              ))}
            </T.TableRow>
          </T.TableHeader>
          <T.TableBody>
            {parsed.rows.map((row) => (
              <T.TableRow key={row.key}>
                <T.TableCell className="text-right font-mono text-2xs tabular-nums text-muted-foreground">
                  {row.rowNum}
                </T.TableCell>
                {row.cells.map((cell) => (
                  <T.TableCell key={cell.key} className="max-w-72 truncate" title={cell.value}>
                    {cell.value}
                  </T.TableCell>
                ))}
              </T.TableRow>
            ))}
          </T.TableBody>
        </T.Table>
      </div>
    </div>
  );
}

function TextOrCodePreview({
  blob,
  kind,
  filename,
  mimeType,
}: {
  blob: Blob;
  kind: 'markdown' | 'code';
  filename?: string | null;
  mimeType: string;
}) {
  const { text, loading, error } = useBlobText(blob, true);
  const formatted = useMemo(() => {
    if (text === null) return null;
    const ext = extOf(filename);
    if (mimeType.includes('json') || ext === 'json') {
      try {
        return JSON.stringify(JSON.parse(text), null, 2);
      } catch {
        return text;
      }
    }
    return text;
  }, [text, filename, mimeType]);

  if (loading) return <LoadingState rows={4} />;
  if (error) return <p className="text-sm text-muted-foreground">{error}</p>;
  if (formatted === null) return null;
  if (kind === 'markdown') return <Markdown text={formatted} />;
  const ext = extOf(filename);
  const isJson = mimeType.includes('json') || ext === 'json';
  return <CodeBlock code={formatted} json={isJson} lineNumbers maxHeight="calc(100dvh - 15rem)" copyable />;
}

export function DocumentPreview({
  versionId,
  document,
  mimeType,
  originalFilename,
  sizeBytes,
  audioMeta,
  markdown,
  onSwitchToMarkdown,
}: {
  versionId: string;
  document: KnowledgeDocument;
  mimeType: string;
  originalFilename?: string | null | undefined;
  sizeBytes?: number | undefined;
  audioMeta?: KnowledgeAudioMetadata | null | undefined;
  markdown?: string | undefined;
  onSwitchToMarkdown: () => void;
}) {
  const filename = originalFilename ?? document.sourcePath ?? document.title;
  const kind = detectPreviewKind(mimeType, filename);
  const needBlob = kind !== 'fallback';
  const orig = useKnowledgeOriginalBlob(versionId, needBlob);
  const fileMeta = docFileType({ ...document, mimeType, sourcePath: filename });
  const Icon = fileMeta.icon;

  if (kind === 'fallback') {
    return (
      <div className="flex flex-col items-center justify-center gap-4 rounded-card border border-line bg-sunken/50 px-6 py-12 text-center">
        <div className="flex size-12 items-center justify-center rounded-card border border-line bg-surface text-fg">
          <Icon className="size-6" aria-hidden="true" />
        </div>
        <div className="flex max-w-md flex-col gap-1">
          <p className="text-sm font-medium text-fg break-all">{filename}</p>
          <p className="text-xs text-muted-foreground">
            {fileMeta.label} · {formatBytes(sizeBytes ?? document.sizeBytes)} · {mimeType}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            该格式暂不支持浏览器内直接渲染原件，可下载原件或查看解析后的结构化正文。
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Button type="button" onClick={onSwitchToMarkdown}>
            查看解析正文
          </Button>
          <a href={api.knowledgeOriginalUrl(versionId)} download className={buttonVariants({ variant: 'outline' })}>
            <Download data-icon="inline-start" aria-hidden="true" />
            下载原件
          </a>
        </div>
      </div>
    );
  }

  if (orig.isPending) return <LoadingState rows={4} />;
  if (orig.isError) {
    return <ErrorState error={orig.error} title="原件没有加载出来" onRetry={() => void orig.refetch()} />;
  }

  if (kind === 'pdf') {
    return (
      <BlobPdf
        blob={orig.data}
        title={document.title}
        className="h-[calc(100dvh-13rem)] min-h-96 w-full rounded-card border border-line"
      />
    );
  }
  if (kind === 'image') return <ImageBlobPreview blob={orig.data} title={document.title} />;
  if (kind === 'audio') return <AudioBlobPreview blob={orig.data} audioMeta={audioMeta ?? null} markdown={markdown} />;
  if (kind === 'csv') {
    const isTsv = mimeType.includes('tab-separated') || extOf(filename) === 'tsv';
    return <CsvBlobPreview blob={orig.data} isTsv={isTsv} />;
  }
  return <TextOrCodePreview blob={orig.data} kind={kind} filename={filename} mimeType={mimeType} />;
}
