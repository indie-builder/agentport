import type { KnowledgeImageAsset } from '@agentport/contract/knowledge';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Minus,
  PanelRightClose,
  PanelRightOpen,
  Pencil,
  Plus,
  RotateCw,
  X,
} from 'lucide-react';
import { type CSSProperties, useEffect, useEffectEvent, useRef, useState } from 'react';

import { cn } from '../../lib/cn.js';
import { guardedOpenChange, useDialogClose } from '../../lib/dialog-guard.js';
import { formatRelative } from '../../lib/format.js';
import { rpc } from '../../lib/orpc.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { Button } from '../ui/button.js';
import { Dialog, DialogContent, DialogTitle } from '../ui/dialog.js';
import { Field, FieldLabel } from '../ui/field.js';
import { Textarea } from '../ui/textarea.js';
import { KnowledgeImage } from './knowledge-citations.js';

const imgPage = (a: KnowledgeImageAsset) => (a.page === null ? '' : `第 ${a.page} 页`);
const imgAlt = (a: KnowledgeImageAsset) =>
  a.caption || `${a.documentTitle}${a.page === null ? '' : ` 第 ${a.page} 页`} · ${a.name}`;
const assetKey = (a: KnowledgeImageAsset) => `${a.versionId}:${a.name}`;

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

