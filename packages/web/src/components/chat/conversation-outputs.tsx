import type { OutputFile, OutputRef } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { Download, FileArchive, History, Pencil } from 'lucide-react';
import { useMemo } from 'react';
import { can } from '../../lib/access.js';
import { api, errorMessage } from '../../lib/api.js';
import { cn } from '../../lib/cn.js';
import * as F from '../../lib/format.js';
import { outputPreviewKind, outputSelectionMode } from '../../lib/output-preview.js';
import * as Q from '../../lib/queries.js';
import { CodeBlock } from '../code-block.js';
import { Markdown } from '../markdown.js';
import { BlobImage } from '../media/blob-image.js';
import { BlobPdf } from '../media/blob-pdf.js';
import { PageNote } from '../page.js';
import { ReaderToolbar } from '../reader-toolbar.js';
import { ShareDialog } from '../share-dialog.js';
import { EmptyState, ErrorState, LoadingState } from '../states.js';
import { Button, buttonVariants } from '../ui/button.js';
import * as DM from '../ui/dropdown-menu.js';
import { defined } from '../ui/part-class.js';
import { listRowCls } from './chat-thread/parts.js';

export interface OutputSelection {
  runId: string;
  path: string;
  mode: 'read' | 'source';
}

const versionLabel = (i: number, createdAt: string) =>
  `${i === 0 ? '最新' : i === 1 ? '上一版' : `前 ${i} 版`} · ${F.formatDateTime(createdAt)}`;

function OutputPreview(p: {
  selection: OutputSelection;
  shownKind: ReturnType<typeof outputPreviewKind> | null;
  downloadHref: string;
  fileQuery: ReturnType<typeof Q.useOutputFile>;
  blob: ReturnType<typeof Q.useOutputBlob>;
  content: ReturnType<typeof Q.useOutputContent>;
}) {
  const err = (error: unknown, onRetry: () => void) => (
    <ErrorState error={error} title="这个文件无法在面板内预览" onRetry={onRetry} />
  );
  if (p.shownKind === null) {
    return p.fileQuery.isError ? (
      err(p.fileQuery.error, () => void p.fileQuery.refetch())
    ) : (
      <LoadingState rows={3} />
    );
  }
  if (p.shownKind === 'binary') {
    return (
      <EmptyState
        variant="idle"
        scale="panel"
        icon={<FileArchive className="size-5" aria-hidden="true" />}
        title="此格式不支持在线预览"
        description="可下载原件到本地查看。"
        action={
          <a
            href={p.downloadHref}
            download={p.selection.path.split('/').at(-1) ?? p.selection.path}
            className={buttonVariants({ variant: 'outline', size: 'sm' })}
          >
            <Download data-icon="inline-start" aria-hidden="true" />
            下载原件
          </a>
        }
      />
    );
  }
  if (p.shownKind === 'image' || p.shownKind === 'pdf') {
    if (p.blob.isError) return err(p.blob.error, () => void p.blob.refetch());
    if (p.blob.isPending) return <LoadingState rows={3} />;
    if (!p.blob.data) return null;
    return p.shownKind === 'image' ? (
      <BlobImage
        blob={p.blob.data}
        alt={p.selection.path}
        className="max-h-[50vh] w-full rounded-card border border-line object-contain"
      />
    ) : (
      <BlobPdf
        blob={p.blob.data}
        title={p.selection.path}
        className="h-[50vh] w-full rounded-card border border-line"
      />
    );
  }
  if (p.content.isPending) return <LoadingState rows={3} />;
  if (p.content.isError) return err(p.content.error, () => void p.content.refetch());
  if (!p.content.data) return null;
  const f = p.content.data.file;
  return p.selection.mode === 'read' && outputPreviewKind(f.mediaType) === 'markdown' ? (
    <Markdown text={p.content.data.content} staticContent />
  ) : (
    <CodeBlock
      code={p.content.data.content}
      maxHeight="50vh"
      copyable={false}
      json={f.mediaType === 'application/json' || /\.json$/i.test(f.path)}
    />
  );
}

