import { KNOWLEDGE_DOCUMENT_MAX_BYTES, type KnowledgeProcessOverrides } from '@agentport/shared';
import { FileText, X } from 'lucide-react';
import { useState } from 'react';

import { DialogShell } from '../../../components/dialog-shell.js';
import { FilterSelect } from '../../../components/filter-select.js';
import * as Kc from '../../../components/knowledge/knowledge-common.js';
import { StatusBadge } from '../../../components/status-badge.js';
import { Button } from '../../../components/ui/button.js';
import { Dialog } from '../../../components/ui/dialog.js';
import { Field, FieldDescription, FieldError, FieldLabel } from '../../../components/ui/field.js';
import { relativePath } from '../../../components/ui/file-input.js';
import { Input } from '../../../components/ui/input.js';
import { Switch } from '../../../components/ui/switch.js';
import type { KnowledgeFolder } from '../../../lib/api.js';
import { guardedOpenChange, useDialogClose } from '../../../lib/dialog-guard.js';

type TriState = 'default' | 'on' | 'off';

const TRI_OPTIONS = [
  { value: 'default', label: '沿用知识库默认' },
  { value: 'on', label: '开启' },
  { value: 'off', label: '关闭' },
] as const;

function parseOptionalInt(raw: string): number | undefined | 'invalid' {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const n = Number(trimmed);
  return Number.isInteger(n) ? n : 'invalid';
}

