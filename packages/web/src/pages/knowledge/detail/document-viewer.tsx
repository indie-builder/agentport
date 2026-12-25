import { knowledgeAudioMetadataSchema, type KnowledgeDocument } from '@agentport/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  FileText,
  GitCompare,
  Pencil,
  RefreshCw,
  Tags,
  X,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { CodeBlock } from '../../../components/code-block.js';
import { ConfirmDialog } from '../../../components/confirm-dialog.js';
import { FilterSelect } from '../../../components/filter-select.js';
import { DocumentMetadataEditor } from '../../../components/knowledge/document-metadata-editor.js';
import { defaultViewerTab, DocumentPreview } from '../../../components/knowledge/document-preview.js';
import { KnowledgeImage, stripImageReferences } from '../../../components/knowledge/knowledge-citations.js';
import {
  docFileType,
  documentStatusLabel,
  documentStatusTone,
  isAudioMimeType,
  toastMut,
  versionLabel,
} from '../../../components/knowledge/knowledge-common.js';
import { DocumentProcessingTimeline } from '../../../components/knowledge/processing-timeline.js';
import { LazyMarkdown as Markdown } from '../../../components/lazy-markdown.js';
import { PageSection } from '../../../components/page.js';
import { EmptyState, ErrorState, LoadingState } from '../../../components/states.js';
import { StatusBadge } from '../../../components/status-badge.js';
import { Button, buttonVariants } from '../../../components/ui/button.js';
import { Sheet, SheetClose, SheetContent, SheetTitle } from '../../../components/ui/sheet.js';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../../components/ui/tabs.js';
import { Textarea } from '../../../components/ui/textarea.js';
import { ToggleGroup, ToggleGroupItem } from '../../../components/ui/toggle-group.js';
import { api } from '../../../lib/api.js';
import { focusOf, guardedOpenChange, useDialogClose } from '../../../lib/dialog-guard.js';
import { formatBytes, formatDateTime, formatRelative } from '../../../lib/format.js';
import { knowledgeJobErrorText } from '../../../lib/knowledge-errors.js';
import { rpc } from '../../../lib/orpc.js';
import {
  isTerminalKnowledgeJob,
  knowledgeKeys,
  useGenerateKnowledgeDocumentSummary,
  useGenerateKnowledgeDocumentTags,
  useKnowledgeDocumentJob,
  useKnowledgeDocumentVersions,
  useKnowledgeMarkdown,
  useKnowledgeVersionDetails,
  usePublishKnowledgeDocumentVersion,
  useReprocessKnowledgeDocument,
  useRollbackKnowledgeDocument,
} from '../../../lib/queries.js';
import { toastError, toastSuccess } from '../../../lib/toast.js';
import {
  DocumentChunksPanel,
  DocumentDiffDialog,
  ManualDraftDialog,
  versionOptions,
} from './document-viewer-dialogs.js';
import { UploadConfirmDialog } from './upload-confirm-dialog.js';

type ViewerTab = 'preview' | 'markdown' | 'chunks' | 'meta';

