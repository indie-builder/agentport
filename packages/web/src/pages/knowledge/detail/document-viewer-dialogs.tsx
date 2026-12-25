import type { KnowledgeDocumentVersion } from '@agentport/shared';
import { BookOpen, ChevronDown, ChevronUp, GitCompare, Layers, Pencil, Plus, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { ConfirmDialog } from '../../../components/confirm-dialog.js';
import { DialogShell } from '../../../components/dialog-shell.js';
import { DraftGuardDialogs, useDraftGuard } from '../../../components/draft-guard.js';
import { FilterSelect } from '../../../components/filter-select.js';
import {
  LineDiffColumns,
  locatorLabel,
  toastMut,
  versionLabel,
} from '../../../components/knowledge/knowledge-common.js';
import { LazyMarkdown as Markdown } from '../../../components/lazy-markdown.js';
import { SourceEditor } from '../../../components/source-editor.js';
import { EmptyState, ErrorState, LoadingState } from '../../../components/states.js';
import { StatusBadge } from '../../../components/status-badge.js';
import { Button } from '../../../components/ui/button.js';
import { Dialog } from '../../../components/ui/dialog.js';
import { Field, FieldError, FieldGroup, FieldLabel } from '../../../components/ui/field.js';
import { Input } from '../../../components/ui/input.js';
import { Popover, PopoverContent, PopoverTrigger } from '../../../components/ui/popover.js';
import { Switch } from '../../../components/ui/switch.js';
import { Textarea } from '../../../components/ui/textarea.js';
import { errorMessage, type KnowledgeChunk } from '../../../lib/api.js';
import { cn } from '../../../lib/cn.js';
import { guardedOpenChange, useDialogClose } from '../../../lib/dialog-guard.js';
import { knowledgeJobErrorText } from '../../../lib/knowledge-errors.js';
import {
  isTerminalKnowledgeJob,
  useCreateKnowledgeChunk,
  useDeleteKnowledgeChunk,
  useKnowledgeDocumentChunks,
  useKnowledgeDocumentDiff,
  useKnowledgeDocumentJob,
  useKnowledgeDocumentManual,
  useSaveKnowledgeDocumentManual,
  useUpdateKnowledgeChunk,
} from '../../../lib/queries.js';
import { toastError, toastSuccess } from '../../../lib/toast.js';
import { ChunkQuestionsEditor } from './chunk-questions.js';

const IMG_ROLE = { ocr: 'OCR', caption: '图片描述', vector: '图片向量' } as const;
const LONG_CHUNK_CHARS = 1000;

const chunkLoc = (c: KnowledgeChunk) =>
  locatorLabel(c.locator) ??
  (c.pageFrom !== null ? `第 ${c.pageFrom}${c.pageTo && c.pageTo !== c.pageFrom ? `–${c.pageTo}` : ''} 页` : null);

export const versionOptions = (vs: KnowledgeDocumentVersion[]) =>
  vs.map((v) => ({ value: v.id, label: `${versionLabel(v)}${v.isCurrent ? ' · 当前' : ''}` }));

export function DocumentChunksPanel(p: {
  baseId: string;
  documentId: string;
  versionId: string | null;
  isCurrent: boolean;
  canManage: boolean;
  onBusyChange?: ((busy: boolean) => void) | undefined;
}) {
  const chunks = useKnowledgeDocumentChunks(p.documentId, p.versionId);
  const update = useUpdateKnowledgeChunk(p.baseId, p.documentId, p.versionId);
  const create = useCreateKnowledgeChunk(p.baseId, p.documentId, p.versionId);
  const remove = useDeleteKnowledgeChunk(p.baseId, p.documentId, p.versionId);

  const [adding, setAdding] = useState(false);
  const [newHeading, setNewHeading] = useState('');
  const [newContent, setNewContent] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editHeading, setEditHeading] = useState('');
  const [editContent, setEditContent] = useState('');
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [deletingChunk, setDeletingChunk] = useState<KnowledgeChunk | null>(null);

  const busy = update.isPending || create.isPending || remove.isPending;
  useEffect(() => {
    p.onBusyChange?.(busy);
  }, [busy, p]);

  const chunkItems = chunks.data?.pages.flatMap((pg) => pg.items) ?? [];
  const canEdit = Boolean(p.canManage && p.isCurrent);

  const startEdit = (c: KnowledgeChunk) => {
    if (!canEdit || c.metadata?.imageRole === 'vector') return;
    setEditingId(c.id);
    setEditHeading(c.heading ?? '');
    setEditContent(c.content);
  };

  const commitEdit = async (chunkId: string) => {
    const content = editContent.trim();
    if (!content) {
      toastError(new Error('分块正文不能为空'));
      return;
    }
    try {
      await update.mutateAsync({
        chunkId,
        patch: { heading: editHeading.trim() || null, content },
      });
      setEditingId(null);
      toastSuccess('分块已保存，正在补建向量');
    } catch (err) {
      toastError(err);
    }
  };

  const commitCreate = async () => {
    const content = newContent.trim();
    if (!content) {
      toastError(new Error('分块正文不能为空'));
      return;
    }
    try {
      await create.mutateAsync({ heading: newHeading.trim() || null, content });
      setAdding(false);
      setNewHeading('');
      setNewContent('');
      toastSuccess('分块已新增，正在补建向量');
    } catch (err) {
      toastError(err);
    }
  };

  const toggleExpand = (id: string) => {
    setExpandedIds((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  if (!p.versionId) {
    return <EmptyState variant="idle" scale="section" icon={<Layers aria-hidden="true" />} title="尚未切分分块" />;
  }

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span className="tabular-nums">{chunks.isPending ? '加载中…' : `已加载 ${chunkItems.length} 个分块`}</span>
          {!p.isCurrent && <span>· 历史版本只读，切回当前版本后可编辑</span>}
        </div>
        {canEdit && !adding && (
          <Button variant="outline" size="sm" onClick={() => setAdding(true)}>
            <Plus data-icon="inline-start" aria-hidden="true" />
            新增分块
          </Button>
        )}
      </div>

      {adding && canEdit && (
        <div className="flex flex-col gap-2.5 rounded-card border border-line-strong bg-surface p-3.5">
          <span className="text-xs font-medium text-fg">新增分块</span>
          <Input
            value={newHeading}
            disabled={create.isPending}
            placeholder="分块标题（可选）"
            aria-label="新增分块标题"
            onChange={(e) => setNewHeading(e.target.value)}
          />
          <Textarea
            value={newContent}
            rows={6}
            disabled={create.isPending}
            placeholder="输入分块正文内容（支持 Markdown）…"
            aria-label="新增分块正文"
            onChange={(e) => setNewContent(e.target.value)}
          />
          <div className="flex items-center justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={create.isPending}
              onClick={() => {
                setAdding(false);
                setNewHeading('');
                setNewContent('');
              }}
            >
              取消
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={create.isPending || !newContent.trim()}
              aria-busy={create.isPending}
              onClick={() => void commitCreate()}
            >
              {create.isPending ? '保存中…' : '保存分块'}
            </Button>
          </div>
        </div>
      )}

      {chunks.isPending ? (
        <LoadingState rows={4} />
      ) : chunks.isError ? (
        <ErrorState error={chunks.error} onRetry={() => void chunks.refetch()} />
      ) : !chunkItems.length ? (
        <EmptyState variant="idle" scale="section" icon={<Layers aria-hidden="true" />} title="尚未切分分块" />
      ) : (
        <ul className="flex flex-col gap-2.5">
          {chunkItems.map((c, i) => {
            const loc = chunkLoc(c);
            const role = c.metadata?.imageRole;
            const isVectorImage = role === 'vector';
            const lbl =
              (typeof role === 'string' && role in IMG_ROLE ? IMG_ROLE[role as keyof typeof IMG_ROLE] : null) ?? c.kind;
            const isEditing = editingId === c.id;
            const isLong = c.content.length > LONG_CHUNK_CHARS;
            const isExpanded = expandedIds.has(c.id);
            const displayText = isLong && !isExpanded ? `${c.content.slice(0, LONG_CHUNK_CHARS)}…` : c.content;

            return (
              <li
                key={c.id}
                className={cn(
                  'flex min-w-0 flex-col gap-2 rounded-card border border-line bg-surface p-3.5 transition-colors duration-150 ease-out-soft',
                  !c.enabled && 'opacity-65',
                  isEditing && 'border-line-strong',
                )}
              >
                <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="rounded-tag bg-chip px-1.5 py-0.5 font-mono text-2xs tabular-nums text-muted-foreground">
                      #{i + 1}
                    </span>
                    {c.heading && <span className="min-w-0 truncate text-xs font-medium text-fg">{c.heading}</span>}
                    {c.editedByUser && <StatusBadge tone="warn">人工编辑</StatusBadge>}
                    {!c.enabled && <StatusBadge tone="outline">已停用</StatusBadge>}
                    <span className="text-2xs text-muted-foreground">{loc ? `${lbl} · ${loc}` : lbl}</span>
                    {c.parentContent && (
                      <Popover>
                        <PopoverTrigger
                          render={
                            <Button type="button" variant="ghost" size="xs">
                              <BookOpen data-icon="inline-start" aria-hidden="true" />
                              父块上下文
                            </Button>
                          }
                        />
                        <PopoverContent align="start" className="w-[min(460px,90vw)] max-h-96 overflow-y-auto">
                          <div className="flex flex-col gap-2">
                            <span className="text-xs font-medium text-fg">父块完整上下文</span>
                            <div className="text-sm">
                              <Markdown text={c.parentContent} />
                            </div>
                          </div>
                        </PopoverContent>
                      </Popover>
                    )}
                  </div>

                  {p.canManage && (
                    <div className="flex shrink-0 items-center gap-2">
                      <Switch
                        checked={c.enabled}
                        disabled={update.isPending || !p.isCurrent}
                        aria-label={`${c.enabled ? '停用' : '启用'}分块 ${i + 1}`}
                        onCheckedChange={(checked) =>
                          update.mutate(
                            { chunkId: c.id, patch: { enabled: checked } },
                            toastMut(checked ? '分块已启用' : '分块已停用'),
                          )
                        }
                      />
                      {!isVectorImage && !isEditing && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          aria-label={`编辑分块 ${i + 1}`}
                          disabled={!p.isCurrent}
                          onClick={() => startEdit(c)}
                        >
                          <Pencil aria-hidden="true" />
                        </Button>
                      )}
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label={`删除分块 ${i + 1}`}
                        disabled={remove.isPending || !p.isCurrent}
                        onClick={() => setDeletingChunk(c)}
                      >
                        <Trash2 aria-hidden="true" />
                      </Button>
                    </div>
                  )}
                </div>

                {isEditing ? (
                  <div className="flex flex-col gap-2.5 pt-1">
                    <Input
                      value={editHeading}
                      disabled={update.isPending}
                      placeholder="分块标题（可选）"
                      aria-label={`分块 ${i + 1} 标题`}
                      onChange={(e) => setEditHeading(e.target.value)}
                    />
                    <Textarea
                      value={editContent}
                      rows={7}
                      disabled={update.isPending}
                      aria-label={`分块 ${i + 1} 正文`}
                      onChange={(e) => setEditContent(e.target.value)}
                    />
                    <div className="flex items-center justify-end gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={update.isPending}
                        onClick={() => setEditingId(null)}
                      >
                        取消
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        disabled={update.isPending || !editContent.trim()}
                        aria-busy={update.isPending}
                        onClick={() => void commitEdit(c.id)}
                      >
                        {update.isPending ? '保存中…' : '保存'}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="flex min-w-0 flex-col gap-1.5">
                    {canEdit && !isVectorImage ? (
                      <div
                        role="button"
                        tabIndex={0}
                        title="点击行内编辑分块"
                        onClick={() => startEdit(c)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            startEdit(c);
                          }
                        }}
                        className="-mx-1.5 min-w-0 cursor-text rounded-item px-1.5 py-1 text-sm text-fg transition-colors duration-150 ease-out-soft hover:bg-hover/60 outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <Markdown text={displayText} />
                      </div>
                    ) : (
                      <div className="min-w-0 text-sm text-fg">
                        <Markdown text={displayText} />
                      </div>
                    )}
                    {isLong && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        className="self-start"
                        onClick={() => toggleExpand(c.id)}
                      >
                        {isExpanded ? (
                          <>
                            <ChevronUp data-icon="inline-start" aria-hidden="true" /> 收起长分块
                          </>
                        ) : (
                          <>
                            <ChevronDown data-icon="inline-start" aria-hidden="true" /> 展开全文（{c.content.length}{' '}
                            字）
                          </>
                        )}
                      </Button>
                    )}
                    {isVectorImage && canEdit && (
                      <span className="text-2xs text-muted-foreground">
                        图片向量分块仅支持启停，正文由图片管线维护。
                      </span>
                    )}
                  </div>
                )}

                <ChunkQuestionsEditor documentId={p.documentId} chunk={c} canEdit={canEdit} />
              </li>
            );
          })}
        </ul>
      )}

      {chunks.hasNextPage && (
        <Button
          variant="outline"
          size="sm"
          className="self-start"
          disabled={chunks.isFetchingNextPage}
          aria-busy={chunks.isFetchingNextPage}
          onClick={() => void chunks.fetchNextPage()}
        >
          {chunks.isFetchingNextPage ? '加载中…' : '加载更多分块'}
        </Button>
      )}

      {deletingChunk && (
        <ConfirmDialog
          open
          title="删除分块"
          description="删除后会生成新版本；重新解析不会恢复人工删除的分块。"
          onClose={() => setDeletingChunk(null)}
          onConfirm={async () => {
            await remove.mutateAsync(deletingChunk.id);
            toastSuccess('分块已删除');
          }}
        />
      )}
    </div>
  );
}

