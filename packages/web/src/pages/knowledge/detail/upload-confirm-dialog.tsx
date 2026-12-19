import {
  KNOWLEDGE_DOCUMENT_MAX_BYTES,
  type KnowledgeChunkStrategy,
  type KnowledgeDocument,
  type KnowledgeProcessOverrides,
} from '@agentport/shared';
import { FileText, Mic, RefreshCw, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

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
import { errorMessage, type KnowledgeFolder } from '../../../lib/api.js';
import { readFileBase64 } from '../../../lib/browser-files.js';
import { guardedOpenChange, useDialogClose } from '../../../lib/dialog-guard.js';
import { formatBytes } from '../../../lib/format.js';
import { rpc } from '../../../lib/orpc.js';
import { useUploadKnowledgeDocument } from '../../../lib/queries.js';
import { toastError, toastSuccess } from '../../../lib/toast.js';
import { useUploadTasksStore } from '../../../stores/upload-tasks.js';

type TriState = 'default' | 'on' | 'off';
type StrategyState = 'default' | KnowledgeChunkStrategy;

const TRI_OPTIONS = [
  { value: 'default', label: '沿用知识库默认' },
  { value: 'on', label: '开启' },
  { value: 'off', label: '关闭' },
] as const;

const STRATEGY_OPTIONS = [
  { value: 'default', label: '沿用知识库默认' },
  { value: 'auto', label: '自动识别' },
  { value: 'heading', label: '按标题层级' },
  { value: 'heuristic', label: '启发式段落' },
  { value: 'recursive', label: '递归分隔符' },
] as const;

type OverrideDraft = {
  chunkStrategy: StrategyState;
  chunkTokensText: string;
  chunkOverlapText: string;
  parentChildEnabled: TriState;
  parentChunkTokensText: string;
  autoSummary: TriState;
  autoTag: TriState;
  autoQuestions: TriState;
  forceDocling: boolean;
};

const INITIAL_OVERRIDE_DRAFT: OverrideDraft = {
  chunkStrategy: 'default',
  chunkTokensText: '',
  chunkOverlapText: '',
  parentChildEnabled: 'default',
  parentChunkTokensText: '',
  autoSummary: 'default',
  autoTag: 'default',
  autoQuestions: 'default',
  forceDocling: false,
};

function parseOptionalInt(raw: string): number | undefined | 'invalid' {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const n = Number(trimmed);
  return Number.isInteger(n) ? n : 'invalid';
}

function buildOverrides(
  state: OverrideDraft,
): { ok: true; overrides: KnowledgeProcessOverrides | undefined; count: number } | { ok: false; error: string } {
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
  const parentChunkTokens = parseOptionalInt(state.parentChunkTokensText);
  if (
    parentChunkTokens === 'invalid' ||
    (parentChunkTokens !== undefined && (parentChunkTokens < 512 || parentChunkTokens > 4096))
  ) {
    return { ok: false, error: '父块大小（parentChunkTokens）需为 512 至 4096 的整数' };
  }

  const out: KnowledgeProcessOverrides = {};
  if (state.chunkStrategy !== 'default') out.chunkStrategy = state.chunkStrategy;
  if (chunkTokens !== undefined) out.chunkTokens = chunkTokens;
  if (chunkOverlap !== undefined) out.chunkOverlap = chunkOverlap;
  if (state.parentChildEnabled !== 'default') out.parentChildEnabled = state.parentChildEnabled === 'on';
  if (state.parentChildEnabled !== 'off' && parentChunkTokens !== undefined) out.parentChunkTokens = parentChunkTokens;
  if (state.autoSummary !== 'default') out.autoSummary = state.autoSummary === 'on';
  if (state.autoTag !== 'default') out.autoTag = state.autoTag === 'on';
  if (state.autoQuestions !== 'default') out.autoQuestions = state.autoQuestions === 'on';
  if (state.forceDocling) out.forceDocling = true;

  const count = Object.keys(out).length;
  return { ok: true, overrides: count > 0 ? out : undefined, count };
}

function fileSizeIssue(file: File): string | null {
  if (Kc.isAudioUpload(file) && file.size > Kc.AUDIO_MAX_BYTES) return '音频超过 25 MB';
  if (file.size > KNOWLEDGE_DOCUMENT_MAX_BYTES) return '文件超过 32 MB';
  return null;
}

function OverridesDisclosure({
  draft,
  onChange,
  overrideResult,
  disabled,
}: {
  draft: OverrideDraft;
  onChange: (next: OverrideDraft) => void;
  overrideResult: ReturnType<typeof buildOverrides>;
  disabled?: boolean | undefined;
}) {
  const patch = (p: Partial<OverrideDraft>) => onChange({ ...draft, ...p });

  return (
    <Kc.Disclosure
      label={
        <span className="flex items-center gap-2 text-xs font-medium text-fg">
          <span>解析与分块参数覆写（仅本次生效）</span>
          {overrideResult.ok && overrideResult.count > 0 && (
            <StatusBadge tone="mono">已覆写 {overrideResult.count} 项</StatusBadge>
          )}
        </span>
      }
      className="rounded-item border border-line bg-sunken/40 px-3 py-2.5"
    >
      <div className="mt-3 flex flex-col gap-3 border-t border-line pt-3">
        <div
          className={
            disabled ? 'pointer-events-none grid gap-3 opacity-60 sm:grid-cols-2' : 'grid gap-3 sm:grid-cols-2'
          }
        >
          <Field className="gap-1">
            <FieldLabel>分块策略</FieldLabel>
            <FilterSelect
              label="分块策略覆写"
              value={draft.chunkStrategy}
              options={STRATEGY_OPTIONS}
              className="w-full"
              onValueChange={(v) => patch({ chunkStrategy: v as StrategyState })}
            />
          </Field>
          <Field className="gap-1">
            <FieldLabel>父子分块</FieldLabel>
            <FilterSelect
              label="父子分块覆写"
              value={draft.parentChildEnabled}
              options={TRI_OPTIONS}
              className="w-full"
              onValueChange={(v) => patch({ parentChildEnabled: v as TriState })}
            />
          </Field>
        </div>

        <div className="grid gap-3 sm:grid-cols-3">
          <Field className="gap-1">
            <FieldLabel htmlFor="upload-ovr-chunk-tokens">分块大小（200–4000）</FieldLabel>
            <Input
              id="upload-ovr-chunk-tokens"
              type="number"
              min={200}
              max={4000}
              step={50}
              disabled={disabled}
              value={draft.chunkTokensText}
              placeholder="默认"
              onChange={(e) => patch({ chunkTokensText: e.target.value })}
            />
          </Field>
          <Field className="gap-1">
            <FieldLabel htmlFor="upload-ovr-chunk-overlap">分块重叠（0–1000）</FieldLabel>
            <Input
              id="upload-ovr-chunk-overlap"
              type="number"
              min={0}
              max={1000}
              step={20}
              disabled={disabled}
              value={draft.chunkOverlapText}
              placeholder="默认"
              onChange={(e) => patch({ chunkOverlapText: e.target.value })}
            />
          </Field>
          <Field className="gap-1">
            <FieldLabel htmlFor="upload-ovr-parent-tokens">父块大小（512–4096）</FieldLabel>
            <Input
              id="upload-ovr-parent-tokens"
              type="number"
              min={512}
              max={4096}
              step={128}
              disabled={disabled || draft.parentChildEnabled === 'off'}
              value={draft.parentChunkTokensText}
              placeholder="默认"
              onChange={(e) => patch({ parentChunkTokensText: e.target.value })}
            />
          </Field>
        </div>

        <div
          className={
            disabled ? 'pointer-events-none grid gap-3 opacity-60 sm:grid-cols-3' : 'grid gap-3 sm:grid-cols-3'
          }
        >
          <Field className="gap-1">
            <FieldLabel>自动摘要</FieldLabel>
            <FilterSelect
              label="自动摘要覆写"
              value={draft.autoSummary}
              options={TRI_OPTIONS}
              className="w-full"
              onValueChange={(v) => patch({ autoSummary: v as TriState })}
            />
          </Field>
          <Field className="gap-1">
            <FieldLabel>自动标签</FieldLabel>
            <FilterSelect
              label="自动标签覆写"
              value={draft.autoTag}
              options={TRI_OPTIONS}
              className="w-full"
              onValueChange={(v) => patch({ autoTag: v as TriState })}
            />
          </Field>
          <Field className="gap-1">
            <FieldLabel>自动生成问题</FieldLabel>
            <FilterSelect
              label="自动生成问题覆写"
              value={draft.autoQuestions}
              options={TRI_OPTIONS}
              className="w-full"
              onValueChange={(v) => patch({ autoQuestions: v as TriState })}
            />
          </Field>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <span className="flex items-center gap-2 text-xs text-fg">
            <Switch
              checked={draft.forceDocling}
              disabled={Boolean(disabled)}
              aria-label="强制使用 Docling 解析"
              onCheckedChange={(v) => patch({ forceDocling: v })}
            />
            强制使用 Docling 解析
          </span>
          {(!overrideResult.ok || overrideResult.count > 0) && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={Boolean(disabled)}
              onClick={() => onChange(INITIAL_OVERRIDE_DRAFT)}
            >
              重置覆写
            </Button>
          )}
        </div>
        {!overrideResult.ok && <FieldError>{overrideResult.error}</FieldError>}
      </div>
    </Kc.Disclosure>
  );
}

