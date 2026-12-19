import { knowledgeAudioMetadataSchema, type KnowledgeDocument } from '@agentport/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { FileText, GitCompare, Image, Layers, PanelLeftDashed, Pencil, Plus, Tags, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { CodeBlock } from '../../../components/code-block.js';
import { ConfirmDialog } from '../../../components/confirm-dialog.js';
import { DialogShell } from '../../../components/dialog-shell.js';
import { FilterSelect } from '../../../components/filter-select.js';
import { DocumentMetadataEditor } from '../../../components/knowledge/document-metadata-editor.js';
import { KnowledgeImage, stripImageReferences } from '../../../components/knowledge/knowledge-citations.js';
import {
  documentStatusLabel,
  documentStatusTone,
  isAudioMimeType,
  locatorLabel,
  toastMut,
  TreeItemButton,
  versionLabel,
} from '../../../components/knowledge/knowledge-common.js';
import { DocumentProcessingTimeline } from '../../../components/knowledge/processing-timeline.js';
import { Markdown } from '../../../components/markdown.js';
import { BlobPdf } from '../../../components/media/blob-pdf.js';
import { PageSection } from '../../../components/page.js';
import { ReaderToolbar } from '../../../components/reader-toolbar.js';
import { EmptyState, ErrorState, LoadingState } from '../../../components/states.js';
import { StatusBadge } from '../../../components/status-badge.js';
import { Button } from '../../../components/ui/button.js';
import { Dialog } from '../../../components/ui/dialog.js';
import { Textarea } from '../../../components/ui/textarea.js';
import { ToggleGroup, ToggleGroupItem } from '../../../components/ui/toggle-group.js';
import { api, type KnowledgeChunk } from '../../../lib/api.js';
import { cn } from '../../../lib/cn.js';
import { focusOf, guardedOpenChange, useDialogClose } from '../../../lib/dialog-guard.js';
import { formatRelative } from '../../../lib/format.js';
import { knowledgeJobErrorText } from '../../../lib/knowledge-errors.js';
import { rpc } from '../../../lib/orpc.js';
import {
  isTerminalKnowledgeJob,
  knowledgeKeys,
  useDeleteKnowledgeChunk,
  useGenerateKnowledgeDocumentSummary,
  useGenerateKnowledgeDocumentTags,
  useKnowledgeDocumentChunks,
  useKnowledgeDocumentJob,
  useKnowledgeDocumentVersions,
  useKnowledgeMarkdown,
  useKnowledgeOriginalBlob,
  useKnowledgeVersionDetails,
  usePublishKnowledgeDocumentVersion,
  useRollbackKnowledgeDocument,
  useUpdateKnowledgeChunk,
} from '../../../lib/queries.js';
import { toastError, toastSuccess } from '../../../lib/toast.js';
import { ChunkQuestionsEditor } from './chunk-questions.js';
import { ChunkDialog, DocumentDiffDialog, ManualDraftDialog, versionOptions } from './document-viewer-dialogs.js';

const IMG_ROLE = { ocr: 'OCR', caption: '图片描述', vector: '图片向量' } as const;
const chunkLoc = (c: KnowledgeChunk) =>
  locatorLabel(c.locator) ??
  (c.pageFrom !== null ? `第 ${c.pageFrom}${c.pageTo && c.pageTo !== c.pageFrom ? `–${c.pageTo}` : ''} 页` : null);