export function ImageEvidenceDialog({
  baseId,
  asset,
  items,
  canManage,
  initialEditing = false,
  finalFocus,
  onClose,
  onUpdated,
  onSelectAsset,
  onOpenDocument,
}: {
  baseId: string;
  asset: KnowledgeImageAsset;
  items?: readonly KnowledgeImageAsset[] | undefined;
  canManage: boolean;
  initialEditing?: boolean;
  finalFocus: () => HTMLElement | null;
  onClose: () => void;
  onUpdated?: (next: KnowledgeImageAsset) => void;
  onSelectAsset?: ((next: KnowledgeImageAsset) => void) | undefined;
  onOpenDocument?: ((documentId: string) => void) | undefined;
}) {
  const queryClient = useQueryClient();
  const dialog = useDialogClose(onClose);
  const gallery = items && items.length > 0 ? items : [asset];
  const [currentKey, setCurrentKey] = useState(() => assetKey(asset));
  const [overrides, setOverrides] = useState<Map<string, KnowledgeImageAsset>>(() => new Map());

  const resolvedGallery = gallery.map((item) => overrides.get(assetKey(item)) ?? item);
  const curIdx = Math.max(
    0,
    resolvedGallery.findIndex((item) => assetKey(item) === currentKey),
  );
  const current = resolvedGallery[curIdx] ?? overrides.get(assetKey(asset)) ?? asset;
  const currentId = assetKey(current);

  const [zoom, setZoom] = useState(1);
  const [rotation, setRotation] = useState(0);
  const [panelOpen, setPanelOpen] = useState(true);
  const [editing, setEditing] = useState(initialEditing && canManage);
  const [caption, setCaption] = useState(current.caption ?? '');
  const [ocrText, setOcrText] = useState(current.ocrText ?? '');
  const [savedAtKey, setSavedAtKey] = useState<string | null>(null);
  const activeThumbRef = useRef<HTMLButtonElement | null>(null);

  const switchTo = (index: number) => {
    const clamped = ((index % resolvedGallery.length) + resolvedGallery.length) % resolvedGallery.length;
    const target = resolvedGallery[clamped];
    if (!target) return;
    setCurrentKey(assetKey(target));
    setZoom(1);
    setRotation(0);
    setEditing(false);
    setCaption(target.caption ?? '');
    setOcrText(target.ocrText ?? '');
    setSavedAtKey(null);
    onSelectAsset?.(target);
  };

  useEffect(() => {
    activeThumbRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
  }, [currentId]);

  const onKeyDown = useEffectEvent((e: KeyboardEvent) => {
    if (isTypingTarget(e.target)) return;
    if (e.key === 'ArrowLeft' && resolvedGallery.length > 1) {
      e.preventDefault();
      switchTo(curIdx - 1);
    } else if (e.key === 'ArrowRight' && resolvedGallery.length > 1) {
      e.preventDefault();
      switchTo(curIdx + 1);
    } else if (e.key === '+' || e.key === '=') {
      e.preventDefault();
      setZoom((z) => Math.min(4, Number((z + 0.25).toFixed(2))));
    } else if (e.key === '-') {
      e.preventDefault();
      setZoom((z) => Math.max(0.25, Number((z - 0.25).toFixed(2))));
    } else if (e.key === '0') {
      e.preventDefault();
      setZoom(1);
      setRotation(0);
    } else if (e.key === 'r' || e.key === 'R') {
      e.preventDefault();
      setRotation((r) => (r + 90) % 360);
    }
  });

  useEffect(() => {
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const updateEvidence = useMutation({
    mutationFn: () =>
      rpc.knowledge.bases.updateImageEvidence({
        params: { baseId, assetKey: current.name },
        body: { caption, ocrText, documentId: current.documentId },
      }),
    onSuccess: () => {
      const next: KnowledgeImageAsset = {
        ...current,
        caption: caption.trim() ? caption : null,
        ocrText: ocrText.trim() ? ocrText : null,
      };
      setOverrides((prev) => {
        const map = new Map(prev);
        map.set(assetKey(next), next);
        return map;
      });
      onUpdated?.(next);
      void queryClient.invalidateQueries({ queryKey: ['knowledge', 'images', baseId] });
      void queryClient.invalidateQueries({ queryKey: ['knowledge', 'chunks', current.documentId] });
      setEditing(false);
      setSavedAtKey(assetKey(next));
      toastSuccess('图片标注已保存并重新索引');
    },
    onError: toastError,
  });

  return (
    <Dialog
      open={dialog.open}
      onOpenChange={guardedOpenChange(updateEvidence.isPending, dialog.close)}
      onOpenChangeComplete={dialog.onOpenChangeComplete}
    >
      <DialogContent
        showCloseButton={false}
        finalFocus={finalFocus}
        className="flex h-[90vh] max-h-[90vh] w-[95vw] max-w-[95vw] flex-col gap-0 overflow-hidden p-0 sm:max-w-[95vw]"
      >
        {/* Top Lightbox Controls */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-line bg-surface px-4 py-2.5">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            {resolvedGallery.length > 1 && (
              <span className="shrink-0 rounded-tag bg-chip px-2 py-0.5 font-mono text-xs tabular-nums text-fg">
                {curIdx + 1} / {resolvedGallery.length}
              </span>
            )}
            <DialogTitle className="min-w-0" title={current.documentTitle}>
              <span className="block truncate">{current.documentTitle}</span>
            </DialogTitle>
            {current.page !== null && (
              <span className="shrink-0 rounded-tag bg-sunken px-1.5 py-0.5 text-2xs text-muted-foreground">
                {imgPage(current)}
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="缩小 (-)"
              title="缩小 (-)"
              onClick={() => setZoom((z) => Math.max(0.25, Number((z - 0.25).toFixed(2))))}
            >
              <Minus aria-hidden="true" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label="重置缩放 (0)"
              title="点击重置缩放与旋转 (0)"
              onClick={() => {
                setZoom(1);
                setRotation(0);
              }}
            >
              <span className="min-w-10 text-center font-mono text-xs tabular-nums">{Math.round(zoom * 100)}%</span>
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="放大 (+)"
              title="放大 (+)"
              onClick={() => setZoom((z) => Math.min(4, Number((z + 0.25).toFixed(2))))}
            >
              <Plus aria-hidden="true" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="旋转 90 度 (R)"
              title="顺时针旋转 90° (R)"
              onClick={() => setRotation((r) => (r + 90) % 360)}
            >
              <RotateCw aria-hidden="true" />
            </Button>
            <span className="mx-1 h-4 w-px bg-line" aria-hidden="true" />
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={panelOpen ? '收起详情面板' : '展开详情面板'}
              title={panelOpen ? '收起详情面板' : '展开详情面板'}
              onClick={() => setPanelOpen((o) => !o)}
            >
              {panelOpen ? <PanelRightClose aria-hidden="true" /> : <PanelRightOpen aria-hidden="true" />}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="关闭灯箱"
              disabled={updateEvidence.isPending}
              onClick={dialog.close}
            >
              <X aria-hidden="true" />
            </Button>
          </div>
        </div>

        {/* Main Canvas + Collapsible Side Panel */}
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <div
            className="relative flex min-w-0 flex-1 items-center justify-center overflow-hidden bg-sunken p-6 select-none"
            onWheel={(e) => {
              e.preventDefault();
              setZoom((z) => Math.min(4, Math.max(0.25, Number((z + (e.deltaY < 0 ? 0.15 : -0.15)).toFixed(2)))));
            }}
          >
            {resolvedGallery.length > 1 && (
              <div className="absolute top-1/2 left-4 z-10 -translate-y-1/2 rounded-item shadow-overlay">
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  aria-label="上一张图片 (←)"
                  title="上一张 (←)"
                  onClick={() => switchTo(curIdx - 1)}
                >
                  <ChevronLeft aria-hidden="true" />
                </Button>
              </div>
            )}

            <div
              className="flex max-h-full max-w-full items-center justify-center transition-transform duration-150 ease-out-soft [transform:scale(var(--lb-zoom))_rotate(var(--lb-rot))]"
              style={
                {
                  '--lb-zoom': String(zoom),
                  '--lb-rot': `${rotation}deg`,
                } as CSSProperties
              }
            >
              <KnowledgeImage
                key={currentId}
                versionId={current.versionId}
                name={current.name}
                alt={imgAlt(current)}
                className="max-h-[calc(90vh-11rem)] max-w-full rounded-item object-contain"
              />
            </div>

            {resolvedGallery.length > 1 && (
              <div className="absolute top-1/2 right-4 z-10 -translate-y-1/2 rounded-item shadow-overlay">
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  aria-label="下一张图片 (→)"
                  title="下一张 (→)"
                  onClick={() => switchTo(curIdx + 1)}
                >
                  <ChevronRight aria-hidden="true" />
                </Button>
              </div>
            )}
          </div>

          {panelOpen && (
            <aside
              aria-label="图片详情与标注"
              className="flex w-80 shrink-0 flex-col gap-4 overflow-y-auto border-l border-line bg-surface p-4 xl:w-96"
            >
              <div className="flex flex-col gap-2 border-b border-line pb-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-fg">来源文档</span>
                  {onOpenDocument && (
                    <Button
                      type="button"
                      variant="link"
                      size="xs"
                      onClick={() =>
                        dialog.finish(() => {
                          onClose();
                          onOpenDocument(current.documentId);
                        })
                      }
                    >
                      查看文档
                      <ExternalLink data-icon="inline-end" aria-hidden="true" />
                    </Button>
                  )}
                </div>
                <p className="break-words text-sm text-fg">{current.documentTitle}</p>
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-2xs text-muted-foreground">
                  {current.page !== null && <span>{imgPage(current)}</span>}
                  <span className="truncate" title={current.name}>
                    {current.name}
                  </span>
                  <span>{current.mimeType}</span>
                  <span>{formatRelative(current.createdAt)}</span>
                </div>
              </div>

              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-medium text-fg">图片描述与 OCR</span>
                  {savedAtKey === currentId && !editing && (
                    <span className="inline-flex items-center gap-1 text-2xs text-success">
                      <Check className="size-3" aria-hidden="true" />
                      已保存
                    </span>
                  )}
                </div>
                {canManage && !editing && (
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    onClick={() => {
                      setCaption(current.caption ?? '');
                      setOcrText(current.ocrText ?? '');
                      setEditing(true);
                    }}
                  >
                    <Pencil data-icon="inline-start" aria-hidden="true" />
                    编辑标注
                  </Button>
                )}
              </div>

              {editing ? (
                <div className="flex flex-col gap-3">
                  <Field className="gap-1.5">
                    <FieldLabel htmlFor="img-evidence-caption">图片描述（Caption）</FieldLabel>
                    <Textarea
                      id="img-evidence-caption"
                      value={caption}
                      rows={4}
                      maxLength={20000}
                      disabled={updateEvidence.isPending}
                      placeholder="补充或修正图片语义描述…"
                      onChange={(e) => setCaption(e.target.value)}
                    />
                  </Field>
                  <Field className="gap-1.5">
                    <FieldLabel htmlFor="img-evidence-ocr">OCR 文本</FieldLabel>
                    <Textarea
                      id="img-evidence-ocr"
                      value={ocrText}
                      rows={7}
                      maxLength={100000}
                      disabled={updateEvidence.isPending}
                      placeholder="修正图片内识别到的文字…"
                      onChange={(e) => setOcrText(e.target.value)}
                    />
                  </Field>
                  <div className="flex items-center justify-end gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={updateEvidence.isPending}
                      onClick={() => setEditing(false)}
                    >
                      取消
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      disabled={updateEvidence.isPending}
                      aria-busy={updateEvidence.isPending}
                      onClick={() => updateEvidence.mutate()}
                    >
                      {updateEvidence.isPending ? '保存中…' : '保存并重建索引'}
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="flex flex-col gap-4">
                  <div className="flex flex-col gap-1">
                    <span className="text-2xs font-medium text-muted-foreground">图片描述</span>
                    <p className="whitespace-pre-wrap break-words text-sm text-fg">
                      {current.caption || <span className="text-muted-foreground">暂无描述</span>}
                    </p>
                  </div>
                  <div className="flex flex-col gap-1">
                    <span className="text-2xs font-medium text-muted-foreground">OCR 文本</span>
                    {current.ocrText ? (
                      <p className="whitespace-pre-wrap break-words text-sm text-muted-foreground">{current.ocrText}</p>
                    ) : (
                      <p className="text-sm text-muted-foreground">暂无 OCR 文本</p>
                    )}
                  </div>
                </div>
              )}
            </aside>
          )}
        </div>

        {/* Bottom Thumbnail Filmstrip */}
        {resolvedGallery.length > 1 && (
          <div className="flex shrink-0 items-center gap-2 overflow-x-auto border-t border-line bg-surface px-4 py-2">
            {resolvedGallery.map((item, idx) => {
              const key = assetKey(item);
              const active = key === currentId;
              return (
                <button
                  key={key}
                  ref={active ? activeThumbRef : undefined}
                  type="button"
                  aria-label={`切换到第 ${idx + 1} 张：${item.documentTitle}`}
                  aria-current={active ? 'true' : undefined}
                  onClick={() => switchTo(idx)}
                  className={cn(
                    'h-11 w-14 shrink-0 overflow-hidden rounded-tag border bg-sunken transition-colors duration-150 ease-out-soft outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    active ? 'border-line-strong ring-2 ring-ring' : 'border-line opacity-70 hover:opacity-100',
                  )}
                >
                  <KnowledgeImage
                    versionId={item.versionId}
                    name={item.name}
                    alt={imgAlt(item)}
                    className="h-full w-full object-cover"
                  />
                </button>
              );
            })}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