type UploadModeProps = {
  mode?: 'upload';
  files: File[];
  folders: KnowledgeFolder[];
  existingTags: readonly string[];
  defaultFolderId: string | null;
  asrEnabled?: boolean | undefined;
  onConfirm: (payload: {
    files: File[];
    folderId: string | null;
    tags: string[];
    overrides?: KnowledgeProcessOverrides | undefined;
  }) => void;
  onClose: () => void;
};

type ReprocessModeProps = {
  mode: 'reprocess';
  document: KnowledgeDocument;
  pending?: boolean | undefined;
  finalFocus?: (() => HTMLElement | null) | undefined;
  onConfirmReprocess: (overrides?: KnowledgeProcessOverrides) => Promise<void> | void;
  onClose: () => void;
};

type UploadEntry = {
  taskId: string;
  file: File;
  folderId: string | null;
  tags: string[];
  overrides?: KnowledgeProcessOverrides | undefined;
};

const UPLOAD_CONCURRENCY = 4;

export function useDocumentUploadQueue(baseId: string, baseName: string) {
  const upload = useUploadKnowledgeDocument(baseId);
  const [uploading, setUploading] = useState<{ done: number; total: number; failed: number } | null>(null);
  const mountedRef = useRef(true);
  const queueRef = useRef<UploadEntry[]>([]);
  const batchRef = useRef({ total: 0, done: 0, failed: [] as string[], active: 0 });
  const enqueueTasks = useUploadTasksStore((s) => s.enqueueTasks);
  const updateTask = useUploadTasksStore((s) => s.updateTask);
  const setPanelExpanded = useUploadTasksStore((s) => s.setExpanded);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const syncUploadState = () => {
    if (!mountedRef.current) return;
    const b = batchRef.current;
    setUploading(
      b.active > 0 || queueRef.current.length > 0 ? { done: b.done, total: b.total, failed: b.failed.length } : null,
    );
  };

  const uploadSingleEntry = async ({ taskId, file, folderId, tags: batchTags, overrides }: UploadEntry) => {
    const over =
      Kc.isAudioUpload(file) && file.size > Kc.AUDIO_MAX_BYTES
        ? '音频超过 25 MB'
        : file.size > KNOWLEDGE_DOCUMENT_MAX_BYTES
          ? '超过 32 MB'
          : null;
    if (over) {
      updateTask(taskId, { phase: 'failed', error: over });
      return { ok: false as const, label: `${file.name}（${over}）` };
    }
    updateTask(taskId, { phase: 'uploading', progress: 15, error: undefined });
    try {
      const path = relativePath(file);
      const dataBase64 = await readFileBase64(file);
      updateTask(taskId, { progress: 45 });
      const res = await upload.mutateAsync({
        filename: path,
        mimeType: file.type || 'application/octet-stream',
        dataBase64,
        folderId,
        ...(path !== file.name ? { relativePath: path } : {}),
        ...(overrides ? { overrides } : {}),
      });
      if (batchTags.length > 0) {
        await rpc.knowledge.documents
          .update({ params: { documentId: res.documentId }, body: { tags: batchTags } })
          .catch(() => undefined);
      }
      updateTask(taskId, {
        phase: 'processing',
        progress: 60,
        documentId: res.documentId,
        jobId: res.jobId,
        step: '排队解析',
      });
      return { ok: true as const };
    } catch (err) {
      updateTask(taskId, { phase: 'failed', error: errorMessage(err) });
      return { ok: false as const, label: file.name };
    }
  };

  const pumpQueue = () => {
    const batch = batchRef.current;
    const runNext = async () => {
      while (queueRef.current.length > 0) {
        const entry = queueRef.current.shift();
        if (!entry) break;
        const outcome = await uploadSingleEntry(entry);
        if (!outcome.ok) batch.failed.push(outcome.label);
        batch.done += 1;
        syncUploadState();
      }
      batch.active -= 1;
      if (batch.active === 0 && queueRef.current.length === 0) {
        const { total, failed } = batch;
        batch.total = 0;
        batch.done = 0;
        batch.failed = [];
        if (mountedRef.current) setUploading(null);
        if (total > failed.length) toastSuccess(`已上传 ${total - failed.length} 个文件，正在后台解析`);
        if (failed.length) toastError(new Error(`${failed.length} 个文件未上传：${failed.join('、')}`));
      }
    };
    while (batch.active < UPLOAD_CONCURRENCY && queueRef.current.length > 0) {
      batch.active += 1;
      void runNext();
    }
    syncUploadState();
  };

  const startUpload = ({
    files,
    folderId,
    tags: batchTags,
    overrides,
  }: {
    files: File[];
    folderId: string | null;
    tags: string[];
    overrides?: KnowledgeProcessOverrides | undefined;
  }) => {
    if (!files.length) return;
    const taskIds = enqueueTasks(
      files.map((file) => {
        const id = `ut_${crypto.randomUUID()}`;
        return {
          id,
          baseId,
          baseName,
          filename: relativePath(file),
          sizeBytes: file.size,
          folderId,
          tags: batchTags,
          phase: 'queued' as const,
          progress: 0,
          retryUpload: async () => {
            await uploadSingleEntry({ taskId: id, file, folderId, tags: batchTags, overrides });
          },
        };
      }),
    );
    setPanelExpanded(true);
    files.forEach((file, i) => {
      const taskId = taskIds[i];
      if (taskId) queueRef.current.push({ taskId, file, folderId, tags: batchTags, overrides });
    });
    batchRef.current.total += files.length;
    pumpQueue();
  };

  return { uploading, startUpload };
}