export function DocumentViewer(p: {
  document: KnowledgeDocument;
  documents: KnowledgeDocument[];
  canManage: boolean;
  canPublish: boolean;
  onSelect: (document: KnowledgeDocument) => void;
  onClose: () => void;
  onEdit: () => void;
}) {
  const doc = p.document;
  const { versions } = useKnowledgeDocumentVersions(doc.id);
  const curVerId = versions.find((v) => v.isCurrent)?.id ?? doc.currentVersionId;
  const [selVerId, setSelVerId] = useState<string | null>(null);
  const validSelVerId = selVerId && (!versions.length || versions.some((v) => v.id === selVerId)) ? selVerId : null;
  const verId = validSelVerId ?? curVerId;
  const selVer = versions.find((v) => v.id === verId);
  const isCurrent = verId !== null && verId === curVerId;

  const queryClient = useQueryClient();
  const markdown = useKnowledgeMarkdown(verId);
  const details = useKnowledgeVersionDetails(verId);
  const isPdf = (details.data?.mimeType ?? doc.mimeType) === 'application/pdf';
  const [pdfViewMode, setPdfViewMode] = useState<'pdf' | 'read' | 'source'>('pdf');
  const [mode, setMode] = useState<'read' | 'source'>('read');
  const effectiveMode = isPdf ? pdfViewMode : mode;
  const origPdf = useKnowledgeOriginalBlob(verId ?? '', Boolean(verId && isPdf && effectiveMode === 'pdf'));

  const images = details.data?.images ?? [];
  const chunks = useKnowledgeDocumentChunks(doc.id, verId);
  const rollback = useRollbackKnowledgeDocument(doc.baseId);
  const publish = usePublishKnowledgeDocumentVersion(doc.baseId);
  const genSummary = useGenerateKnowledgeDocumentSummary(doc.baseId);
  const updateSummary = useMutation({
    mutationFn: (summary: string) =>
      rpc.knowledge.documents.updateSummary({ params: { documentId: doc.id }, body: { summary } }),
    onSuccess: (updated) => {
      queryClient.setQueryData(['knowledge', 'document', doc.id], updated);
      void queryClient.invalidateQueries({ queryKey: knowledgeKeys.documents(doc.baseId) });
      setEditingSummary(false);
      toastSuccess('摘要已保存');
    },
    onError: toastError,
  });
  const [editingSummary, setEditingSummary] = useState(false);
  const [summaryDraft, setSummaryDraft] = useState('');
  const genTags = useGenerateKnowledgeDocumentTags(doc.baseId);
  const [tagJobId, setTagJobId] = useState<string | null>(null);
  const toastedTagJobRef = useRef<string | null>(null);
  const tagJob = useKnowledgeDocumentJob(doc.baseId, doc.id, tagJobId);
  const tagBusy = genTags.isPending || (tagJobId !== null && !isTerminalKnowledgeJob(tagJob.data?.status));
  const toggle = useUpdateKnowledgeChunk(doc.baseId, doc.id, verId);
  const remove = useDeleteKnowledgeChunk(doc.baseId, doc.id, verId);

  const [sidebar, setSidebar] = useState(true);
  const [sub, setSub] = useState<
    | { kind: 'chunk'; chunk?: KnowledgeChunk }
    | { kind: 'delChunk'; chunk: KnowledgeChunk }
    | { kind: 'manual' | 'rollback' }
    | { kind: 'diff'; trigger: HTMLElement | null }
    | null
  >(null);

  const chunkItems = chunks.data?.pages.flatMap((pg) => pg.items) ?? [];
  const identity = doc.sourcePath ?? details.data?.originalFilename ?? doc.title;
  const isDraft = selVer?.metadata.publication === 'draft';
  const manual = doc.contentKind === 'document' && doc.sourceType === 'manual';
  const audio = isAudioMimeType(doc.mimeType);
  const audioMeta = selVer ? knowledgeAudioMetadataSchema.safeParse(selVer.metadata.audio) : null;
  const audioNoTime = audio && selVer !== undefined && (audioMeta?.success !== true || !audioMeta.data.segments.length);
  const sumBusy = doc.summaryStatus === 'pending' || doc.summaryStatus === 'generating';
  const busy = toggle.isPending || remove.isPending;
  const dialog = useDialogClose(p.onClose);

  useEffect(() => {
    if (!tagJobId || toastedTagJobRef.current === tagJobId || !isTerminalKnowledgeJob(tagJob.data?.status)) return;
    toastedTagJobRef.current = tagJobId;
    if (tagJob.data?.status === 'succeeded') toastSuccess('标签已生成');
    else toastError(new Error(knowledgeJobErrorText(tagJob.data?.error) ?? '标签生成失败'));
  }, [tagJobId, tagJob.data?.status, tagJob.data?.error]);

  return (
    <>
      <Dialog
        open={dialog.open}
        onOpenChangeComplete={dialog.onOpenChangeComplete}
        onOpenChange={guardedOpenChange(busy, dialog.close)}
      >
        <DialogShell title={doc.title} className="max-h-[85dvh] max-w-275 sm:max-w-275" closeDisabled={busy}>
          <div
            className={cn(
              'grid min-w-0 gap-5 md:items-start',
              sidebar ? 'md:grid-cols-[320px_minmax(0,1fr)]' : 'md:grid-cols-1',
            )}
          >
            {sidebar && (
              <nav
                id="knowledge-document-files"
                aria-label="知识文档"
                className="flex min-w-0 flex-col gap-0.5 md:sticky md:top-0 md:max-h-[calc(85dvh-9rem)] md:overflow-y-auto"
              >
                {!p.documents.length && <EmptyState variant="filter" scale="inline" title="当前筛选没有文档" />}
                {p.documents.map((it) => (
                  <TreeItemButton
                    key={it.id}
                    active={it.id === doc.id}
                    className="w-full flex-col gap-0.5"
                    onClick={() => p.onSelect(it)}
                  >
                    <span className="truncate" title={it.title}>
                      {it.title}
                    </span>
                    <span className="truncate text-xs">{documentStatusLabel[it.status]}</span>
                  </TreeItemButton>
                ))}
              </nav>
            )}
            <div className="flex min-w-0 flex-col gap-4">
              <div className="flex min-w-0 items-start gap-1">
                <Button
                  variant="muted"
                  size="icon"
                  aria-label={sidebar ? '收起文件列表' : '展开文件列表'}
                  title={sidebar ? '收起文件列表' : '展开文件列表'}
                  aria-expanded={sidebar}
                  aria-controls="knowledge-document-files"
                  onClick={() => setSidebar((o) => !o)}
                  className="hidden shrink-0 md:inline-flex"
                >
                  <PanelLeftDashed />
                </Button>
                <div className="min-w-0 flex-1">
                  <ReaderToolbar
                    identity={
                      <span className="block truncate" title={identity}>
                        {identity}
                      </span>
                    }
                    meta={
                      <>
                        <StatusBadge tone={documentStatusTone[doc.status]}>
                          {documentStatusLabel[doc.status]}
                        </StatusBadge>
                        {selVer && <span>{versionLabel(selVer)}</span>}
                        {audioNoTime && <span>无时码</span>}
                        <span>{doc.mimeType}</span>
                        <span>{formatRelative(doc.updatedAt)}</span>
                      </>
                    }
                    {...(!isPdf && verId && markdown.data !== undefined ? { mode, onModeChange: setMode } : {})}
                    {...(markdown.data !== undefined
                      ? { copy: { value: markdown.data, label: `复制 ${doc.title}` } }
                      : {})}
                    {...(verId
                      ? {
                          download: {
                            href: api.knowledgeOriginalUrl(verId),
                            label: audio ? '下载音频原件' : '下载原件',
                            text: '下载原件',
                          },
                        }
                      : {})}
                    actions={
                      <>
                        {isPdf && verId && (
                          <ToggleGroup
                            aria-label="查看方式"
                            multiple={false}
                            value={[pdfViewMode]}
                            onValueChange={(vals) => {
                              const next = vals[0];
                              if (next === 'pdf' || next === 'read' || next === 'source') setPdfViewMode(next);
                            }}
                            variant="outline"
                            size="sm"
                          >
                            <ToggleGroupItem value="pdf">原件预览</ToggleGroupItem>
                            <ToggleGroupItem value="read">Markdown</ToggleGroupItem>
                            <ToggleGroupItem value="source">源码</ToggleGroupItem>
                          </ToggleGroup>
                        )}
                        {versions.length > 0 && (
                          <FilterSelect
                            label="选择文档版本"
                            value={verId ?? versions[0]?.id ?? ''}
                            options={versionOptions(versions)}
                            onValueChange={setSelVerId}
                            className="w-44"
                          />
                        )}
                        {versions.length > 1 && (
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={(e) => setSub({ kind: 'diff', trigger: e.currentTarget })}
                          >
                            <GitCompare data-icon="inline-start" aria-hidden="true" /> 对比版本
                          </Button>
                        )}
                        {manual && p.canManage && (
                          <Button variant="outline" size="sm" onClick={() => setSub({ kind: 'manual' })}>
                            编辑正文
                          </Button>
                        )}
                        {selVer &&
                          !isCurrent &&
                          p.canPublish &&
                          (isDraft ? (
                            <Button
                              size="sm"
                              disabled={publish.isPending}
                              aria-busy={publish.isPending}
                              onClick={() =>
                                publish.mutate(
                                  { documentId: doc.id, versionId: selVer.id, expectedVersionId: curVerId },
                                  toastMut('草稿已发布', () => setSelVerId(null)),
                                )
                              }
                            >
                              发布草稿
                            </Button>
                          ) : (
                            <Button
                              variant="outline"
                              size="sm"
                              disabled={rollback.isPending}
                              onClick={() => setSub({ kind: 'rollback' })}
                            >
                              设为当前版本
                            </Button>
                          ))}
                        {p.canManage && (
                          <Button variant="outline" size="sm" onClick={p.onEdit}>
                            编辑属性
                          </Button>
                        )}
                      </>
                    }
                  />
                </div>
              </div>
              {doc.sourceUrl && (
                <a
                  href={doc.sourceUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="w-fit text-xs underline underline-offset-2"
                >
                  查看来源
                </a>
              )}
              <PageSection title="标签">
                {doc.tags.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {doc.tags.map((t) => (
                      <span key={t} className="rounded-full bg-hover px-2 py-0.5 text-xs text-muted-foreground">
                        {t}
                      </span>
                    ))}
                  </div>
                ) : (
                  <EmptyState variant="idle" scale="inline" icon={<Tags aria-hidden="true" />} title="暂无标签" />
                )}
                {p.canManage && doc.status !== 'disabled' && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={tagBusy}
                    aria-busy={tagBusy}
                    onClick={() =>
                      genTags.mutate(doc.id, { onSuccess: (d) => setTagJobId(d.jobId), onError: toastError })
                    }
                  >
                    {tagBusy ? '生成中…' : doc.tags.length > 0 ? '重新生成标签' : 'AI 生成标签'}
                  </Button>
                )}
              </PageSection>
              <PageSection title="自定义元数据">
                <DocumentMetadataEditor document={doc} canManage={p.canManage} />
              </PageSection>
              <PageSection title="处理时间线">
                <DocumentProcessingTimeline baseId={doc.baseId} documentId={doc.id} />
              </PageSection>
              {isCurrent && verId && verId === doc.currentVersionId && (
                <PageSection title="摘要">
                  {editingSummary ? (
                    <div className="flex flex-col gap-2">
                      <Textarea
                        value={summaryDraft}
                        rows={4}
                        maxLength={20000}
                        disabled={updateSummary.isPending}
                        aria-label="编辑文档摘要"
                        placeholder="输入文档摘要内容…"
                        onChange={(e) => setSummaryDraft(e.target.value)}
                      />
                      <div className="flex items-center gap-2">
                        <Button
                          size="sm"
                          disabled={updateSummary.isPending}
                          aria-busy={updateSummary.isPending}
                          onClick={() => updateSummary.mutate(summaryDraft)}
                        >
                          {updateSummary.isPending ? '保存中…' : '保存摘要'}
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={updateSummary.isPending}
                          onClick={() => setEditingSummary(false)}
                        >
                          取消
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <>
                      {sumBusy && <LoadingState rows={2} />}
                      {doc.summary && <p className="whitespace-pre-wrap text-sm">{doc.summary}</p>}
                      {doc.summaryStatus === 'failed' && (
                        <p role="alert" className="text-sm text-danger">
                          {doc.summaryError ?? '摘要生成失败'}
                        </p>
                      )}
                      {!doc.summary && !sumBusy && doc.summaryStatus !== 'failed' && (
                        <EmptyState
                          variant="idle"
                          scale="inline"
                          icon={<FileText aria-hidden="true" />}
                          title="尚未生成摘要"
                        />
                      )}
                      <div className="flex flex-wrap items-center gap-2">
                        {p.canManage && doc.status !== 'disabled' && (
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={genSummary.isPending || sumBusy}
                            aria-busy={genSummary.isPending || sumBusy}
                            onClick={() => genSummary.mutate(doc.id, toastMut('已提交摘要生成'))}
                          >
                            {sumBusy
                              ? '生成中…'
                              : doc.summaryStatus === 'ready'
                                ? '重新生成'
                                : doc.summaryStatus === 'failed'
                                  ? '重试'
                                  : 'AI 生成摘要'}
                          </Button>
                        )}
                        {p.canManage && (
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={sumBusy}
                            onClick={() => {
                              setSummaryDraft(doc.summary ?? '');
                              setEditingSummary(true);
                            }}
                          >
                            <Pencil data-icon="inline-start" aria-hidden="true" />
                            编辑摘要
                          </Button>
                        )}
                        {doc.summaryGeneratedAt && (
                          <span className="text-xs text-muted-foreground">
                            更新于 {formatRelative(doc.summaryGeneratedAt)}
                          </span>
                        )}
                      </div>
                    </>
                  )}
                </PageSection>
              )}
              <PageSection title={effectiveMode === 'pdf' ? '原件预览' : '解析正文'} divided={false}>
                {!verId ? (
                  <EmptyState
                    variant="idle"
                    scale="inline"
                    icon={<FileText aria-hidden="true" />}
                    title="尚未完成解析"
                  />
                ) : effectiveMode === 'pdf' ? (
                  origPdf.isPending ? (
                    <LoadingState rows={3} />
                  ) : origPdf.isError ? (
                    <ErrorState
                      error={origPdf.error}
                      title="PDF 原件没有加载出来"
                      onRetry={() => void origPdf.refetch()}
                    />
                  ) : (
                    <BlobPdf
                      blob={origPdf.data}
                      title={doc.title}
                      className="h-[64vh] w-full rounded-card border border-line"
                    />
                  )
                ) : markdown.isPending ? (
                  <LoadingState rows={3} />
                ) : markdown.isError ? (
                  <ErrorState error={markdown.error} onRetry={() => void markdown.refetch()} />
                ) : markdown.data ? (
                  effectiveMode === 'read' ? (
                    <Markdown text={stripImageReferences(markdown.data)} />
                  ) : (
                    <CodeBlock code={markdown.data} lineNumbers maxHeight="60vh" copyable={false} />
                  )
                ) : null}
              </PageSection>
              {verId && (
                <PageSection title="图片">
                  {details.isPending ? (
                    <LoadingState rows={2} />
                  ) : details.isError ? (
                    <ErrorState error={details.error} onRetry={() => void details.refetch()} />
                  ) : !images.length ? (
                    <EmptyState
                      variant="idle"
                      scale="inline"
                      icon={<Image aria-hidden="true" />}
                      title="未提取到图片"
                    />
                  ) : (
                    <ul className="grid gap-3 sm:grid-cols-2">
                      {images.map((img) => (
                        <li key={img.name} className="flex min-w-0 flex-col gap-1">
                          <KnowledgeImage
                            versionId={verId}
                            name={img.name}
                            alt={`第 ${img.page} 页的图片 ${img.name}`}
                            className="max-h-64 w-full rounded-card border border-line object-contain"
                          />
                          <span className="truncate text-xs text-muted-foreground">
                            第 {img.page} 页 · {img.name}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </PageSection>
              )}
              <PageSection title="分块">
                {verId && !isCurrent && (
                  <p className="text-sm text-muted-foreground">历史版本只读；切回当前版本后可编辑分块。</p>
                )}
                {verId && isCurrent && p.canManage && (
                  <Button variant="outline" size="sm" className="self-start" onClick={() => setSub({ kind: 'chunk' })}>
                    <Plus data-icon="inline-start" aria-hidden="true" /> 新增分块
                  </Button>
                )}
                {!verId ? (
                  <EmptyState variant="idle" scale="inline" icon={<Layers aria-hidden="true" />} title="尚未切分分块" />
                ) : chunks.isPending ? (
                  <LoadingState rows={3} />
                ) : chunks.isError ? (
                  <ErrorState error={chunks.error} onRetry={() => void chunks.refetch()} />
                ) : !chunkItems.length ? (
                  <EmptyState variant="idle" scale="inline" icon={<Layers aria-hidden="true" />} title="尚未切分分块" />
                ) : (
                  <ul className="flex flex-col">
                    {chunkItems.map((c, i) => {
                      const loc = chunkLoc(c);
                      const role = c.metadata?.imageRole;
                      const lbl =
                        (typeof role === 'string' && role in IMG_ROLE
                          ? IMG_ROLE[role as keyof typeof IMG_ROLE]
                          : null) ?? c.kind;
                      return (
                        <li key={c.id} className="flex min-w-0 items-start gap-3 border-b py-3 last:border-b-0">
                          <span className="w-6 shrink-0 pt-0.5 text-right font-mono text-2xs text-muted-foreground">
                            {i + 1}
                          </span>
                          <div className="flex min-w-0 flex-1 flex-col gap-1">
                            <div className="flex min-w-0 flex-wrap items-center gap-2">
                              {c.heading && (
                                <span className="min-w-0 truncate text-xs font-medium text-fg">{c.heading}</span>
                              )}
                              {c.editedByUser && <StatusBadge tone="warn">人工编辑</StatusBadge>}
                              {!c.enabled && <StatusBadge tone="outline">已停用</StatusBadge>}
                              <span className="text-2xs text-muted-foreground">{loc ? `${lbl} · ${loc}` : lbl}</span>
                            </div>
                            <p className="line-clamp-3 text-sm text-muted-foreground">{c.content}</p>
                            <ChunkQuestionsEditor
                              documentId={doc.id}
                              chunk={c}
                              canEdit={Boolean(p.canManage && isCurrent)}
                            />
                          </div>
                          {p.canManage && (
                            <div className="flex shrink-0 items-center gap-1">
                              <Button
                                variant="ghost"
                                size="sm"
                                aria-label={`${c.enabled ? '停用' : '启用'}分块 ${i + 1}`}
                                disabled={toggle.isPending || !isCurrent}
                                onClick={() =>
                                  toggle.mutate(
                                    { chunkId: c.id, patch: { enabled: !c.enabled } },
                                    toastMut(c.enabled ? '分块已停用' : '分块已启用'),
                                  )
                                }
                              >
                                {c.enabled ? '停用' : '启用'}
                              </Button>
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                aria-label={`编辑分块 ${i + 1}`}
                                disabled={!isCurrent}
                                onClick={() => setSub({ kind: 'chunk', chunk: c })}
                              >
                                <Pencil />
                              </Button>
                              <Button
                                variant="destructive"
                                size="icon-sm"
                                aria-label={`删除分块 ${i + 1}`}
                                disabled={remove.isPending || !isCurrent}
                                onClick={() => setSub({ kind: 'delChunk', chunk: c })}
                              >
                                <Trash2 />
                              </Button>
                            </div>
                          )}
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
              </PageSection>
            </div>
          </div>
        </DialogShell>
      </Dialog>
      {sub?.kind === 'chunk' && (
        <ChunkDialog
          baseId={doc.baseId}
          documentId={doc.id}
          versionId={verId}
          {...(sub.chunk ? { chunk: sub.chunk } : {})}
          onClose={() => setSub(null)}
          onReload={async () => {
            await chunks.refetch({ throwOnError: true });
          }}
        />
      )}
      {sub?.kind === 'manual' && (
        <ManualDraftDialog baseId={doc.baseId} documentId={doc.id} title={doc.title} onClose={() => setSub(null)} />
      )}
      {sub?.kind === 'diff' && (
        <DocumentDiffDialog
          documentId={doc.id}
          versions={versions}
          selectedVersionId={verId}
          finalFocus={focusOf(sub.trigger)}
          onClose={() => setSub(null)}
        />
      )}
      <ConfirmDialog
        open={sub?.kind === 'rollback'}
        title="设为当前版本"
        description={selVer ? `将 v${selVer.version} 设为当前版本；线上读取会切到该版，历史版本继续保留。` : ''}
        confirmLabel="切换"
        confirmDisabled={rollback.isPending}
        onClose={() => setSub(null)}
        onConfirm={async () => {
          if (!selVer) return;
          await rollback.mutateAsync({ documentId: doc.id, versionId: selVer.id, expectedVersionId: curVerId });
          toastSuccess('已切换当前版本');
          setSelVerId(null);
          setSub(null);
        }}
      />
      {sub?.kind === 'delChunk' && (
        <ConfirmDialog
          open
          title="删除分块"
          description="删除后会生成新版本；重新解析不会恢复人工删除的分块。"
          onClose={() => setSub(null)}
          onConfirm={async () => {
            await remove.mutateAsync(sub.chunk.id);
            toastSuccess('分块已删除');
          }}
        />
      )}
    </>
  );
}