export function DocumentViewer(p: {
  document: KnowledgeDocument;
  documents: KnowledgeDocument[];
  canManage: boolean;
  canPublish: boolean;
  canExecute?: boolean | undefined;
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
  const effectiveMime = details.data?.mimeType ?? doc.mimeType;
  const effectiveFilename = details.data?.originalFilename ?? doc.sourcePath ?? doc.title;

  const [tab, setTab] = useState<ViewerTab>(() => defaultViewerTab(doc.mimeType, doc.sourcePath ?? doc.title));
  const [mdMode, setMdMode] = useState<'read' | 'source'>('read');
  const [copied, setCopied] = useState(false);
  const [chunksBusy, setChunksBusy] = useState(false);

  const images = details.data?.images ?? [];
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
  const reprocess = useReprocessKnowledgeDocument(doc.baseId);

  const [editingSummary, setEditingSummary] = useState(false);
  const [summaryDraft, setSummaryDraft] = useState('');
  const genTags = useGenerateKnowledgeDocumentTags(doc.baseId);
  const [tagJobId, setTagJobId] = useState<string | null>(null);
  const toastedTagJobRef = useRef<string | null>(null);
  const tagJob = useKnowledgeDocumentJob(doc.baseId, doc.id, tagJobId);
  const tagBusy = genTags.isPending || (tagJobId !== null && !isTerminalKnowledgeJob(tagJob.data?.status));

  const [sub, setSub] = useState<
    { kind: 'manual' | 'rollback' | 'reprocess' } | { kind: 'diff'; trigger: HTMLElement | null } | null
  >(null);

  const curIdx = p.documents.findIndex((d) => d.id === doc.id);
  const prevDoc = curIdx > 0 ? p.documents[curIdx - 1] : undefined;
  const nextDoc = curIdx >= 0 && curIdx < p.documents.length - 1 ? p.documents[curIdx + 1] : undefined;

  const isDraft = selVer?.metadata.publication === 'draft';
  const manual = doc.contentKind === 'document' && doc.sourceType === 'manual';
  const audio = isAudioMimeType(effectiveMime);
  const audioParsed = selVer ? knowledgeAudioMetadataSchema.safeParse(selVer.metadata.audio) : null;
  const audioMeta = audioParsed?.success ? audioParsed.data : null;
  const sumBusy = doc.summaryStatus === 'pending' || doc.summaryStatus === 'generating';
  const busy = chunksBusy || reprocess.isPending || rollback.isPending || publish.isPending;
  const dialog = useDialogClose(p.onClose);
  const fileMeta = docFileType(doc);
  const FileIcon = fileMeta.icon;
  const canReprocess =
    Boolean(p.canExecute ?? p.canManage) &&
    !doc.disabledReason &&
    doc.status !== 'disabled' &&
    (doc.currentVersionId !== null || doc.status === 'failed');

  useEffect(() => {
    if (!tagJobId || toastedTagJobRef.current === tagJobId || !isTerminalKnowledgeJob(tagJob.data?.status)) return;
    toastedTagJobRef.current = tagJobId;
    if (tagJob.data?.status === 'succeeded') toastSuccess('标签已生成');
    else toastError(new Error(knowledgeJobErrorText(tagJob.data?.error) ?? '标签生成失败'));
  }, [tagJobId, tagJob.data?.status, tagJob.data?.error]);

  const copyMarkdown = () => {
    if (!markdown.data) return;
    void navigator.clipboard.writeText(markdown.data).then(
      () => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1800);
      },
      () => toastError(new Error('复制失败')),
    );
  };

  return (
    <>
      <Sheet
        side="right"
        open={dialog.open}
        onOpenChangeComplete={dialog.onOpenChangeComplete}
        onOpenChange={guardedOpenChange(busy, dialog.close)}
      >
        <SheetContent
          showCloseButton={false}
          className="flex h-full flex-col gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-[min(92vw,980px)]"
        >
          {/* Compact Single-Row Header */}
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line px-5 py-3">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              {p.documents.length > 1 && (
                <div className="flex shrink-0 items-center gap-0.5 border-r border-line pr-2">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    disabled={!prevDoc}
                    aria-label="上一篇文档"
                    title={prevDoc ? `上一篇：${prevDoc.title}` : '已是第一篇'}
                    onClick={() => prevDoc && p.onSelect(prevDoc)}
                  >
                    <ChevronLeft aria-hidden="true" />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    disabled={!nextDoc}
                    aria-label="下一篇文档"
                    title={nextDoc ? `下一篇：${nextDoc.title}` : '已是最后一篇'}
                    onClick={() => nextDoc && p.onSelect(nextDoc)}
                  >
                    <ChevronRight aria-hidden="true" />
                  </Button>
                  {curIdx >= 0 && (
                    <span className="px-1 font-mono text-2xs tabular-nums text-muted-foreground">
                      {curIdx + 1}/{p.documents.length}
                    </span>
                  )}
                </div>
              )}
              <span
                className="inline-flex size-7 shrink-0 items-center justify-center rounded-icon border border-line bg-sunken text-muted-foreground"
                title={fileMeta.label}
              >
                <FileIcon className="size-3.5" aria-hidden="true" />
              </span>
              <SheetTitle className="min-w-0" title={doc.title}>
                <span className="block truncate">{doc.title}</span>
              </SheetTitle>
              <StatusBadge tone={documentStatusTone[doc.status]} className="shrink-0">
                {documentStatusLabel[doc.status]}
              </StatusBadge>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              {versions.length > 0 && (
                <FilterSelect
                  label="选择文档版本"
                  value={verId ?? versions[0]?.id ?? ''}
                  options={versionOptions(versions)}
                  onValueChange={setSelVerId}
                  className="w-40"
                />
              )}
              {verId && (
                <a
                  href={api.knowledgeOriginalUrl(verId)}
                  download
                  aria-label={audio ? '下载音频原件' : '下载原件'}
                  title={audio ? '下载音频原件' : '下载原件'}
                  className={buttonVariants({ variant: 'outline', size: 'icon-sm' })}
                >
                  <Download aria-hidden="true" />
                </a>
              )}
              {canReprocess && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={reprocess.isPending}
                  onClick={() => setSub({ kind: 'reprocess' })}
                >
                  <RefreshCw data-icon="inline-start" aria-hidden="true" />
                  重新解析
                </Button>
              )}
              <SheetClose
                disabled={busy}
                render={<Button variant="ghost" size="icon-sm" aria-label="关闭" className="-mr-1.5" />}
              >
                <X className="size-3.5" aria-hidden="true" />
              </SheetClose>
            </div>
          </div>

          {/* 4 Segmented Tabs — Zero-Scroll to Content */}
          <Tabs
            value={tab}
            onValueChange={(next) => {
              if (next === 'preview' || next === 'markdown' || next === 'chunks' || next === 'meta') setTab(next);
            }}
            className="flex min-h-0 flex-1 flex-col gap-0"
          >
            <div className="flex shrink-0 items-center justify-between gap-3 border-b border-line px-5 py-2">
              <TabsList variant="default" aria-label="文档查看方式">
                <TabsTrigger value="preview" padding="sm">
                  原件预览
                </TabsTrigger>
                <TabsTrigger value="markdown" padding="sm">
                  解析正文
                </TabsTrigger>
                <TabsTrigger value="chunks" padding="sm">
                  分块管理 ({doc.chunkCount})
                </TabsTrigger>
                <TabsTrigger value="meta" padding="sm">
                  属性与时间线
                </TabsTrigger>
              </TabsList>

              <div className="hidden items-center gap-2 text-xs text-muted-foreground sm:flex">
                <span>{fileMeta.label}</span>
                <span>·</span>
                <span className="tabular-nums">{formatBytes(doc.sizeBytes)}</span>
                <span>·</span>
                <span title={formatDateTime(doc.updatedAt)}>{formatRelative(doc.updatedAt)}</span>
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4">
              <TabsContent value="preview" className="min-w-0">
                {!verId ? (
                  <EmptyState
                    variant="idle"
                    scale="section"
                    icon={<FileText aria-hidden="true" />}
                    title="尚未完成解析"
                    description="文档解析完成后可在此预览原件或结构化正文。"
                  />
                ) : (
                  <DocumentPreview
                    versionId={verId}
                    document={doc}
                    mimeType={effectiveMime}
                    originalFilename={effectiveFilename}
                    sizeBytes={details.data?.sizeBytes ?? doc.sizeBytes}
                    audioMeta={audioMeta}
                    markdown={markdown.data}
                    onSwitchToMarkdown={() => setTab('markdown')}
                  />
                )}
              </TabsContent>

              <TabsContent value="markdown" className="min-w-0">
                <div className="flex min-w-0 flex-col gap-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      {verId && markdown.data !== undefined && (
                        <ToggleGroup
                          aria-label="正文显示模式"
                          multiple={false}
                          value={[mdMode]}
                          onValueChange={(vals) => {
                            const next = vals[0];
                            if (next === 'read' || next === 'source') setMdMode(next);
                          }}
                          variant="outline"
                          size="sm"
                        >
                          <ToggleGroupItem value="read">Markdown</ToggleGroupItem>
                          <ToggleGroupItem value="source">源码</ToggleGroupItem>
                        </ToggleGroup>
                      )}
                      {doc.sourceUrl && (
                        <a
                          href={doc.sourceUrl}
                          target="_blank"
                          rel="noreferrer"
                          className={buttonVariants({ variant: 'ghost', size: 'sm' })}
                        >
                          <ExternalLink data-icon="inline-start" aria-hidden="true" />
                          查看来源
                        </a>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5">
                      {manual && p.canManage && (
                        <Button variant="outline" size="sm" onClick={() => setSub({ kind: 'manual' })}>
                          <Pencil data-icon="inline-start" aria-hidden="true" />
                          编辑正文
                        </Button>
                      )}
                      {markdown.data !== undefined && (
                        <Button variant="outline" size="sm" onClick={copyMarkdown}>
                          {copied ? (
                            <Check data-icon="inline-start" aria-hidden="true" />
                          ) : (
                            <Copy data-icon="inline-start" aria-hidden="true" />
                          )}
                          {copied ? '已复制' : '复制全文'}
                        </Button>
                      )}
                    </div>
                  </div>

                  {!verId ? (
                    <EmptyState
                      variant="idle"
                      scale="section"
                      icon={<FileText aria-hidden="true" />}
                      title="尚未完成解析"
                    />
                  ) : markdown.isPending ? (
                    <LoadingState rows={5} />
                  ) : markdown.isError ? (
                    <ErrorState error={markdown.error} onRetry={() => void markdown.refetch()} />
                  ) : markdown.data ? (
                    mdMode === 'read' ? (
                      <Markdown text={stripImageReferences(markdown.data)} />
                    ) : (
                      <CodeBlock code={markdown.data} lineNumbers maxHeight="calc(100dvh - 15rem)" copyable={false} />
                    )
                  ) : (
                    <EmptyState
                      variant="idle"
                      scale="section"
                      icon={<FileText aria-hidden="true" />}
                      title="当前版本无文本内容"
                    />
                  )}

                  {verId && images.length > 0 && (
                    <PageSection title={`提取图片（${images.length}）`}>
                      <ul className="grid gap-3 sm:grid-cols-2">
                        {images.map((img) => (
                          <li key={img.name} className="flex min-w-0 flex-col gap-1">
                            <KnowledgeImage
                              versionId={verId}
                              name={img.name}
                              alt={`第 ${img.page} 页的图片 ${img.name}`}
                              className="max-h-56 w-full rounded-card border border-line object-contain"
                            />
                            <span className="truncate text-xs text-muted-foreground">
                              第 {img.page} 页 · {img.name}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </PageSection>
                  )}
                </div>
              </TabsContent>

              <TabsContent value="chunks" className="min-w-0">
                <DocumentChunksPanel
                  baseId={doc.baseId}
                  documentId={doc.id}
                  versionId={verId}
                  isCurrent={isCurrent}
                  canManage={p.canManage}
                  onBusyChange={setChunksBusy}
                />
              </TabsContent>

              <TabsContent value="meta" className="min-w-0">
                <div className="flex min-w-0 flex-col gap-6">
                  <PageSection
                    title="标签"
                    divided={false}
                    actions={
                      p.canManage ? (
                        <Button variant="outline" size="sm" onClick={p.onEdit}>
                          编辑属性
                        </Button>
                      ) : undefined
                    }
                  >
                    {doc.tags.length > 0 ? (
                      <div className="flex flex-wrap items-center gap-1.5">
                        {doc.tags.map((t) => (
                          <span key={t} className="rounded-tag bg-chip px-2 py-0.5 text-xs text-fg">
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
                        className="self-start"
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
                          {doc.summary && <p className="whitespace-pre-wrap text-sm text-fg">{doc.summary}</p>}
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
                                className="self-start"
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
                                className="self-start"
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

                  <PageSection title="自定义元数据">
                    <DocumentMetadataEditor document={doc} canManage={p.canManage} />
                  </PageSection>

                  <PageSection
                    title={`版本历史（${versions.length}）`}
                    actions={
                      <div className="flex flex-wrap items-center gap-1.5">
                        {versions.length > 1 && (
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={(e) => setSub({ kind: 'diff', trigger: e.currentTarget })}
                          >
                            <GitCompare data-icon="inline-start" aria-hidden="true" />
                            对比版本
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
                      </div>
                    }
                  >
                    {versions.length === 0 ? (
                      <EmptyState
                        variant="idle"
                        scale="inline"
                        icon={<FileText aria-hidden="true" />}
                        title="暂无版本记录"
                      />
                    ) : (
                      <ul className="divide-y divide-line rounded-item border border-line bg-surface">
                        {versions.map((v) => {
                          const selected = v.id === verId;
                          return (
                            <li key={v.id} className="flex items-center justify-between gap-3 px-3 py-2 text-xs">
                              <button
                                type="button"
                                onClick={() => setSelVerId(v.id)}
                                className="flex min-w-0 flex-1 items-center gap-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              >
                                <span className={selected ? 'font-medium text-fg' : 'text-muted-foreground'}>
                                  {versionLabel(v)}
                                </span>
                                {v.isCurrent && <StatusBadge tone="success">当前</StatusBadge>}
                                {v.metadata.publication === 'draft' && <StatusBadge tone="warn">草稿</StatusBadge>}
                              </button>
                              <span className="shrink-0 tabular-nums text-muted-foreground">
                                {formatBytes(v.sizeBytes)} · {formatRelative(v.createdAt)}
                              </span>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </PageSection>

                  <PageSection title="处理时间线">
                    <DocumentProcessingTimeline baseId={doc.baseId} documentId={doc.id} />
                  </PageSection>
                </div>
              </TabsContent>
            </div>
          </Tabs>
        </SheetContent>
      </Sheet>

      {sub?.kind === 'reprocess' && (
        <UploadConfirmDialog
          mode="reprocess"
          document={doc}
          pending={reprocess.isPending}
          onConfirmReprocess={async (overrides) => {
            await reprocess.mutateAsync({ documentId: doc.id, overrides });
            toastSuccess('已提交重新解析任务');
          }}
          onClose={() => setSub(null)}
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
    </>
  );
}
