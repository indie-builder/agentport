import { useQueryClient } from '@tanstack/react-query';
import { FileText, GitCompare, History } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { KnowledgeWikiVersion } from '../../../lib/api.js';
import { useDialogClose } from '../../../lib/dialog-guard.js';
import { formatDateTime, formatRelative } from '../../../lib/format.js';
import {
  knowledgeKeys,
  useGenerateKnowledgeWikiPage,
  useKnowledgeJobs,
  useKnowledgeWikiPage,
  useLoadOlderKnowledgeWikiVersions,
  usePublishKnowledgeWikiVersion,
  useRollbackKnowledgeWikiPage,
} from '../../../lib/queries.js';
import { toastError, toastSuccess } from '../../../lib/toast.js';
import { CodeBlock } from '../../code-block.js';
import { ConfirmDialog } from '../../confirm-dialog.js';
import { DialogShell } from '../../dialog-shell.js';
import { MappedStatusBadge } from '../../list-scaffold.js';
import { Markdown } from '../../markdown.js';
import { PageNote, PageSection } from '../../page.js';
import { ReaderToolbar } from '../../reader-toolbar.js';
import { EmptyState, ErrorState, LoadingState } from '../../states.js';
import { StatusBadge } from '../../status-badge.js';
import { Button } from '../../ui/button.js';
import { Dialog } from '../../ui/dialog.js';
import { Field, FieldLabel } from '../../ui/field.js';
import { Input } from '../../ui/input.js';
import { Progress, ProgressIndicator, ProgressTrack, ProgressValue } from '../../ui/progress.js';
import { jobStatusLabel, pageStatusMap } from '../knowledge-shared.js';
import { WikiDiffDialog, WikiOrganizeDialog } from './wiki-dialogs.js';
import { WikiLinks, type WikiPageSummary } from './wiki-links.js';
import { WikiMarkdownDialog } from './wiki-markdown-dialog.js';

