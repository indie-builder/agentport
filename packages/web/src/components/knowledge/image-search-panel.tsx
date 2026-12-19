import {
  type KnowledgeBase,
  type KnowledgeImageSearchResult,
  knowledgeImageSearchResultSchema,
} from '@agentport/shared';
import { useMutation } from '@tanstack/react-query';
import { ArrowUpRight, ImagePlus, Search, X } from 'lucide-react';
import { type DragEvent, type ReactNode, useEffect, useMemo, useRef, useState } from 'react';

import type { KnowledgeSearchDiagnostics, KnowledgeSearchHit } from '../../lib/api.js';
import { cn } from '../../lib/cn.js';
import { guardedOpenChange, useDialogClose } from '../../lib/dialog-guard.js';
import { formatBytes } from '../../lib/format.js';
import { authenticatedFetch, responseApiError } from '../../lib/orpc.js';
import { toastError } from '../../lib/toast.js';
import { DialogShell } from '../dialog-shell.js';
import { PageNote } from '../page.js';
import { EmptyState, ErrorState, LoadingState } from '../states.js';
import { StatusBadge } from '../status-badge.js';
import { Button } from '../ui/button.js';
import { Card, CardContent } from '../ui/card.js';
import { Dialog } from '../ui/dialog.js';
import { createFileInputController, FileInput } from '../ui/file-input.js';
import * as T from '../ui/table.js';
import { Disclosure, keyedEntries, locatorLabel } from './knowledge-common.js';

const DIAG_COLS = ['关键词', '向量', 'RRF', '重排'] as const;

export function HighlightedText({ text, query }: { text: string; query?: string | undefined }): ReactNode {
  const terms = useMemo(() => {
    const t = query?.trim();
    if (!t) return [];
    const raw = t
      .split(/[\s,，。；;、?!？！:：()（）[\]【】]+/)
      .map((x) => x.trim())
      .filter((x) => x.length >= 2 || /[\u4e00-\u9fff]/.test(x));
    return [...new Set(raw.length ? raw : [t])].sort((a, b) => b.length - a.length).slice(0, 12);
  }, [query]);
  if (!terms.length || !text) return text;
  const escaped = terms.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const parts = text.split(new RegExp(`(${escaped})`, 'gi'));
  if (parts.length <= 1) return text;
  return keyedEntries(parts, 'hl').map((e, i) =>
    i % 2 === 1 ? (
      <mark key={e.key} className="rounded-sm bg-warning-soft px-0.5 text-fg">
        {e.line}
      </mark>
    ) : (
      e.line
    ),
  );
}

export function HitFaqBlock({
  faq,
  query,
  full,
}: {
  faq: NonNullable<KnowledgeSearchHit['faq']>;
  query?: string | undefined;
  full?: boolean;
}) {
  return (
    <div
      className={cn(
        'flex flex-col gap-1 rounded-item text-xs',
        full ? 'border border-line p-3' : 'bg-sunken/60 px-2.5 py-2',
      )}
    >
      <span className={full ? 'font-medium text-fg' : 'text-muted-foreground'}>
        {faq.questionKind === 'similar' ? '相似问' : '标准问'}：
        <HighlightedText text={faq.matchedQuestion} query={query} />
      </span>
      {full && (
        <span className="text-muted-foreground">
          {faq.answerStrategy === 'random' ? '随机答案 · 本次 1 条' : `全部答案 · ${faq.answers.length} 条`}
          {faq.isRecommended ? ' · 推荐' : ''}
        </span>
      )}
      <ol className="flex list-decimal flex-col gap-0.5 pl-4 text-fg">
        {keyedEntries(faq.answers, full ? 'pa' : 'a').map((e) => (
          <li key={e.key} className={full ? undefined : 'line-clamp-2'}>
            {e.line}
          </li>
        ))}
      </ol>
    </div>
  );
}