function buildOverrides(state: {
  chunkTokensText: string;
  chunkOverlapText: string;
  autoSummary: TriState;
  autoTag: TriState;
  autoQuestions: TriState;
  forceDocling: boolean;
}): { ok: true; overrides: KnowledgeProcessOverrides | undefined; count: number } | { ok: false; error: string } {
  const chunkTokens = parseOptionalInt(state.chunkTokensText);
  if (chunkTokens === 'invalid' || (chunkTokens !== undefined && (chunkTokens < 200 || chunkTokens > 4000))) {
    return { ok: false, error: '分块大小（chunkTokens）需为 200 至 4000 的整数' };
  }
  const chunkOverlap = parseOptionalInt(state.chunkOverlapText);
  if (chunkOverlap === 'invalid' || (chunkOverlap !== undefined && (chunkOverlap < 0 || chunkOverlap > 1000))) {
    return { ok: false, error: '分块重叠（chunkOverlap）需为 0 至 1000 的整数' };
  }
  if (chunkTokens !== undefined && chunkOverlap !== undefined && chunkOverlap >= chunkTokens) {
    return { ok: false, error: '分块重叠必须小于分块大小' };
  }

  const out: KnowledgeProcessOverrides = {};
  if (chunkTokens !== undefined) out.chunkTokens = chunkTokens;
  if (chunkOverlap !== undefined) out.chunkOverlap = chunkOverlap;
  if (state.autoSummary !== 'default') out.autoSummary = state.autoSummary === 'on';
  if (state.autoTag !== 'default') out.autoTag = state.autoTag === 'on';
  if (state.autoQuestions !== 'default') out.autoQuestions = state.autoQuestions === 'on';
  if (state.forceDocling) out.forceDocling = true;

  const count = Object.keys(out).length;
  return { ok: true, overrides: count > 0 ? out : undefined, count };
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function fileSizeIssue(file: File): string | null {
  if (Kc.isAudioUpload(file) && file.size > Kc.AUDIO_MAX_BYTES) return '音频超过 25 MB';
  if (file.size > KNOWLEDGE_DOCUMENT_MAX_BYTES) return '文件超过 32 MB';
  return null;
}

export function UploadConfirmDialog({
  files: initialFiles,
  folders,
  existingTags,
  defaultFolderId,
  onConfirm,
  onClose,
}: {
  files: File[];
  folders: KnowledgeFolder[];
  existingTags: readonly string[];
  defaultFolderId: string | null;
  onConfirm: (payload: {
    files: File[];
    folderId: string | null;
    tags: string[];
    overrides?: KnowledgeProcessOverrides | undefined;
  }) => void;
  onClose: () => void;
}) {
  const dialog = useDialogClose(onClose);
  const [entries, setEntries] = useState<Array<{ id: string; file: File }>>(() =>
    initialFiles.map((file) => ({ id: crypto.randomUUID(), file })),
  );
  const [folderId, setFolderId] = useState<string>(defaultFolderId ?? 'null');
  const [tagsText, setTagsText] = useState('');
  const [chunkTokensText, setChunkTokensText] = useState('');
  const [chunkOverlapText, setChunkOverlapText] = useState('');
  const [autoSummary, setAutoSummary] = useState<TriState>('default');
  const [autoTag, setAutoTag] = useState<TriState>('default');
  const [autoQuestions, setAutoQuestions] = useState<TriState>('default');
  const [forceDocling, setForceDocling] = useState(false);

  const validFiles = entries.filter((e) => fileSizeIssue(e.file) === null).map((e) => e.file);
  const invalidCount = entries.length - validFiles.length;
  const parsedTags = Kc.splitCsv(tagsText);
  const overrideResult = buildOverrides({
    chunkTokensText,
    chunkOverlapText,
    autoSummary,
    autoTag,
    autoQuestions,
    forceDocling,
  });

  const resetOverrides = () => {
    setChunkTokensText('');
    setChunkOverlapText('');
    setAutoSummary('default');
    setAutoTag('default');
    setAutoQuestions('default');
    setForceDocling(false);
  };

  const toggleSuggestedTag = (tag: string) => {
    const next = parsedTags.includes(tag) ? parsedTags.filter((t) => t !== tag) : [...parsedTags, tag];
    setTagsText(next.join(', '));
  };

  return (
    <Dialog
      open={dialog.open}
      onOpenChangeComplete={dialog.onOpenChangeComplete}
      onOpenChange={guardedOpenChange(false, dialog.close)}
    >
      <DialogShell
        title="确认上传文档"
        description={`已选择 ${entries.length} 个文件，可指定目标文件夹与批量标签后开始上传。`}
        className="max-w-xl sm:max-w-xl"
        footer={
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">
              {invalidCount > 0 ? `${invalidCount} 个超限文件将自动跳过` : `将上传 ${validFiles.length} 个文件`}
            </span>
            <div className="flex items-center gap-2">
              <Button variant="outline" onClick={dialog.close}>
                取消
              </Button>
              <Button
                disabled={validFiles.length === 0 || !overrideResult.ok}
                onClick={() => {
                  if (!overrideResult.ok) return;
                  onConfirm({
                    files: validFiles,
                    folderId: folderId === 'null' ? null : folderId,
                    tags: parsedTags,
                    overrides: overrideResult.overrides,
                  });
                  dialog.close();
                }}
              >
                开始上传（{validFiles.length}）
              </Button>
            </div>
          </div>
        }
      >
        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-fg">待上传文件</span>
            <ul className="max-h-52 divide-y divide-line overflow-y-auto rounded-item border border-line">
              {entries.map(({ id, file }) => {
                const path = relativePath(file);
                const issue = fileSizeIssue(file);
                return (
                  <li key={id} className="flex items-center gap-2 px-3 py-2 text-xs">
                    <FileText className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate text-fg" title={path}>
                      {path}
                    </span>
                    <span className="shrink-0 font-mono text-2xs tabular-nums text-muted-foreground">
                      {formatFileSize(file.size)}
                    </span>
                    {issue && <StatusBadge tone="danger">{issue}</StatusBadge>}
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label={`移除 ${file.name}`}
                      onClick={() => setEntries((prev) => prev.filter((item) => item.id !== id))}
                    >
                      <X className="size-3" aria-hidden="true" />
                    </Button>
                  </li>
                );
              })}
            </ul>
          </div>

          <Field className="gap-1.5">
            <FieldLabel>目标文件夹</FieldLabel>
            <FilterSelect
              label="目标文件夹"
              value={folderId}
              options={Kc.folderOptions(folders)}
              onValueChange={setFolderId}
              className="w-full"
            />
          </Field>

          <Field className="gap-1.5">
            <FieldLabel htmlFor="upload-batch-tags">批量标签（可选）</FieldLabel>
            <Input
              id="upload-batch-tags"
              value={tagsText}
              placeholder="以逗号分隔，例如：产品手册, 2026"
              onChange={(e) => setTagsText(e.target.value)}
            />
            {existingTags.length > 0 && (
              <div className="flex flex-wrap gap-1.5 pt-1">
                {existingTags.slice(0, 12).map((tag) => {
                  const selected = parsedTags.includes(tag);
                  return (
                    <button
                      key={tag}
                      type="button"
                      onClick={() => toggleSuggestedTag(tag)}
                      className={
                        selected
                          ? 'rounded-tag border border-line-strong bg-selected px-2 py-0.5 text-2xs font-medium text-fg'
                          : 'rounded-tag border border-line bg-sunken px-2 py-0.5 text-2xs text-muted-foreground hover:bg-hover hover:text-fg'
                      }
                    >
                      {tag}
                    </button>
                  );
                })}
              </div>
            )}
            <FieldDescription>
              上传后将自动为本次导入的文档打上所选标签，并在右下角任务面板跟踪解析进度。
            </FieldDescription>
          </Field>

          <Kc.Disclosure
            label={
              <span className="flex items-center gap-2 text-xs font-medium text-fg">
                <span>高级解析参数覆写（仅本次生效）</span>
                {overrideResult.ok && overrideResult.count > 0 && (
                  <StatusBadge tone="mono">已覆写 {overrideResult.count} 项</StatusBadge>
                )}
              </span>
            }
            className="rounded-item border border-line bg-sunken/40 px-3 py-2.5"
          >
            <div className="mt-3 flex flex-col gap-3 border-t border-line pt-3">
              <div className="grid gap-3 sm:grid-cols-2">
                <Field className="gap-1">
                  <FieldLabel htmlFor="upload-ovr-chunk-tokens">分块大小（200–4000 tokens）</FieldLabel>
                  <Input
                    id="upload-ovr-chunk-tokens"
                    type="number"
                    min={200}
                    max={4000}
                    step={50}
                    value={chunkTokensText}
                    placeholder="沿用知识库默认"
                    onChange={(e) => setChunkTokensText(e.target.value)}
                  />
                </Field>
                <Field className="gap-1">
                  <FieldLabel htmlFor="upload-ovr-chunk-overlap">分块重叠（0–1000 tokens）</FieldLabel>
                  <Input
                    id="upload-ovr-chunk-overlap"
                    type="number"
                    min={0}
                    max={1000}
                    step={20}
                    value={chunkOverlapText}
                    placeholder="沿用知识库默认"
                    onChange={(e) => setChunkOverlapText(e.target.value)}
                  />
                </Field>
              </div>
              <div className="grid gap-3 sm:grid-cols-3">
                <Field className="gap-1">
                  <FieldLabel>自动摘要</FieldLabel>
                  <FilterSelect
                    label="自动摘要覆写"
                    value={autoSummary}
                    options={TRI_OPTIONS}
                    className="w-full"
                    onValueChange={(v) => setAutoSummary(v as TriState)}
                  />
                </Field>
                <Field className="gap-1">
                  <FieldLabel>自动标签</FieldLabel>
                  <FilterSelect
                    label="自动标签覆写"
                    value={autoTag}
                    options={TRI_OPTIONS}
                    className="w-full"
                    onValueChange={(v) => setAutoTag(v as TriState)}
                  />
                </Field>
                <Field className="gap-1">
                  <FieldLabel>自动生成问题</FieldLabel>
                  <FilterSelect
                    label="自动生成问题覆写"
                    value={autoQuestions}
                    options={TRI_OPTIONS}
                    className="w-full"
                    onValueChange={(v) => setAutoQuestions(v as TriState)}
                  />
                </Field>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <span className="flex items-center gap-2 text-xs text-fg">
                  <Switch checked={forceDocling} aria-label="强制使用 Docling 解析" onCheckedChange={setForceDocling} />
                  强制使用 Docling 解析
                </span>
                {(!overrideResult.ok || overrideResult.count > 0) && (
                  <Button type="button" variant="ghost" size="xs" onClick={resetOverrides}>
                    重置覆写
                  </Button>
                )}
              </div>
              {!overrideResult.ok && <FieldError>{overrideResult.error}</FieldError>}
            </div>
          </Kc.Disclosure>
        </div>
      </DialogShell>
    </Dialog>
  );
}
