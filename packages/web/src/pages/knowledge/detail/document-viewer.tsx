import { type KnowledgeDocument, knowledgeAudioMetadataSchema } from '@agentport/shared';
import { GitCompare, PanelLeftDashed } from 'lucide-react';
import { useEffect, useState } from 'react';
import { ConfirmDialog } from '../../../components/confirm-dialog.js';
import { DialogShell } from '../../../components/dialog-shell.js';
import {
  DocumentVersionPicker,
  ManualDraftDialog,
} from '../../../components/knowledge/knowledge-documents.js';
import {
  documentStatusMap,
  isAudioMimeType,
  versionLabel,
} from '../../../components/knowledge/knowledge-shared.js';
import { MappedStatusBadge, SplitSidebarLayout } from '../../../components/list-scaffold.js';
import { ReaderToolbar } from '../../../components/reader-toolbar.js';
import { Button } from '../../../components/ui/button.js';
import { Dialog } from '../../../components/ui/dialog.js';
import { api, type KnowledgeChunk } from '../../../lib/api.js';
import { useDialogClose } from '../../../lib/dialog-guard.js';
import { formatRelative } from '../../../lib/format.js';
import { knowledgeJobErrorText } from '../../../lib/knowledge-errors.js';
import {
  isTerminalKnowledgeJob,
  useDeleteKnowledgeChunk,
  useGenerateKnowledgeDocumentSummary,
  useGenerateKnowledgeDocumentTags,
  useKnowledgeDocumentChunks,
  useKnowledgeDocumentJob,
  useKnowledgeDocumentVersions,
  useKnowledgeMarkdown,
  useKnowledgeVersionDetails,
  usePublishKnowledgeDocumentVersion,
  useRollbackKnowledgeDocument,
  useUpdateKnowledgeChunk,
} from '../../../lib/queries.js';
import { toastError, toastSuccess } from '../../../lib/toast.js';
import { ChunkDialog, DocumentDiffDialog } from './document-chunk-dialog.js';
import {
  DocumentChunksSection,
  DocumentImagesSection,
  DocumentMarkdownSection,
  DocumentSidebarNav,
  DocumentTagsAndSummary,
} from './document-viewer-sections.js';