export function UploadConfirmDialog(props: UploadModeProps | ReprocessModeProps) {
  if (props.mode === 'reprocess') return <ReprocessConfirmDialogInner {...props} />;
  return <UploadConfirmDialogInner {...props} />;
}

function ReprocessConfirmDialogInner({
  document,
  pending = false,
  finalFocus,
  onConfirmReprocess,
  onClose,
}: ReprocessModeProps) {
  const dialog = useDialogClose(onClose);
  const [draft, setDraft] = useState<OverrideDraft>(INITIAL_OVERRIDE_DRAFT);
  const [submitting, setSubmitting] = useState(false);
  const overrideResult = buildOverrides(draft);
  const busy = pending || submitting;
  const fileMeta = Kc.docFileType(document);
  const FileIcon = fileMeta.icon;

  return (
    <Dialog
      open={dialog.open}
      onOpenChangeComplete={dialog.onOpenChangeComplete}
      onOpenChange={guardedOpenChange(busy, dialog.close)}
    >
      <DialogShell
        title="重新解析文档"
        description="重新解析将生成新版本，此前人工编辑的分块会被覆盖。"
        className="max-w-xl sm:max-w-xl"
        closeDisabled={busy}
        {...(finalFocus ? { finalFocus } : {})}
        footer={
          <div className="flex items-center justify-end gap-2">
            <Button variant="outline" disabled={busy} onClick={dialog.close}>
              取消
            </Button>
            <Button
              disabled={busy || !overrideResult.ok}
              aria-busy={busy}
              onClick={() => {
                if (!overrideResult.ok || busy) return;
                setSubmitting(true);
                void Promise.resolve(onConfirmReprocess(overrideResult.overrides))
                  .then(() => dialog.close())
                  .catch(toastError)
                  .finally(() => setSubmitting(false));
              }}
            >
              <RefreshCw data-icon="inline-start" aria-hidden="true" />
              {busy ? '提交中…' : '开始重新解析'}
            </Button>
          </div>
        }
      >
        <div className="flex flex-col gap-4">
          <div className="flex items-center gap-2.5 rounded-item border border-line bg-surface px-3 py-2.5">
            <FileIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium text-fg" title={document.title}>
                {document.title}
              </p>
              <p className="text-xs text-muted-foreground">
                {fileMeta.label} · {formatBytes(document.sizeBytes)} · {document.chunkCount} 个分块
              </p>
            </div>
          </div>
          <OverridesDisclosure draft={draft} onChange={setDraft} overrideResult={overrideResult} disabled={busy} />
        </div>
      </DialogShell>
    </Dialog>
  );
}