export function WikiPageEditor({
  baseId,
  caps,
  pageId,
  pages,
  onSelect,
}: {
  baseId: string;
  caps: { content: boolean; execute: boolean; publish: boolean };
  pageId: string;
  pages: WikiPageSummary[];
  onSelect: (pageId: string) => void;
}) {
  const detail = useKnowledgeWikiPage(pageId);
  const generate = useGenerateKnowledgeWikiPage();
  const publish = usePublishKnowledgeWikiVersion(baseId);
  const rollback = useRollbackKnowledgeWikiPage(baseId);
  const loadOlder = useLoadOlderKnowledgeWikiVersions();
  const jobs = useKnowledgeJobs(baseId);
  const client = useQueryClient();
  const [instruction, setInstruction] = useState('');
  const [mode, setMode] = useState<'read' | 'source'>('read');
  const [generateJobId, setGenerateJobId] = useState<string | null>(null);
  const settledJobRef = useRef<string | null>(null);
  const [versionAction, setVersionAction] = useState<{
    kind: 'publish' | 'rollback';
    version: KnowledgeWikiVersion;
  } | null>(null);
  const [previewing, setPreviewing] = useState<KnowledgeWikiVersion | null>(null);
  const previewDialog = useDialogClose(() => setPreviewing(null), previewing !== null);
  const [editing, setEditing] = useState<{ versionId: string | null; markdown: string } | null>(
    null,
  );
  const [organizing, setOrganizing] = useState(false);
  const [diffPair, setDiffPair] = useState<{ from: string; to: string } | null>(null);
  const [olderVersions, setOlderVersions] = useState<KnowledgeWikiVersion[]>([]);
  const [olderCursor, setOlderCursor] = useState<string | null | undefined>(undefined);
  const pending = generate.isPending || publish.isPending || rollback.isPending;
  const page = detail.data;
  const versions = [...(page?.versions ?? []), ...olderVersions];
  const currentVersion = versions.find((v) => v.id === page?.currentVersionId);
  const hasCurrent = page?.currentVersionId !== null && page?.currentVersionId !== undefined;
  const displayVersion = currentVersion ?? (hasCurrent ? undefined : versions[0]);
  const nextCursor = olderCursor === undefined ? page?.nextCursor : olderCursor;
  const currentOutsidePage =
    hasCurrent && currentVersion === undefined && nextCursor !== null && nextCursor !== undefined;
  const generateJob = generateJobId ? jobs.data?.find((j) => j.id === generateJobId) : undefined;

  useEffect(() => {
    if (!generateJob || !generateJobId || settledJobRef.current === generateJobId) return;
    if (
      generateJob.status !== 'succeeded' &&
      generateJob.status !== 'failed' &&
      generateJob.status !== 'cancelled'
    ) {
      return;
    }
    settledJobRef.current = generateJobId;
    void client.invalidateQueries({ queryKey: knowledgeKeys.wikiPage(pageId) });
    void client.invalidateQueries({ queryKey: knowledgeKeys.wikiPages(baseId) });
    void client.invalidateQueries({ queryKey: knowledgeKeys.wikiLinks(pageId) });
  }, [baseId, client, generateJob, generateJobId, pageId]);

  useEffect(() => {
    if (!currentOutsidePage || nextCursor === null || nextCursor === undefined) return;
    if (loadOlder.isPending || loadOlder.isError) return;
    loadOlder.mutate(
      { pageId, cursor: nextCursor },
      {
        onSuccess: (result) => {
          setOlderVersions((prev) => [...prev, ...result.items]);
          setOlderCursor(result.nextCursor);
        },
        onError: toastError,
      },
    );
  }, [currentOutsidePage, loadOlder, nextCursor, pageId]);

  if (detail.isPending) return <LoadingState rows={4} />;
  if (!page) {
    return detail.isError ? (
      <ErrorState error={detail.error} onRetry={() => void detail.refetch()} />
    ) : null;
  }

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {detail.isError ? (
        <ErrorState
          title="Wiki 页面没有刷新成功"
          error={detail.error}
          onRetry={() => void detail.refetch()}
        />
      ) : null}
      <ReaderToolbar
        identity={
          <span className="block truncate" title={page.title}>
            {page.title}
          </span>
        }
        meta={
          <>
            <MappedStatusBadge value={page.status} map={pageStatusMap} />
            {hasCurrent ? null : <StatusBadge tone="warn">草稿预览</StatusBadge>}
            {hasCurrent && versions[0] && versions[0].id !== page.currentVersionId ? (
              <StatusBadge tone="outline">有版本未设为当前</StatusBadge>
            ) : null}
            <span>{formatRelative(page.updatedAt)}</span>
          </>
        }
        {...(displayVersion ? { mode, onModeChange: setMode } : {})}
        {...(displayVersion
          ? { copy: { value: displayVersion.markdown, label: `复制 ${page.title}` } }
          : {})}
        actions={
          <>
            {caps.publish ? (
              <>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={pending}
                  onClick={() => setOrganizing(true)}
                >
                  组织
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={pending}
                  onClick={() =>
                    setEditing(
                      versions[0]
                        ? { versionId: versions[0].id, markdown: versions[0].markdown }
                        : { versionId: null, markdown: '' },
                    )
                  }
                >
                  编辑正文
                </Button>
              </>
            ) : null}
            {caps.execute ? (
              <Button
                size="sm"
                disabled={pending}
                aria-busy={generate.isPending}
                onClick={() =>
                  generate.mutate(
                    { pageId, ...(instruction.trim() ? { instruction: instruction.trim() } : {}) },
                    {
                      onSuccess: (result) => {
                        setGenerateJobId(result.jobId);
                        void client.invalidateQueries({ queryKey: knowledgeKeys.jobs(baseId) });
                        toastSuccess('已提交生成任务');
                      },
                      onError: toastError,
                    },
                  )
                }
              >
                {hasCurrent ? '重新生成' : '生成草稿'}
              </Button>
            ) : null}
          </>
        }
      />
      {generateJob ? (
        <PageNote
          title={`生成任务 ${jobStatusLabel[generateJob.status]}`}
          {...(generateJob.step ? { description: generateJob.step } : {})}
          action={
            <Progress
              value={generateJob.progress}
              gap="md"
              aria-label="生成任务进度"
              className="w-44 grid-cols-[minmax(0,1fr)_auto] items-center"
            >
              <ProgressTrack className="col-span-1">
                <ProgressIndicator />
              </ProgressTrack>
              <ProgressValue>进度 {generateJob.progress}%</ProgressValue>
            </Progress>
          }
        />
      ) : null}
      <Field className="gap-1.5">
        <FieldLabel htmlFor="wiki-instruction">生成指令</FieldLabel>
        <Input
          id="wiki-instruction"
          value={instruction}
          disabled={pending}
          onChange={(e) => setInstruction(e.target.value)}
          placeholder="可选，说明这次生成要补充什么"
        />
      </Field>
      {displayVersion ? (
        mode === 'read' ? (
          <Markdown text={displayVersion.markdown} />
        ) : (
          <CodeBlock code={displayVersion.markdown} lineNumbers maxHeight="60vh" copyable={false} />
        )
      ) : currentOutsidePage ? (
        <LoadingState rows={3} />
      ) : hasCurrent ? (
        <p role="alert" className="text-xs text-danger">
          当前发布版本已不可读。
        </p>
      ) : (
        <EmptyState
          variant="idle"
          scale="inline"
          icon={<FileText aria-hidden="true" />}
          title="还没有正文"
        />
      )}
      <WikiLinks pageId={pageId} pages={pages} onSelect={onSelect} />
      <PageSection title="版本" divided>
        {versions.length === 0 && !hasCurrent ? (
          <EmptyState
            variant="idle"
            scale="inline"
            icon={<History aria-hidden="true" />}
            title="还没有版本"
          />
        ) : null}
        <ul className="flex flex-col">
          {versions.map((version, index) => {
            const older = versions[index + 1];
            const isCurrent = version.id === page.currentVersionId;
            return (
              <li
                key={version.id}
                className="flex flex-wrap items-center gap-2 border-b py-2 text-xs last:border-b-0"
              >
                <span className="font-mono text-fg">v{version.version}</span>
                <span className="text-muted-foreground">
                  {version.generatedBy === 'sdk' ? version.model : '人工编辑'}
                </span>
                <span className="text-muted-foreground">{formatDateTime(version.createdAt)}</span>
                <span className="text-2xs text-muted-foreground">
                  {version.sourceChunkIds.length} 个来源
                </span>
                <StatusBadge tone={isCurrent ? 'success' : 'outline'}>
                  {isCurrent ? '当前发布' : '未设为当前版本'}
                </StatusBadge>
                <div className="ml-auto flex flex-wrap items-center gap-1">
                  <Button variant="ghost" size="sm" onClick={() => setPreviewing(version)}>
                    预览
                  </Button>
                  {isCurrent ? null : (
                    <>
                      {older ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => setDiffPair({ from: older.id, to: version.id })}
                        >
                          <GitCompare data-icon="inline-start" aria-hidden="true" /> 对比上一版
                        </Button>
                      ) : null}
                      {caps.publish ? (
                        <>
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={pending}
                            onClick={() => setVersionAction({ kind: 'publish', version })}
                          >
                            发布此版本
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={pending}
                            onClick={() => setVersionAction({ kind: 'rollback', version })}
                          >
                            回退到此版本
                          </Button>
                        </>
                      ) : null}
                    </>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
        {nextCursor ? (
          <Button
            variant="outline"
            size="sm"
            className="self-start"
            disabled={loadOlder.isPending}
            aria-busy={loadOlder.isPending}
            onClick={() =>
              loadOlder.mutate(
                { pageId, cursor: nextCursor },
                {
                  onSuccess: (result) => {
                    setOlderVersions((prev) => [...prev, ...result.items]);
                    setOlderCursor(result.nextCursor);
                  },
                  onError: toastError,
                },
              )
            }
          >
            {loadOlder.isPending ? '加载中…' : '加载更早版本'}
          </Button>
        ) : null}
      </PageSection>
      <ConfirmDialog
        open={versionAction !== null}
        title={versionAction?.kind === 'publish' ? '发布 Wiki 版本' : '回退 Wiki 版本'}
        description={
          !versionAction
            ? ''
            : versionAction.kind === 'publish'
              ? `将 v${versionAction.version.version} 设为当前发布版本；当前版本与历史版本都保留。`
              : `将把 v${versionAction.version.version} 的内容复制成新的当前版本；历史版本保留。来源失效时不会回退。`
        }
        confirmLabel={versionAction?.kind === 'publish' ? '发布' : '回退'}
        confirmDisabled={pending}
        tone={versionAction?.kind === 'publish' ? 'default' : 'danger'}
        onClose={() => setVersionAction(null)}
        onConfirm={async () => {
          if (!versionAction) return;
          if (versionAction.kind === 'publish') {
            await publish.mutateAsync({ pageId, versionId: versionAction.version.id });
            toastSuccess('已发布');
          } else {
            await rollback.mutateAsync({ pageId, versionId: versionAction.version.id });
            toastSuccess('已回退');
          }
          void client.invalidateQueries({ queryKey: knowledgeKeys.wikiLinks(pageId) });
        }}
      />
      {previewing ? (
        <Dialog
          open={previewDialog.open}
          onOpenChange={(next) => (next ? undefined : previewDialog.close())}
          onOpenChangeComplete={previewDialog.onOpenChangeComplete}
        >
          <DialogShell title={`预览 v${previewing.version}`} className="max-w-215 sm:max-w-215">
            <Markdown text={previewing.markdown} />
          </DialogShell>
        </Dialog>
      ) : null}
      {editing ? (
        <WikiMarkdownDialog
          baseId={baseId}
          pageId={pageId}
          expectedVersion={editing.versionId}
          markdown={editing.markdown}
          onClose={() => setEditing(null)}
          onReload={async () => {
            await detail.refetch({ throwOnError: true });
          }}
        />
      ) : null}
      {organizing ? (
        <WikiOrganizeDialog
          baseId={baseId}
          page={page}
          pages={pages}
          onClose={() => setOrganizing(false)}
        />
      ) : null}
      {diffPair ? (
        <WikiDiffDialog
          pageId={pageId}
          fromVersionId={diffPair.from}
          toVersionId={diffPair.to}
          onClose={() => setDiffPair(null)}
        />
      ) : null}
    </div>
  );
}