export function DocumentViewer({
  document,
  documents,
  canManage,
  canPublish,
  onSelect,
  onClose: onClosed,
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
  const dialog = useDialogClose(onClosed);
  const onClose = dialog.close;
  const versionQuery = useKnowledgeDocumentVersions(document.id);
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
    ) {
      setSelectedVersionId(null);
    }
  }, [selectedVersionId, versions]);

  const markdown = useKnowledgeMarkdown(versionId);
  const details = useKnowledgeVersionDetails(versionId);
  const chunks = useKnowledgeDocumentChunks(document.id, versionId);
  const rollback = useRollbackKnowledgeDocument(document.baseId);
  const publish = usePublishKnowledgeDocumentVersion(document.baseId);
  const generateSummary = useGenerateKnowledgeDocumentSummary(document.baseId);
  const generateTags = useGenerateKnowledgeDocumentTags(document.baseId);
  const [tagJobId, setTagJobId] = useState<string | null>(null);
  const tagJob = useKnowledgeDocumentJob(document.baseId, document.id, tagJobId);
  const tagGenerating =
    generateTags.isPending || (tagJobId !== null && !isTerminalKnowledgeJob(tagJob.data?.status));
  const toggle = useUpdateKnowledgeChunk(document.baseId, document.id, versionId);
  const remove = useDeleteKnowledgeChunk(document.baseId, document.id, versionId);
  const [mode, setMode] = useState<'read' | 'source'>('read');
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [chunkModal, setChunkModal] = useState<'add' | KnowledgeChunk | null>(null);
  const [deleting, setDeleting] = useState<KnowledgeChunk | null>(null);
  const [manualOpen, setManualOpen] = useState(false);
  const [confirmRollback, setConfirmRollback] = useState(false);
  const [diffOpen, setDiffOpen] = useState(false);
  const [diffTrigger, setDiffTrigger] = useState<HTMLElement | null>(null);
  const chunkItems = chunks.data?.pages.flatMap((page) => page.items) ?? [];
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

  useEffect(() => {
    if (tagJobId === null || !isTerminalKnowledgeJob(tagJob.data?.status)) return;
    if (tagJob.data?.status === 'succeeded') toastSuccess('标签已生成');
    else toastError(new Error(knowledgeJobErrorText(tagJob.data?.error) ?? '标签生成失败'));
    setTagJobId(null);
  }, [tagJobId, tagJob.data?.status, tagJob.data?.error]);

  const sidebar = (
    <DocumentSidebarNav documents={documents} activeId={document.id} onSelect={onSelect} />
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
          onClick={() => setSidebarOpen((open) => !open)}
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
            actions={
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
                          {
                            onSuccess: () => {
                              toastSuccess('草稿已发布');
                              setSelectedVersionId(null);
                            },
                            onError: toastError,
                          },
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
                      onClick={() => setConfirmRollback(true)}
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
            }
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

      <DocumentTagsAndSummary
        document={document}
        canManage={canManage}
        summaryVersion={summaryVersion}
        tagGenerating={tagGenerating}
        summaryGenerating={generateSummary.isPending}
        onGenerateTags={() =>
          generateTags.mutate(document.id, {
            onSuccess: (data) => setTagJobId(data.jobId),
            onError: toastError,
          })
        }
        onGenerateSummary={() =>
          generateSummary.mutate(document.id, {
            onSuccess: () => toastSuccess('已提交摘要生成'),
            onError: toastError,
          })
        }
      />

      <DocumentMarkdownSection
        versionId={versionId}
        mode={mode}
        markdown={markdown.data}
        isPending={markdown.isPending}
        isError={markdown.isError}
        error={markdown.error}
        onRetry={() => void markdown.refetch()}
      />

      {versionId ? (
        <DocumentImagesSection
          versionId={versionId}
          images={details.data?.images ?? []}
          isPending={details.isPending}
          isError={details.isError}
          error={details.error}
          onRetry={() => void details.refetch()}
        />
      ) : null}

      <DocumentChunksSection
        versionId={versionId}
        isCurrent={isCurrent}
        canManage={canManage}
        chunks={chunkItems}
        isPending={chunks.isPending}
        isError={chunks.isError}
        error={chunks.error}
        hasNextPage={chunks.hasNextPage}
        isFetchingNextPage={chunks.isFetchingNextPage}
        togglePending={toggle.isPending}
        deletePending={remove.isPending}
        onRetry={() => void chunks.refetch()}
        onFetchNext={() => void chunks.fetchNextPage()}
        onAdd={() => setChunkModal('add')}
        onToggle={(chunk) =>
          toggle.mutate(
            { chunkId: chunk.id, patch: { enabled: !chunk.enabled } },
            {
              onSuccess: () => toastSuccess(chunk.enabled ? '分块已停用' : '分块已启用'),
              onError: toastError,
            },
          )
        }
        onEdit={(chunk) => setChunkModal(chunk)}
        onDelete={setDeleting}
      />
    </div>
  );

  return (
    <>
      <Dialog
        open={dialog.open}
        onOpenChangeComplete={dialog.onOpenChangeComplete}
        onOpenChange={(next) => (next ? undefined : onClose())}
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
          finalFocus={() => (diffTrigger?.isConnected ? diffTrigger : null)}
          onClose={() => setDiffOpen(false)}
        />
      ) : null}
      <ConfirmDialog
        open={confirmRollback}
        title="设为当前版本"
        description={
          selectedVersion
            ? `将 v${selectedVersion.version} 设为当前版本；线上读取会切到该版，历史版本继续保留。`
            : ''
        }
        confirmLabel="切换"
        confirmDisabled={rollback.isPending}
        onClose={() => setConfirmRollback(false)}
        onConfirm={async () => {
          if (!selectedVersion) return;
          await rollback.mutateAsync({
            documentId: document.id,
            versionId: selectedVersion.id,
            expectedVersionId: currentVersionId,
          });
          toastSuccess('已切换当前版本');
          setSelectedVersionId(null);
          setConfirmRollback(false);
        }}
      />
      {deleting ? (
        <ConfirmDialog
          open
          title="删除分块"
          description="删除后会生成新版本；重新解析不会恢复人工删除的分块。"
          onClose={() => setDeleting(null)}
          onConfirm={async () => {
            await remove.mutateAsync(deleting.id);
            toastSuccess('分块已删除');
          }}
        />
      ) : null}
    </>
  );
}