function UploadConfirmDialogInner({
  files: initialFiles,
  folders,
  existingTags,
  defaultFolderId,
  asrEnabled = false,
  onConfirm,
  onClose,
}: UploadModeProps) {
  const dialog = useDialogClose(onClose);
  const [entries, setEntries] = useState<Array<{ id: string; file: File }>>(() =>
    initialFiles.map((file) => ({ id: crypto.randomUUID(), file })),
  );
  const [folderId, setFolderId] = useState<string>(defaultFolderId ?? 'null');
  const [tagsText, setTagsText] = useState('');
  const [draft, setDraft] = useState<OverrideDraft>(INITIAL_OVERRIDE_DRAFT);

  const validFiles = entries.filter((e) => fileSizeIssue(e.file) === null).map((e) => e.file);
  const invalidCount = entries.length - validFiles.length;
  const hasAudio = entries.some((e) => Kc.isAudioUpload(e.file));
  const parsedTags = Kc.splitCsv(tagsText);
  const overrideResult = buildOverrides(draft);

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
        description={`已选择 ${entries.length} 个文件，可指定目标文件夹、标签与解析覆写参数。`}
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
                      {formatBytes(file.size)}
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

          {hasAudio && (
            <div
              role="status"
              className={
                asrEnabled
                  ? 'flex items-start gap-2 rounded-item border border-line bg-sunken px-3 py-2 text-xs text-muted-foreground'
                  : 'flex items-start gap-2 rounded-item border border-line bg-warning-soft px-3 py-2 text-xs text-warning'
              }
            >
              <Mic className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
              <span>
                {asrEnabled
                  ? '队列含音频文件（mp3/wav/m4a/flac/ogg，单个 ≤ 25 MB），上传后将调用已绑定的转录模型，可能产生计费。'
                  : '队列含音频文件，当前知识库尚未绑定音频转录模型，请先在知识库设置中配置后再解析音频。'}
              </span>
            </div>
          )}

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

          <OverridesDisclosure draft={draft} onChange={setDraft} overrideResult={overrideResult} />
        </div>
      </DialogShell>
    </Dialog>
  );
}
