import type { KnowledgeImageAsset } from '@agentport/contract/knowledge';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Pencil } from 'lucide-react';
import { useState } from 'react';

import { guardedOpenChange, useDialogClose } from '../../lib/dialog-guard.js';
import { formatRelative } from '../../lib/format.js';
import { rpc } from '../../lib/orpc.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { DialogShell } from '../dialog-shell.js';
import { Button } from '../ui/button.js';
import { Dialog } from '../ui/dialog.js';
import { Field, FieldLabel } from '../ui/field.js';
import { Textarea } from '../ui/textarea.js';
import { KnowledgeImage } from './knowledge-citations.js';

const imgPage = (a: KnowledgeImageAsset) => (a.page === null ? '' : ` 第 ${a.page} 页`);
const imgAlt = (a: KnowledgeImageAsset) => a.caption || `${a.documentTitle}${imgPage(a)} · ${a.name}`;

export function ImageEvidenceDialog({
  baseId,
  asset,
  canManage,
  initialEditing = false,
  finalFocus,
  onClose,
  onUpdated,
  onOpenDocument,
}: {
  baseId: string;
  asset: KnowledgeImageAsset;
  canManage: boolean;
  initialEditing?: boolean;
  finalFocus: () => HTMLElement | null;
  onClose: () => void;
  onUpdated?: (next: KnowledgeImageAsset) => void;
  onOpenDocument?: ((documentId: string) => void) | undefined;
}) {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState(initialEditing && canManage);
  const [caption, setCaption] = useState(asset.caption ?? '');
  const [ocrText, setOcrText] = useState(asset.ocrText ?? '');
  const dialog = useDialogClose(onClose);

  const updateEvidence = useMutation({
    mutationFn: () =>
      rpc.knowledge.bases.updateImageEvidence({
        params: { baseId, assetKey: asset.name },
        body: { caption, ocrText, documentId: asset.documentId },
      }),
    onSuccess: () => {
      const next: KnowledgeImageAsset = {
        ...asset,
        caption: caption.trim() ? caption : null,
        ocrText: ocrText.trim() ? ocrText : null,
      };
      onUpdated?.(next);
      void queryClient.invalidateQueries({ queryKey: ['knowledge', 'images', baseId] });
      void queryClient.invalidateQueries({ queryKey: ['knowledge', 'chunks', asset.documentId] });
      setEditing(false);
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
      <DialogShell
        title={asset.documentTitle}
        className="max-w-215 sm:max-w-215"
        closeDisabled={updateEvidence.isPending}
        finalFocus={finalFocus}
      >
        <div className="flex min-w-0 flex-col gap-4">
          <KnowledgeImage
            versionId={asset.versionId}
            name={asset.name}
            alt={imgAlt(asset)}
            className="max-h-[55vh] w-full rounded-card border border-line object-contain"
          />
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <div className="flex flex-wrap items-center gap-3">
              {asset.page !== null && <span>第 {asset.page} 页</span>}
              <span>{asset.name}</span>
              <span>{asset.mimeType}</span>
              <span>{formatRelative(asset.createdAt)}</span>
            </div>
            {canManage && !editing && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setCaption(asset.caption ?? '');
                  setOcrText(asset.ocrText ?? '');
                  setEditing(true);
                }}
              >
                <Pencil data-icon="inline-start" aria-hidden="true" />
                编辑标注
              </Button>
            )}
          </div>

          {editing ? (
            <div className="flex flex-col gap-3 rounded-item border border-line p-3">
              <Field className="gap-1.5">
                <FieldLabel htmlFor="img-evidence-caption">图片描述（Caption）</FieldLabel>
                <Textarea
                  id="img-evidence-caption"
                  value={caption}
                  rows={3}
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
                  rows={5}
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
            <>
              <div className="flex min-w-0 flex-col gap-1">
                <span className="text-xs font-medium text-fg">图片描述</span>
                <p className="text-sm text-fg">
                  {asset.caption || <span className="text-muted-foreground">暂无描述</span>}
                </p>
              </div>
              <div className="flex min-w-0 flex-col gap-1">
                <span className="text-xs font-medium text-fg">OCR 文本</span>
                {asset.ocrText ? (
                  <p className="max-h-48 overflow-y-auto break-words whitespace-pre-wrap text-sm text-muted-foreground">
                    {asset.ocrText}
                  </p>
                ) : (
                  <p className="text-sm text-muted-foreground">暂无 OCR 文本</p>
                )}
              </div>
            </>
          )}

          {onOpenDocument && !editing && (
            <div className="flex justify-end">
              <Button
                variant="outline"
                onClick={() =>
                  dialog.finish(() => {
                    onClose();
                    onOpenDocument(asset.documentId);
                  })
                }
              >
                查看所属文档
              </Button>
            </div>
          )}
        </div>
      </DialogShell>
    </Dialog>
  );
}