export function DocumentDiffDialog(p: {
  documentId: string;
  versions: KnowledgeDocumentVersion[];
  selectedVersionId: string | null;
  finalFocus: () => HTMLElement | null;
  onClose: () => void;
}) {
  const dialog = useDialogClose(p.onClose);
  const idx = Math.max(
    p.versions.findIndex((v) => v.id === p.selectedVersionId),
    0,
  );
  const [fromId, setFromId] = useState(p.versions[idx + 1]?.id ?? p.versions[idx - 1]?.id ?? p.versions[0]?.id ?? '');
  const [toId, setToId] = useState(p.versions[idx]?.id ?? '');
  const ready = fromId !== '' && toId !== '' && fromId !== toId;
  const diff = useKnowledgeDocumentDiff(p.documentId, { fromVersionId: fromId, toVersionId: toId }, ready);
  const opts = versionOptions(p.versions);

  return (
    <Dialog
      open={dialog.open}
      onOpenChangeComplete={dialog.onOpenChangeComplete}
      onOpenChange={guardedOpenChange(false, dialog.close)}
    >
      <DialogShell title="对比版本" className="max-w-215 sm:max-w-215" finalFocus={p.finalFocus}>
        <div className="flex min-w-0 flex-col gap-4">
          <FieldGroup className="grid gap-3 sm:grid-cols-2">
            <Field className="gap-1.5">
              <FieldLabel>对比基准</FieldLabel>
              <FilterSelect
                label="对比基准"
                value={fromId}
                options={opts}
                onValueChange={setFromId}
                className="w-full"
              />
            </Field>
            <Field className="gap-1.5">
              <FieldLabel>目标</FieldLabel>
              <FilterSelect label="目标" value={toId} options={opts} onValueChange={setToId} className="w-full" />
            </Field>
          </FieldGroup>
          {ready && diff.isPending ? (
            <LoadingState rows={3} />
          ) : ready && diff.isError ? (
            <ErrorState error={diff.error} onRetry={() => void diff.refetch()} />
          ) : !ready || (diff.data && !diff.data.addedLines.length && !diff.data.removedLines.length) ? (
            <EmptyState
              variant="idle"
              scale="inline"
              icon={<GitCompare aria-hidden="true" />}
              title={!ready ? '请选择两个不同的版本' : '两个版本无差异'}
            />
          ) : diff.data ? (
            <LineDiffColumns
              addedLines={diff.data.addedLines}
              removedLines={diff.data.removedLines}
              addedLabel={`新增 ${diff.data.addedLines.length} 行`}
              removedLabel={`删除 ${diff.data.removedLines.length} 行`}
            />
          ) : null}
        </div>
      </DialogShell>
    </Dialog>
  );
}