export function ScoreDetails({ hit }: { hit: KnowledgeSearchHit }) {
  const s = hit.scores;
  if (!s) return null;
  const rows: ReadonlyArray<[string, string]> = [
    ['关键词', s.keyword?.toFixed(3) ?? '—'],
    ['向量', s.vector?.toFixed(3) ?? '—'],
    ['RRF', s.rrf.toFixed(4)],
    ['重排', s.rerank?.toFixed(3) ?? '—'],
  ];
  return (
    <dl className="mt-1.5 grid grid-cols-2 gap-x-4 gap-y-1 text-2xs text-muted-foreground sm:grid-cols-4">
      {rows.map(([k, v]) => (
        <div key={k} className="flex items-center justify-between gap-1.5 sm:justify-start">
          <dt>{k}</dt>
          <dd className="font-mono tabular-nums text-fg">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

export function SearchDiagnosticsDisclosure({ diagnostics: d }: { diagnostics: KnowledgeSearchDiagnostics }) {
  const rerankLabel = d.rerank === 'applied' ? '已应用' : d.rerank === 'unavailable' ? '不可用' : '关闭';
  return (
    <Disclosure
      label={`诊断 · ${d.elapsedMs} ms · 返回 ${d.returned} / 融合 ${d.fused}`}
      className="rounded-item border border-line px-3 py-2"
    >
      <div className="mt-2 flex flex-col gap-2">
        <dl className="flex flex-wrap gap-x-4 gap-y-1 text-2xs text-muted-foreground">
          {(
            [
              ['关键词路径', d.paths.keyword, true],
              ['向量路径', d.paths.vector, true],
              ['图片向量路径', d.paths.imageVector, true],
              ['重排', rerankLabel, false],
            ] as const
          ).map(([k, v, m]) => (
            <div key={k} className="flex gap-1">
              <dt>{k}</dt>
              <dd className={m ? 'font-mono' : undefined}>{v}</dd>
            </div>
          ))}
        </dl>
        {d.candidates.length > 0 && (
          <div className="max-h-64 overflow-y-auto">
            <T.Table aria-label="检索诊断候选" size="xs">
              <T.TableHeader>
                <T.TableRow>
                  <T.TableHead scope="col" className="h-auto px-0 py-1 pr-2 text-2xs font-normal">
                    候选
                  </T.TableHead>
                  {DIAG_COLS.map((h, i) => (
                    <T.TableHead
                      key={h}
                      scope="col"
                      className={`h-auto px-0 py-1 ${i < 3 ? 'pr-2 ' : ''}text-right text-2xs font-normal`}
                    >
                      {h}
                    </T.TableHead>
                  ))}
                </T.TableRow>
              </T.TableHeader>
              <T.TableBody>
                {d.candidates.map((c) => {
                  const vals = [
                    c.scores.keyword?.toFixed(3) ?? '—',
                    c.scores.vector?.toFixed(3) ?? '—',
                    c.scores.rrf.toFixed(4),
                    c.scores.rerank?.toFixed(3) ?? '—',
                  ];
                  return (
                    <T.TableRow key={c.chunkId} hover="none">
                      <T.TableCell className="max-w-0 truncate px-0 py-1 pr-2 font-mono">{c.chunkId}</T.TableCell>
                      {DIAG_COLS.map((h, i) => (
                        <T.TableCell
                          key={h}
                          className={`px-0 py-1 ${i < 3 ? 'pr-2 ' : ''}text-right font-mono tabular-nums`}
                        >
                          {vals[i]}
                        </T.TableCell>
                      ))}
                    </T.TableRow>
                  );
                })}
              </T.TableBody>
            </T.Table>
          </div>
        )}
      </div>
    </Disclosure>
  );
}

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

async function searchByImage(baseId: string, file: File): Promise<KnowledgeImageSearchResult> {
  const form = new FormData();
  form.append('file', file);
  const res = await authenticatedFetch(`/api/knowledge/bases/${encodeURIComponent(baseId)}/image-search`, {
    method: 'POST',
    body: form,
  });
  if (!res.ok) throw await responseApiError(res);
  const raw: unknown = await res.json();
  return knowledgeImageSearchResultSchema.parse(raw);
}

export function ImageSearchPanel({
  baseId,
  base,
  canExecute,
  onOpenDocument,
}: {
  baseId: string;
  base?: KnowledgeBase | undefined;
  canExecute: boolean;
  onOpenDocument?: ((documentId: string) => void) | undefined;
}) {
  const [fileCtrl] = useState(createFileInputController);
  const [selected, setSelected] = useState<{ file: File; previewUrl: string } | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const dragDepthRef = useRef(0);

  const imageVectorEnabled = base ? base.settings.imageProcessing.imageVectorEnabled : true;
  const selectedFile = selected?.file ?? null;
  const previewUrl = selected?.previewUrl ?? null;

  useEffect(() => {
    const url = selected?.previewUrl;
    if (!url) return;
    return () => URL.revokeObjectURL(url);
  }, [selected?.previewUrl]);

  const search = useMutation({
    mutationFn: (file: File) => searchByImage(baseId, file),
    onError: toastError,
  });

  if (!canExecute) {
    return (
      <EmptyState
        variant="permission"
        scale="section"
        title="没有检索权限"
        description="以图搜图需要 knowledge.execute 权限。"
      />
    );
  }

  const pickFile = (file: File | undefined) => {
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      setFileError('请选择图片文件（PNG、JPEG、WebP 等）');
      return;
    }
    if (file.size > MAX_IMAGE_BYTES) {
      setFileError('图片大小不能超过 10 MiB');
      return;
    }
    setFileError(null);
    setSelected({ file, previewUrl: URL.createObjectURL(file) });
    search.mutate(file);
  };

  const clearSelection = () => {
    setSelected(null);
    setFileError(null);
    search.reset();
  };

  const handleDragEnter = (e: DragEvent<HTMLDivElement>) => {
    if (!Array.from(e.dataTransfer.types).includes('Files')) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setDragging(true);
  };
  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!Array.from(e.dataTransfer.types).includes('Files')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  };
  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (!Array.from(e.dataTransfer.types).includes('Files')) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragging(false);
  };
  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    if (!Array.from(e.dataTransfer.types).includes('Files')) return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setDragging(false);
    pickFile(e.dataTransfer.files[0]);
  };

  const result = search.data;

  return (
    <div
      className="flex min-w-0 flex-col gap-4"
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {!imageVectorEnabled && (
        <PageNote
          title="当前知识库未开启图片向量索引"
          description="请先在知识库「设置 → 图片处理」中开启图片处理与图片向量（需绑定支持图片输入的向量模型），重新索引含图片文档后再使用以图搜图。"
        />
      )}

      <div
        className={
          dragging
            ? 'flex flex-wrap items-center gap-4 rounded-card border-2 border-dashed border-line-strong bg-sunken p-4'
            : 'flex flex-wrap items-center gap-4 rounded-card border border-dashed border-line-strong bg-surface p-4'
        }
      >
        {previewUrl && selectedFile ? (
          <>
            <img
              src={previewUrl}
              alt={selectedFile.name}
              className="size-20 shrink-0 rounded-item border border-line bg-sunken object-contain"
            />
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <span className="truncate text-sm font-medium text-fg" title={selectedFile.name}>
                {selectedFile.name}
              </span>
              <span className="font-mono text-xs tabular-nums text-muted-foreground">
                {formatBytes(selectedFile.size)}
              </span>
              <div className="mt-1 flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  disabled={search.isPending}
                  aria-busy={search.isPending}
                  onClick={() => search.mutate(selectedFile)}
                >
                  <Search data-icon="inline-start" aria-hidden="true" />
                  {search.isPending ? '检索中…' : '重新检索'}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={search.isPending}
                  onClick={() => fileCtrl.open()}
                >
                  更换图片
                </Button>
                <Button type="button" variant="ghost" size="sm" disabled={search.isPending} onClick={clearSelection}>
                  <X data-icon="inline-start" aria-hidden="true" />
                  清除
                </Button>
              </div>
            </div>
          </>
        ) : (
          <div className="flex w-full flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-3">
              <div className="flex size-10 shrink-0 items-center justify-center rounded-item border border-line bg-sunken text-muted-foreground">
                <ImagePlus className="size-5" aria-hidden="true" />
              </div>
              <div className="flex min-w-0 flex-col gap-0.5">
                <span className="text-sm font-medium text-fg">上传或拖拽图片进行以图搜图</span>
                <span className="text-xs text-muted-foreground">
                  支持 PNG、JPEG、WebP 等常见图片格式，单张不超过 10 MiB
                </span>
              </div>
            </div>
            <Button type="button" onClick={() => fileCtrl.open()}>
              <ImagePlus data-icon="inline-start" aria-hidden="true" />
              选择图片
            </Button>
          </div>
        )}
        <FileInput
          controller={fileCtrl}
          accept="image/*"
          aria-label="选择用于以图搜图的图片"
          className="contents"
          onValueChange={(files, details) => {
            details.cancel();
            pickFile(files[0]);
          }}
        />
      </div>

      {fileError && (
        <p role="alert" className="text-xs text-danger">
          {fileError}
        </p>
      )}

      {search.isPending ? (
        <LoadingState rows={3} />
      ) : search.isError ? (
        <ErrorState
          title="以图搜图失败"
          error={search.error}
          {...(selectedFile ? { onRetry: () => search.mutate(selectedFile) } : {})}
        />
      ) : result ? (
        <div className="flex min-w-0 flex-col gap-3">
          {result.warnings.length > 0 && <PageNote title="检索提示" description={result.warnings.join('；')} />}
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>共匹配 {result.hits.length} 条视觉相似结果</span>
            <span className="font-mono tabular-nums">耗时 {Math.round(result.latencyMs)} ms</span>
          </div>
          {result.hits.length === 0 ? (
            <EmptyState
              variant="filter"
              scale="section"
              title="没有找到视觉相似的图片"
              description={
                imageVectorEnabled
                  ? '可以换一张更清晰的图片重试，或确认目标文档已完成图片向量索引。'
                  : '当前知识库尚未开启图片向量索引，开启并重新索引文档后即可召回相似图片。'
              }
            />
          ) : (
            <ul className="grid gap-3 pt-2 sm:grid-cols-2">
              {result.hits.map((hit, idx) => {
                const loc = locatorLabel(hit.locator);
                return (
                  <li key={`${hit.chunkId}:${hit.assetKey}`}>
                    <Card size="sm" hover="shadow" className="h-full">
                      <CardContent className="flex flex-col gap-2">
                        <div className="flex min-w-0 items-start justify-between gap-2">
                          <div className="flex min-w-0 flex-col gap-0.5">
                            <div className="flex min-w-0 items-center gap-1.5">
                              <span className="font-mono text-2xs text-muted-foreground">#{idx + 1}</span>
                              <span className="min-w-0 truncate text-sm font-medium text-fg" title={hit.documentTitle}>
                                {hit.documentTitle}
                              </span>
                            </div>
                            <span className="truncate font-mono text-2xs text-muted-foreground">
                              {loc ? `${loc} · ${hit.assetKey}` : hit.assetKey}
                            </span>
                          </div>
                          <StatusBadge tone="mono" className="shrink-0">
                            <span className="tabular-nums">相似度 {(hit.score * 100).toFixed(1)}%</span>
                          </StatusBadge>
                        </div>
                        {hit.caption && (
                          <div className="flex flex-col gap-0.5">
                            <span className="text-2xs font-medium text-muted-foreground">图片描述</span>
                            <p className="line-clamp-2 text-xs text-fg">{hit.caption}</p>
                          </div>
                        )}
                        {hit.ocrText && (
                          <div className="flex flex-col gap-0.5">
                            <span className="text-2xs font-medium text-muted-foreground">OCR 摘录</span>
                            <p className="line-clamp-3 text-xs text-muted-foreground">{hit.ocrText}</p>
                          </div>
                        )}
                        {onOpenDocument && (
                          <div className="mt-auto flex justify-end pt-1">
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => onOpenDocument(hit.documentId)}
                            >
                              查看所属文档
                              <ArrowUpRight data-icon="inline-end" aria-hidden="true" />
                            </Button>
                          </div>
                        )}
                      </CardContent>
                    </Card>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      ) : null}
    </div>
  );
}

export function ImageSearchDialog({
  baseId,
  base,
  canExecute,
  finalFocus,
  onOpenDocument,
  onClose,
}: {
  baseId: string;
  base?: KnowledgeBase | undefined;
  canExecute: boolean;
  finalFocus?: (() => HTMLElement | null) | undefined;
  onOpenDocument?: ((documentId: string) => void) | undefined;
  onClose: () => void;
}) {
  const dialog = useDialogClose(onClose);
  return (
    <Dialog
      open={dialog.open}
      onOpenChangeComplete={dialog.onOpenChangeComplete}
      onOpenChange={guardedOpenChange(false, dialog.close)}
    >
      <DialogShell
        title="以图搜图"
        description="上传参考图片，在当前知识库中按视觉向量检索相似图文证据。"
        className="max-w-3xl sm:max-w-3xl"
        {...(finalFocus ? { finalFocus } : {})}
      >
        <ImageSearchPanel
          baseId={baseId}
          base={base}
          canExecute={canExecute}
          onOpenDocument={
            onOpenDocument
              ? (docId) =>
                  dialog.finish(() => {
                    onClose();
                    onOpenDocument(docId);
                  })
              : undefined
          }
        />
      </DialogShell>
    </Dialog>
  );
}
