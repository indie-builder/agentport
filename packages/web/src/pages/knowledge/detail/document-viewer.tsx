import { type KnowledgeDocument, knowledgeAudioMetadataSchema } from '@agentport/shared';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import {
  FileText,
  GitCompare,
  Image,
  Layers,
  PanelLeftDashed,
  Pencil,
  Plus,
  Tags,
  Trash2,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { CodeBlock } from '../../../components/code-block.js';
import { CursorListFooter } from '../../../components/cursor-list-footer.js';
import { DialogShell } from '../../../components/dialog-shell.js';
import {
  KnowledgeImage,
  stripImageReferences,
} from '../../../components/knowledge/knowledge-citations.js';
import {
  DocumentVersionPicker,
  ManualDraftDialog,
} from '../../../components/knowledge/knowledge-documents.js';
import {
  connectedEl,
  documentStatusLabel,
  documentStatusMap,
  isAudioMimeType,
  locatorLabel,
  onToast,
  versionLabel,
} from '../../../components/knowledge/knowledge-shared.js';
import {
  ActionConfirm,
  ListStateBoundary,
  MappedStatusBadge,
  SplitSidebarLayout,
  useActionConfirm,
} from '../../../components/list-scaffold.js';
import { Markdown } from '../../../components/markdown.js';
import { PageSection } from '../../../components/page.js';
import { ReaderToolbar } from '../../../components/reader-toolbar.js';
import { EmptyState, ErrorState, LoadingState } from '../../../components/states.js';
import { StatusBadge } from '../../../components/status-badge.js';
import { Button } from '../../../components/ui/button.js';
import { Dialog } from '../../../components/ui/dialog.js';
import { api, type KnowledgeChunk } from '../../../lib/api.js';
import { cn } from '../../../lib/cn.js';
import { useDialogClose } from '../../../lib/dialog-guard.js';
import { formatRelative } from '../../../lib/format.js';
import { knowledgeJobErrorText } from '../../../lib/knowledge-errors.js';
import * as Q from '../../../lib/queries.js';
import { toastError, toastSuccess } from '../../../lib/toast.js';
import { ChunkDialog, DocumentDiffDialog } from './document-dialogs.js';

const roleLabels: Record<string, string> = { ocr: 'OCR', caption: '图片描述', vector: '图片向量' };
function chunkLocatorLabel(c: KnowledgeChunk) {
  const loc = locatorLabel(c.locator);
  if (loc !== null) return loc;
  return c.pageFrom === null
    ? null
    : `第 ${c.pageFrom}${c.pageTo !== null && c.pageTo !== c.pageFrom ? `–${c.pageTo}` : ''} 页`;
}

export function DocumentViewer({
  document,
  documents,
  canManage,
  canPublish,
  onSelect,
  onClose,
  onEdit,
}: {
  document: KnowledgeDocument;
  documents: KnowledgeDocument[];
  canManage: boolean;
  canPublish: boolean;
  onSelect: (document: KnowledgeDocument) => void;
  onClose: () => void;
  onEdit: () => void;
}) {
  const dialog = useDialogClose(onClose);
  const versionQuery = Q.useKnowledgeDocumentVersions(document.id);
  const versions = versionQuery.versions;
  const currentVersionId = versions.find((v) => v.isCurrent)?.id ?? document.currentVersionId;
  const [selectedVersionId, setSelectedVersionId] = useState<string | null>(null);
  const versionId = selectedVersionId ?? currentVersionId;
  const selectedVersion = versions.find((v) => v.id === versionId);
  const isCurrent = versionId !== null && versionId === currentVersionId;
  useEffect(() => {
    if (
      selectedVersionId !== null &&
      versions.length > 0 &&
      !versions.some((v) => v.id === selectedVersionId)
    )
      setSelectedVersionId(null);
  }, [selectedVersionId, versions]);

  const markdown = Q.useKnowledgeMarkdown(versionId);
  const details = Q.useKnowledgeVersionDetails(versionId);
  const chunks = Q.useKnowledgeDocumentChunks(document.id, versionId);
  const rollback = Q.useRollbackKnowledgeDocument(document.baseId);
  const publish = Q.usePublishKnowledgeDocumentVersion(document.baseId);
  const generateSummary = Q.useGenerateKnowledgeDocumentSummary(document.baseId);
  const generateTags = Q.useGenerateKnowledgeDocumentTags(document.baseId);
  const [tagJobId, setTagJobId] = useState<string | null>(null);
  const tagJob = Q.useKnowledgeDocumentJob(document.baseId, document.id, tagJobId);
  const tagGenerating =
    generateTags.isPending || (tagJobId !== null && !Q.isTerminalKnowledgeJob(tagJob.data?.status));
  const toggle = Q.useUpdateKnowledgeChunk(document.baseId, document.id, versionId);
  const remove = Q.useDeleteKnowledgeChunk(document.baseId, document.id, versionId);
  const [mode, setMode] = useState<'read' | 'source'>('read');
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [chunkModal, setChunkModal] = useState<'add' | KnowledgeChunk | null>(null);
  const [manualOpen, setManualOpen] = useState(false);
  const [diffOpen, setDiffOpen] = useState(false);
  const [diffTrigger, setDiffTrigger] = useState<HTMLElement | null>(null);

  const rollbackConfirm = useActionConfirm<typeof selectedVersion>(async (ver) => {
    if (!ver) return;
    await rollback.mutateAsync({
      documentId: document.id,
      versionId: ver.id,
      expectedVersionId: currentVersionId,
    });
    toastSuccess('已切换当前版本');
    setSelectedVersionId(null);
  });
  const deleteChunkConfirm = useActionConfirm<KnowledgeChunk>(async (c) => {
    await remove.mutateAsync(c.id);
    toastSuccess('分块已删除');
  });

  const chunkItems = chunks.data?.pages.flatMap((p) => p.items) ?? [];
  const identity = document.sourcePath ?? details.data?.originalFilename ?? document.title;
  const isDraft = selectedVersion?.metadata.publication === 'draft';
  const manual = document.contentKind === 'document' && document.sourceType === 'manual';
  const audio = isAudioMimeType(document.mimeType);
  const audioMeta = selectedVersion
    ? knowledgeAudioMetadataSchema.safeParse(selectedVersion.metadata.audio)
    : null;
  const audioWithoutTime =
    audio &&
    selectedVersion !== undefined &&
    (audioMeta?.success !== true || audioMeta.data.segments.length === 0);
  const summaryVersion = isCurrent && versionId !== null && versionId === document.currentVersionId;
  const summaryBusy =
    document.summaryStatus === 'pending' || document.summaryStatus === 'generating';

  useEffect(() => {
    if (tagJobId === null || !Q.isTerminalKnowledgeJob(tagJob.data?.status)) return;
    if (tagJob.data?.status === 'succeeded') toastSuccess('标签已生成');
    else toastError(new Error(knowledgeJobErrorText(tagJob.data?.error) ?? '标签生成失败'));
    setTagJobId(null);
  }, [tagJobId, tagJob.data?.status, tagJob.data?.error]);

  const sidebar = (
    <nav
      id="knowledge-document-files"
      aria-label="知识文档"
      className="flex min-w-0 flex-col gap-0.5 md:sticky md:top-0 md:max-h-[calc(85dvh-9rem)] md:overflow-y-auto"
    >
      {documents.length === 0 ? (
        <EmptyState variant="filter" scale="inline" title="当前筛选没有文档" />
      ) : null}
      {documents.map((item) => {
        const active = item.id === document.id;
        return (
          <ButtonPrimitive
            key={item.id}
            aria-current={active ? 'true' : undefined}
            onClick={() => onSelect(item)}
            className={cn(
              'flex w-full min-w-0 flex-col gap-0.5 rounded-item px-2 py-1.5 text-left text-sm transition-colors duration-150 ease-out-soft',
              active
                ? 'bg-selected font-medium text-selected-foreground'
                : 'text-muted-foreground hover:bg-hover hover:text-fg',
            )}
          >
            <span className="truncate" title={item.title}>
              {item.title}
            </span>
            <span className="truncate text-xs">{documentStatusLabel[item.status]}</span>
          </ButtonPrimitive>
        );
      })}
    </nav>
  );

  const toolbarActions = (
    <>
      <DocumentVersionPicker
        versions={versions}
        selectedVersionId={versionId}
        onSelect={setSelectedVersionId}
      />
      {versions.length > 1 ? (
        <Button
          variant="outline"
          size="sm"
          onClick={(e) => {
            setDiffTrigger(e.currentTarget);
            setDiffOpen(true);
          }}
        >
          <GitCompare data-icon="inline-start" aria-hidden="true" /> 对比版本
        </Button>
      ) : null}
      {manual && canManage ? (
        <Button variant="outline" size="sm" onClick={() => setManualOpen(true)}>
          编辑正文
        </Button>
      ) : null}
      {selectedVersion !== undefined && !isCurrent && canPublish ? (
        isDraft ? (
          <Button
            size="sm"
            disabled={publish.isPending}
            aria-busy={publish.isPending}
            onClick={() =>
              publish.mutate(
                {
                  documentId: document.id,
                  versionId: selectedVersion.id,
                  expectedVersionId: currentVersionId,
                },
                onToast('草稿已发布', () => setSelectedVersionId(null)),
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
            onClick={() => rollbackConfirm.ask(selectedVersion)}
          >
            设为当前版本
          </Button>
        )
      ) : null}
      {canManage ? (
        <Button variant="outline" size="sm" onClick={onEdit}>
          编辑属性
        </Button>
      ) : null}
    </>
  );

  const main = (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex min-w-0 items-start gap-1">
        <Button
          variant="muted"
          size="icon"
          aria-label={sidebarOpen ? '收起文件列表' : '展开文件列表'}
          title={sidebarOpen ? '收起文件列表' : '展开文件列表'}
          aria-expanded={sidebarOpen}
          aria-controls="knowledge-document-files"
          onClick={() => setSidebarOpen((o) => !o)}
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
                <MappedStatusBadge value={document.status} map={documentStatusMap} />
                {selectedVersion ? <span>{versionLabel(selectedVersion)}</span> : null}
                {audioWithoutTime ? <span>无时码</span> : null}
                <span>{document.mimeType}</span>
                <span>{formatRelative(document.updatedAt)}</span>
              </>
            }
            {...(versionId && markdown.data !== undefined ? { mode, onModeChange: setMode } : {})}
            {...(markdown.data !== undefined
              ? { copy: { value: markdown.data, label: `复制 ${document.title}` } }
              : {})}
            {...(versionId
              ? {
                  download: {
                    href: api.knowledgeOriginalUrl(versionId),
                    label: audio ? '下载音频原件' : '下载原件',
                    text: '下载原件',
                  },
                }
              : {})}
            actions={toolbarActions}
          />
        </div>
      </div>

      {document.sourceUrl ? (
        <a
          href={document.sourceUrl}
          target="_blank"
          rel="noreferrer"
          className="w-fit text-xs underline underline-offset-2"
        >
          查看来源
        </a>
      ) : null}

      <PageSection title="标签">
        {document.tags.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {document.tags.map((t) => (
              <span
                key={t}
                className="rounded-full bg-hover px-2 py-0.5 text-xs text-muted-foreground"
              >
                {t}
              </span>
            ))}
          </div>
        ) : (
          <EmptyState
            variant="idle"
            scale="inline"
            icon={<Tags aria-hidden="true" />}
            title="暂无标签"
          />
        )}
        {canManage && document.status !== 'disabled' ? (
          <Button
            variant="outline"
            size="sm"
            disabled={tagGenerating}
            aria-busy={tagGenerating}
            onClick={() =>
              generateTags.mutate(document.id, {
                onSuccess: (d) => setTagJobId(d.jobId),
                onError: toastError,
              })
            }
          >
            {tagGenerating ? '生成中…' : document.tags.length > 0 ? '重新生成标签' : 'AI 生成标签'}
          </Button>
        ) : null}
      </PageSection>

      {summaryVersion ? (
        <PageSection title="摘要">
          {summaryBusy ? <LoadingState rows={2} /> : null}
          {document.summary ? (
            <p className="whitespace-pre-wrap text-sm">{document.summary}</p>
          ) : null}
          {document.summaryStatus === 'failed' ? (
            <p role="alert" className="text-sm text-danger">
              {document.summaryError ?? '摘要生成失败'}
            </p>
          ) : null}
          {!document.summary && !summaryBusy && document.summaryStatus !== 'failed' ? (
            <EmptyState
              variant="idle"
              scale="inline"
              icon={<FileText aria-hidden="true" />}
              title="尚未生成摘要"
            />
          ) : null}
          <div className="flex flex-wrap items-center gap-3">
            {canManage && document.status !== 'disabled' ? (
              <Button
                variant="outline"
                size="sm"
                disabled={generateSummary.isPending || summaryBusy}
                aria-busy={generateSummary.isPending || summaryBusy}
                onClick={() => generateSummary.mutate(document.id, onToast('已提交摘要生成'))}
              >
                {summaryBusy
                  ? '生成中…'
                  : document.summaryStatus === 'ready'
                    ? '重新生成'
                    : document.summaryStatus === 'failed'
                      ? '重试'
                      : '生成摘要'}
              </Button>
            ) : null}
            {document.summaryGeneratedAt ? (
              <span className="text-xs text-muted-foreground">
                生成于 {formatRelative(document.summaryGeneratedAt)}
              </span>
            ) : null}
          </div>
        </PageSection>
      ) : null}

      <PageSection title="解析正文" divided={false}>
        {!versionId ? (
          <EmptyState
            variant="idle"
            scale="inline"
            icon={<FileText aria-hidden="true" />}
            title="尚未完成解析"
          />
        ) : markdown.isPending ? (
          <LoadingState rows={3} />
        ) : markdown.isError ? (
          <ErrorState error={markdown.error} onRetry={() => void markdown.refetch()} />
        ) : markdown.data ? (
          mode === 'read' ? (
            <Markdown text={stripImageReferences(markdown.data)} />
          ) : (
            <CodeBlock code={markdown.data} lineNumbers maxHeight="60vh" copyable={false} />
          )
        ) : null}
      </PageSection>

      {versionId ? (
        <PageSection title="图片">
          <ListStateBoundary
            isLoading={details.isPending}
            error={details.isError ? details.error : undefined}
            onRetry={() => void details.refetch()}
            loadingRows={2}
            isEmpty={(details.data?.images ?? []).length === 0}
            empty={{ scale: 'inline', icon: <Image aria-hidden="true" />, title: '未提取到图片' }}
          >
            <ul className="grid gap-3 sm:grid-cols-2">
              {(details.data?.images ?? []).map((img) => (
                <li key={img.name} className="flex min-w-0 flex-col gap-1">
                  <KnowledgeImage
                    versionId={versionId}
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
          </ListStateBoundary>
        </PageSection>
      ) : null}

      <PageSection title="分块">
        {versionId && !isCurrent ? (
          <p className="text-sm text-muted-foreground">历史版本只读；切回当前版本后可编辑分块。</p>
        ) : null}
        {versionId && isCurrent && canManage ? (
          <Button
            variant="outline"
            size="sm"
            className="self-start"
            onClick={() => setChunkModal('add')}
          >
            <Plus data-icon="inline-start" aria-hidden="true" /> 新增分块
          </Button>
        ) : null}
        {!versionId ? (
          <EmptyState
            variant="idle"
            scale="inline"
            icon={<Layers aria-hidden="true" />}
            title="尚未切分分块"
          />
        ) : (
          <ListStateBoundary
            isLoading={chunks.isPending}
            error={chunks.isError ? chunks.error : undefined}
            onRetry={() => void chunks.refetch()}
            loadingRows={3}
            isEmpty={chunkItems.length === 0}
            empty={{ scale: 'inline', icon: <Layers aria-hidden="true" />, title: '尚未切分分块' }}
          >
            <ul className="flex flex-col">
              {chunkItems.map((chunk, idx) => {
                const loc = chunkLocatorLabel(chunk);
                const label =
                  (typeof chunk.metadata?.imageRole === 'string'
                    ? roleLabels[chunk.metadata.imageRole]
                    : undefined) ?? chunk.kind;
                return (
                  <li
                    key={chunk.id}
                    className="flex min-w-0 items-start gap-3 border-b py-3 last:border-b-0"
                  >
                    <span className="w-6 shrink-0 pt-0.5 text-right font-mono text-2xs text-muted-foreground">
                      {idx + 1}
                    </span>
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        {chunk.heading ? (
                          <span className="min-w-0 truncate text-xs font-medium text-fg">
                            {chunk.heading}
                          </span>
                        ) : null}
                        {chunk.editedByUser ? (
                          <StatusBadge tone="warn">人工编辑</StatusBadge>
                        ) : null}
                        {!chunk.enabled ? <StatusBadge tone="outline">已停用</StatusBadge> : null}
                        <span className="text-2xs text-muted-foreground">
                          {loc === null ? label : `${label} · ${loc}`}
                        </span>
                      </div>
                      <p className="line-clamp-3 text-sm text-muted-foreground">{chunk.content}</p>
                    </div>
                    {canManage ? (
                      <div className="flex shrink-0 items-center gap-1">
                        <Button
                          variant="ghost"
                          size="sm"
                          aria-label={`${chunk.enabled ? '停用' : '启用'}分块 ${idx + 1}`}
                          disabled={toggle.isPending || !isCurrent}
                          onClick={() =>
                            toggle.mutate(
                              { chunkId: chunk.id, patch: { enabled: !chunk.enabled } },
                              onToast(chunk.enabled ? '分块已停用' : '分块已启用'),
                            )
                          }
                        >
                          {chunk.enabled ? '停用' : '启用'}
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          aria-label={`编辑分块 ${idx + 1}`}
                          disabled={!isCurrent}
                          onClick={() => setChunkModal(chunk)}
                        >
                          <Pencil />
                        </Button>
                        <Button
                          variant="destructive"
                          size="icon-sm"
                          aria-label={`删除分块 ${idx + 1}`}
                          disabled={remove.isPending || !isCurrent}
                          onClick={() => deleteChunkConfirm.ask(chunk)}
                        >
                          <Trash2 />
                        </Button>
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </ListStateBoundary>
        )}
        {chunks.hasNextPage ? (
          <CursorListFooter query={chunks} label="分块" className="justify-start" />
        ) : null}
      </PageSection>
    </div>
  );

  return (
    <>
      <Dialog
        open={dialog.open}
        onOpenChangeComplete={dialog.onOpenChangeComplete}
        onOpenChange={(next) => (next ? undefined : dialog.close())}
      >
        <DialogShell
          title={document.title}
          className="max-h-[85dvh] max-w-275 sm:max-w-275"
          closeDisabled={toggle.isPending || remove.isPending}
        >
          {sidebarOpen ? (
            <SplitSidebarLayout sidebarWidth="320px" sidebar={sidebar}>
              {main}
            </SplitSidebarLayout>
          ) : (
            main
          )}
        </DialogShell>
      </Dialog>
      {chunkModal ? (
        <ChunkDialog
          baseId={document.baseId}
          documentId={document.id}
          versionId={versionId}
          {...(chunkModal === 'add' ? {} : { chunk: chunkModal })}
          onClose={() => setChunkModal(null)}
          onReload={async () => {
            await chunks.refetch({ throwOnError: true });
          }}
        />
      ) : null}
      {manualOpen ? (
        <ManualDraftDialog
          baseId={document.baseId}
          documentId={document.id}
          title={document.title}
          onClose={() => setManualOpen(false)}
        />
      ) : null}
      {diffOpen ? (
        <DocumentDiffDialog
          documentId={document.id}
          versions={versions}
          selectedVersionId={versionId}
          finalFocus={() => connectedEl(diffTrigger)}
          onClose={() => setDiffOpen(false)}
        />
      ) : null}
      <ActionConfirm
        state={rollbackConfirm}
        title="设为当前版本"
        description={(v) =>
          v ? `将 v${v.version} 设为当前版本；线上读取会切到该版，历史版本继续保留。` : ''
        }
        confirmLabel="切换"
        tone="default"
      />
      <ActionConfirm
        state={deleteChunkConfirm}
        title="删除分块"
        description="删除后会生成新版本；重新解析不会恢复人工删除的分块。"
      />
    </>
  );
}