const DRAFT_BTN: Record<string, string> = {
  running: '解析中…',
  queued: '排队中…',
  checking: '查询中…',
  saving: '保存中…',
};

export function ManualDraftDialog(p: { baseId: string; documentId: string; title: string; onClose: () => void }) {
  const manual = useKnowledgeDocumentManual(p.documentId);
  const save = useSaveKnowledgeDocumentManual(p.baseId);
  const [draftContent, setDraftContent] = useState<string | null>(null);
  const [savedContent, setSavedContent] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const settledRef = useRef<string | null>(null);
  const fresh = manual.isSuccess && manual.isFetchedAfterMount;
  const loaded = fresh ? manual.data : undefined;
  const trackedId = jobId ?? loaded?.pendingJobId ?? null;
  const job = useKnowledgeDocumentJob(p.baseId, p.documentId, trackedId);
  const jobDone = trackedId !== null && isTerminalKnowledgeJob(job.data?.status);
  const phase = save.isPending
    ? 'saving'
    : !fresh
      ? manual.isError
        ? 'manual-error'
        : 'checking'
      : !trackedId
        ? loaded
          ? 'editing'
          : 'loading'
        : job.isError
          ? 'job-error'
          : !job.data
            ? 'checking'
            : isTerminalKnowledgeJob(job.data.status)
              ? 'editing'
              : job.data.status === 'running'
                ? 'running'
                : 'queued';
  const pending = phase === 'saving';
  const canSave = phase === 'editing' && (!trackedId || jobDone);
  const content = draftContent ?? loaded?.content ?? '';
  const baseline = savedContent ?? loaded?.content ?? null;
  const dialog = useDialogClose(p.onClose);
  const guard = useDraftGuard(baseline !== null && content !== baseline, pending, dialog.close);
  const jobError =
    jobId && trackedId === jobId && jobDone && job.data?.status !== 'succeeded'
      ? (() => {
          const r = knowledgeJobErrorText(job.data?.error);
          return r ? `草稿已保存，解析失败：${r}` : '草稿已保存，但解析未完成，请重试';
        })()
      : null;
  const error = saveError ?? jobError;

  useEffect(() => {
    if (!jobId || trackedId !== jobId || settledRef.current === jobId || job.data?.status !== 'succeeded') return;
    settledRef.current = jobId;
    toastSuccess('草稿已解析，可在版本列表发布');
    guard.finish();
  }, [trackedId, job.data?.status, jobId, guard]);

  return (
    <>
      <Dialog
        open={dialog.open}
        onOpenChangeComplete={dialog.onOpenChangeComplete}
        onOpenChange={guardedOpenChange(pending, guard.close)}
      >
        <DialogShell title={`编辑正文 · ${p.title}`} closeDisabled={pending}>
          {manual.isPending ? (
            <LoadingState rows={4} />
          ) : manual.isError ? (
            <ErrorState error={manual.error} onRetry={() => void manual.refetch()} />
          ) : manual.data ? (
            <form
              className="flex flex-col gap-4"
              onSubmit={(e) => {
                e.preventDefault();
                if (!canSave || !loaded || !content.trim()) return;
                setSaveError(null);
                setJobId(null);
                save.mutate(
                  { documentId: p.documentId, content, expectedVersionId: loaded.versionId },
                  {
                    onSuccess: (d) => {
                      setJobId(d.jobId);
                      setSavedContent(content);
                    },
                    onError: (r) => setSaveError(errorMessage(r)),
                  },
                );
              }}
            >
              <p className="text-xs text-muted-foreground">
                {manual.data.status === 'draft' ? '未发布草稿' : '已发布版本'}
              </p>
              <Field className="gap-1.5" data-invalid={Boolean(error) || undefined}>
                <FieldLabel htmlFor="manual-draft">正文（Markdown）</FieldLabel>
                <SourceEditor
                  id="manual-draft"
                  aria-label="正文（Markdown）"
                  aria-invalid={error !== null}
                  value={content}
                  onChange={setDraftContent}
                  language="markdown"
                  disabled={!canSave}
                  className="min-h-56"
                />
                {error && <FieldError>{error}</FieldError>}
              </Field>
              <div className="flex justify-end gap-2">
                <Button type="button" variant="outline" onClick={guard.close} disabled={pending}>
                  取消
                </Button>
                <Button type="submit" disabled={pending || !canSave || !content.trim()} aria-busy={pending}>
                  {DRAFT_BTN[phase] ?? '保存草稿'}
                </Button>
              </div>
            </form>
          ) : null}
          {phase === 'job-error' && (
            <ErrorState error={job.error} onRetry={() => void job.refetch()} title="草稿已保存，解析状态查询失败" />
          )}
        </DialogShell>
      </Dialog>
      <DraftGuardDialogs guard={guard} draft="正文草稿会丢失。" pending={pending} />
    </>
  );
}