export function ConversationOutputs({
  inline = false,
  conversationId,
  selection,
  onSelect,
  onFeedback,
}: {
  inline?: boolean;
  conversationId: string | null;
  selection: OutputSelection | null;
  onSelect: (selection: OutputSelection) => void;
  onFeedback: (ref: OutputRef) => void;
}) {
  const me = useQuery(Q.meQuery);
  const outputs = Q.useConversationOutputs(conversationId);
  const items = outputs.data?.items ?? null;
  const files = useMemo(() => {
    if (!items) return [];
    const latest = new Map<string, OutputFile>();
    for (const f of items) {
      const cur = latest.get(f.path);
      if (!cur || f.createdAt > cur.createdAt) latest.set(f.path, f);
    }
    return [...latest.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }, [items]);
  const versions =
    items && selection
      ? items
          .filter((f) => f.path === selection.path)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      : [];
  const meta = versions.find((f) => f.runId === selection?.runId) ?? null;
  const fileQuery = Q.useOutputFile(
    conversationId,
    selection?.runId ?? null,
    selection?.path ?? null,
    selection !== null && !outputs.isPending && meta === null,
  );
  const file = meta ?? fileQuery.data?.file ?? null;
  const kind = file ? outputPreviewKind(file.mediaType) : null;
  const isText = kind === 'markdown' || kind === 'text';
  const isMedia = kind === 'image' || kind === 'pdf';
  const content = Q.useOutputContent(
    conversationId,
    selection && isText ? selection.runId : null,
    selection && isText ? selection.path : null,
  );
  const blob = Q.useOutputBlob(
    conversationId,
    selection && isMedia ? selection.runId : null,
    selection && isMedia ? selection.path : null,
    isMedia,
  );
  const shown = content.data?.file ?? file;
  const shownKind = shown ? outputPreviewKind(shown.mediaType) : kind;
  const curVer = selection ? versions.findIndex((v) => v.runId === selection.runId) : -1;
  const verTrigger =
    curVer >= 0
      ? versionLabel(curVer, versions[curVer]?.createdAt ?? '')
      : F.formatDateTime(shown?.createdAt);
  const downloadHref = selection
    ? api.outputDownloadUrl(conversationId ?? '', selection.runId, selection.path)
    : '';

  return (
    <aside
      id={inline ? 'chat-workspace' : undefined}
      aria-label="会话成果"
      className={cn(
        'flex h-full flex-col overflow-y-auto bg-surface',
        inline ? 'border-l' : 'min-h-0 flex-1',
      )}
    >
      <div className="flex shrink-0 items-center border-b px-3 py-2.5">
        <h2 className="min-w-0 truncate text-base font-medium text-fg">会话成果</h2>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {outputs.isError && outputs.data !== undefined && (
          <PageNote
            tone="danger"
            title="刷新失败，已保留加载的内容"
            description={errorMessage(outputs.error)}
            action={
              <Button variant="outline" size="sm" onClick={() => void outputs.refetch()}>
                重试
              </Button>
            }
          />
        )}
        {conversationId !== null && outputs.isPending ? (
          <LoadingState rows={4} />
        ) : conversationId !== null && outputs.isError && outputs.data === undefined ? (
          <ErrorState error={outputs.error} onRetry={() => void outputs.refetch()} />
        ) : conversationId === null || files.length === 0 ? (
          <EmptyState
            variant="stage"
            scale="panel"
            specimen="outputs"
            title="会话成果会汇集在这里"
            description="专家生成的报告、代码与文件将自动归档，支持预览、换版与分享。"
          />
        ) : (
          <div className="grid min-w-0 gap-4">
            <div className="flex min-w-0 flex-col gap-0.5">
              <ul className="flex flex-col gap-0.5">
                {files.map((f) => {
                  const active = selection?.path === f.path;
                  return (
                    <li key={f.path}>
                      <ButtonPrimitive
                        type="button"
                        aria-current={active ? 'true' : undefined}
                        onClick={() =>
                          onSelect({
                            runId: f.runId,
                            path: f.path,
                            mode: outputSelectionMode(f.mediaType),
                          })
                        }
                        className={listRowCls(
                          active,
                          'items-start justify-between gap-2 px-2 py-1.5',
                        )}
                      >
                        <span className="min-w-0 break-words text-sm">{f.path}</span>
                        <span className="shrink-0 text-xs text-muted-foreground">
                          {F.formatRelative(f.createdAt)}
                        </span>
                      </ButtonPrimitive>
                    </li>
                  );
                })}
              </ul>
              {outputs.hasNextPage && (
                <Button
                  variant="muted"
                  size="sm"
                  className="self-start"
                  disabled={outputs.isFetchingNextPage}
                  onClick={() => void outputs.fetchNextPage()}
                >
                  {outputs.isFetchingNextPage ? '正在加载…' : '加载更多版本'}
                </Button>
              )}
            </div>
            {selection && (
              <div className="flex min-w-0 flex-col gap-2 border-t pt-3">
                <ReaderToolbar
                  identity={
                    <span className="block truncate" title={selection.path}>
                      {selection.path}
                    </span>
                  }
                  {...defined({
                    meta: shown ? <span>{F.formatBytes(shown.size)}</span> : undefined,
                    mode: shownKind === 'markdown' ? selection.mode : undefined,
                    onModeChange:
                      shownKind === 'markdown'
                        ? (mode: 'read' | 'source') => onSelect({ ...selection, mode })
                        : undefined,
                    copy:
                      shownKind !== 'binary' && content.data
                        ? { value: content.data.content, label: `复制 ${selection.path}` }
                        : undefined,
                  })}
                  download={{ href: downloadHref, label: `下载 ${selection.path}`, text: '下载' }}
                  actions={
                    <>
                      {versions.length > 1 ? (
                        <DM.DropdownMenu>
                          <DM.DropdownMenuTrigger
                            render={<Button variant="muted" size="sm" aria-label="选择版本" />}
                          >
                            <History />
                            {verTrigger}
                          </DM.DropdownMenuTrigger>
                          <DM.DropdownMenuContent align="start" className="w-44">
                            <DM.DropdownMenuRadioGroup
                              value={selection.runId}
                              onValueChange={(runId: string) => onSelect({ ...selection, runId })}
                            >
                              {versions.map((v, i) => (
                                <DM.DropdownMenuRadioItem
                                  key={v.runId}
                                  value={v.runId}
                                  closeOnSelect
                                >
                                  {versionLabel(i, v.createdAt)}
                                </DM.DropdownMenuRadioItem>
                              ))}
                            </DM.DropdownMenuRadioGroup>
                          </DM.DropdownMenuContent>
                        </DM.DropdownMenu>
                      ) : (
                        <span className="text-xs text-muted-foreground">
                          {F.formatDateTime(shown?.createdAt)}
                        </span>
                      )}
                      {can(me.data, 'conversations.share') && (
                        <ShareDialog
                          conversationId={conversationId}
                          runId={selection.runId}
                          path={selection.path}
                          createdAt={shown?.createdAt ?? null}
                        />
                      )}
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => onFeedback({ runId: selection.runId, path: selection.path })}
                      >
                        <Pencil data-icon="inline-start" />
                        基于此版本修改
                      </Button>
                    </>
                  }
                />
                <OutputPreview
                  selection={selection}
                  shownKind={shownKind}
                  downloadHref={downloadHref}
                  fileQuery={fileQuery}
                  blob={blob}
                  content={content}
                />
              </div>
            )}
          </div>
        )}
      </div>
    </aside>
  );
}
