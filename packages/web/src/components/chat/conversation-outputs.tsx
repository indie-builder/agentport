import type { OutputFile, OutputRef } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { Download, FileArchive, History, Link2, LoaderCircle, Pencil } from 'lucide-react';
import { useMemo } from 'react';

import { can } from '../../lib/access.js';
import { api } from '../../lib/api.js';
import { copyTextToClipboard } from '../../lib/chat-steering.js';
import { cn } from '../../lib/cn.js';
import * as F from '../../lib/format.js';
import { outputPreviewKind, outputSelectionMode } from '../../lib/output-preview.js';
import * as Q from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { CodeBlock } from '../code-block.js';
import { LazyMarkdown as Markdown } from '../lazy-markdown.js';
import { BlobImage } from '../media/blob-image.js';
import { BlobPdf } from '../media/blob-pdf.js';
import { ReaderToolbar } from '../reader-toolbar.js';
import { ShareDialog } from '../share-dialog.js';
import { EmptyState, ErrorState, LoadingState } from '../states.js';
import { Button, buttonVariants } from '../ui/button.js';
import * as DM from '../ui/dropdown-menu.js';
import { defined } from '../ui/part-class.js';
import { listRowCls, StaleNote } from './chat-thread/parts.js';

export interface OutputSelection {
  runId: string;
  path: string;
  mode: 'read' | 'source';
}

type QueryLike<T> = {
  isPending: boolean;
  isError: boolean;
  error: unknown;
  data: T | undefined;
  refetch: () => Promise<unknown>;
};

const MEDIA_CLS = 'w-full rounded-card border border-line';
const versionLabel = (i: number, createdAt: string) =>
  `${i === 0 ? '最新' : i === 1 ? '上一版' : `前 ${i} 版`} · ${F.formatDateTime(createdAt)}`;

export function OutputPreviewBody(p: {
  path: string;
  kind: ReturnType<typeof outputPreviewKind> | null;
  downloadHref: string;
  mode?: 'read' | 'source';
  mediaType?: string | undefined;
  fileQuery?: Pick<QueryLike<unknown>, 'isError' | 'error' | 'refetch'>;
  blob: QueryLike<Blob>;
  content: QueryLike<{ content: string; file?: { mediaType: string; path: string } }>;
}) {
  const err = (q: Pick<QueryLike<unknown>, 'error' | 'refetch'>) => (
    <ErrorState error={q.error} title="这个文件无法在面板内预览" onRetry={() => void q.refetch()} />
  );
  if (p.kind === null) return p.fileQuery?.isError ? err(p.fileQuery) : <LoadingState rows={3} />;
  if (p.kind === 'binary') {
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
            download={p.path.split('/').at(-1) ?? p.path}
            className={buttonVariants({ variant: 'outline', size: 'sm' })}
          >
            <Download data-icon="inline-start" aria-hidden="true" /> 下载原件
          </a>
        }
      />
    );
  }
  const isBlob = p.kind === 'image' || p.kind === 'pdf';
  const q = isBlob ? p.blob : p.content;
  if (q.isError) return err(q);
  if (q.isPending) return <LoadingState rows={3} />;
  if (isBlob) {
    if (!p.blob.data) return null;
    return p.kind === 'image' ? (
      <BlobImage blob={p.blob.data} alt={p.path} className={`max-h-[50vh] object-contain ${MEDIA_CLS}`} />
    ) : (
      <BlobPdf blob={p.blob.data} title={p.path} className={`h-[50vh] ${MEDIA_CLS}`} />
    );
  }
  if (!p.content.data) return null;
  const f = p.content.data.file;
  const mt = f?.mediaType ?? p.mediaType ?? '';
  const fp = f?.path ?? p.path;
  return (p.mode ?? 'read') === 'read' && outputPreviewKind(mt) === 'markdown' ? (
    <Markdown text={p.content.data.content} staticContent />
  ) : (
    <CodeBlock
      code={p.content.data.content}
      maxHeight="50vh"
      copyable={false}
      json={mt === 'application/json' || /\.json$/i.test(fp)}
    />
  );
}

export function ConversationOutputs({
  inline = false,
  conversationId: cid,
  dataDomainRestricted = false,
  selection: sel,
  onSelect,
  onFeedback,
}: {
  inline?: boolean;
  conversationId: string | null;
  dataDomainRestricted?: boolean;
  selection: OutputSelection | null;
  onSelect: (selection: OutputSelection) => void;
  onFeedback: (ref: OutputRef) => void;
}) {
  const me = useQuery(Q.meQuery);
  const outputs = Q.useConversationOutputs(cid);
  const quickShare = Q.useCreateOutputShare();
  const items = outputs.data?.items ?? null;
  const files = useMemo(() => {
    const latest = new Map<string, OutputFile>();
    for (const f of items ?? []) {
      const cur = latest.get(f.path);
      if (!cur || f.createdAt > cur.createdAt) latest.set(f.path, f);
    }
    return [...latest.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }, [items]);
  const versions =
    items && sel ? items.filter((f) => f.path === sel.path).sort((a, b) => b.createdAt.localeCompare(a.createdAt)) : [];
  const meta = versions.find((f) => f.runId === sel?.runId) ?? null;
  const fileQuery = Q.useOutputFile(
    cid,
    sel?.runId ?? null,
    sel?.path ?? null,
    sel !== null && !outputs.isPending && meta === null,
  );
  const file = meta ?? fileQuery.data?.file ?? null;
  const kind = file ? outputPreviewKind(file.mediaType) : null;
  const isText = kind === 'markdown' || kind === 'text';
  const isMedia = kind === 'image' || kind === 'pdf';
  const content = Q.useOutputContent(cid, sel && isText ? sel.runId : null, sel && isText ? sel.path : null);
  const blob = Q.useOutputBlob(cid, sel && isMedia ? sel.runId : null, sel && isMedia ? sel.path : null, isMedia);
  const shown = content.data?.file ?? file;
  const shownKind = shown ? outputPreviewKind(shown.mediaType) : kind;
  const curVer = sel ? versions.findIndex((v) => v.runId === sel.runId) : -1;
  const verTrigger =
    curVer >= 0 ? versionLabel(curVer, versions[curVer]?.createdAt ?? '') : F.formatDateTime(shown?.createdAt);
  const downloadHref = sel ? api.outputDownloadUrl(cid ?? '', sel.runId, sel.path) : '';

  return (
    <aside
      id={inline ? 'chat-workspace' : undefined}
      aria-label="会话成果"
      className={cn('flex h-full flex-col overflow-y-auto bg-surface', inline ? 'border-l' : 'min-h-0 flex-1')}
    >
      <div className="flex shrink-0 items-center border-b px-3 py-2.5">
        <h2 className="min-w-0 truncate text-base font-medium text-fg">会话成果</h2>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {outputs.isError && outputs.data !== undefined && (
          <StaleNote title="刷新失败，已保留加载的内容" error={outputs.error} onRetry={() => void outputs.refetch()} />
        )}
        {cid !== null && outputs.isPending ? (
          <LoadingState rows={4} />
        ) : cid !== null && outputs.isError && outputs.data === undefined ? (
          <ErrorState error={outputs.error} onRetry={() => void outputs.refetch()} />
        ) : cid === null || files.length === 0 ? (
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
                {files.map((f) => (
                  <li key={f.path}>
                    <ButtonPrimitive
                      type="button"
                      aria-current={sel?.path === f.path ? 'true' : undefined}
                      onClick={() => onSelect({ runId: f.runId, path: f.path, mode: outputSelectionMode(f.mediaType) })}
                      className={listRowCls(sel?.path === f.path, 'items-start justify-between gap-2 px-2 py-1.5')}
                    >
                      <span className="min-w-0 break-words text-sm">{f.path}</span>
                      <span className="shrink-0 text-xs text-muted-foreground">{F.formatRelative(f.createdAt)}</span>
                    </ButtonPrimitive>
                  </li>
                ))}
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
            {sel && (
              <div className="flex min-w-0 flex-col gap-2 border-t pt-3">
                <ReaderToolbar
                  identity={
                    <span className="block truncate" title={sel.path}>
                      {sel.path}
                    </span>
                  }
                  {...defined({
                    meta: shown ? <span>{F.formatBytes(shown.size)}</span> : undefined,
                    mode: shownKind === 'markdown' ? sel.mode : undefined,
                    onModeChange:
                      shownKind === 'markdown' ? (mode: 'read' | 'source') => onSelect({ ...sel, mode }) : undefined,
                    copy:
                      shownKind !== 'binary' && content.data
                        ? { value: content.data.content, label: `复制 ${sel.path}` }
                        : undefined,
                  })}
                  download={{ href: downloadHref, label: `下载 ${sel.path}`, text: '下载' }}
                  actions={
                    <>
                      {versions.length > 1 ? (
                        <DM.DropdownMenu>
                          <DM.DropdownMenuTrigger render={<Button variant="muted" size="sm" aria-label="选择版本" />}>
                            <History /> {verTrigger}
                          </DM.DropdownMenuTrigger>
                          <DM.DropdownMenuContent align="start" className="w-44">
                            <DM.DropdownMenuRadioGroup
                              value={sel.runId}
                              onValueChange={(runId: string) => onSelect({ ...sel, runId })}
                            >
                              {versions.map((v, i) => (
                                <DM.DropdownMenuRadioItem key={v.runId} value={v.runId} closeOnSelect>
                                  {versionLabel(i, v.createdAt)}
                                </DM.DropdownMenuRadioItem>
                              ))}
                            </DM.DropdownMenuRadioGroup>
                          </DM.DropdownMenuContent>
                        </DM.DropdownMenu>
                      ) : (
                        <span className="text-xs text-muted-foreground">{F.formatDateTime(shown?.createdAt)}</span>
                      )}
                      {can(me.data, 'conversations.share') && (
                        <>
                          {!dataDomainRestricted && (
                            <Button
                              variant="outline"
                              size="sm"
                              disabled={quickShare.isPending}
                              aria-busy={quickShare.isPending}
                              title="一键创建并复制公开分享链接"
                              onClick={() =>
                                quickShare.mutate(
                                  { conversationId: cid, runId: sel.runId, path: sel.path },
                                  {
                                    onSuccess: async (share) => {
                                      const url = `${window.location.origin}${share.urlPath}`;
                                      const copied = await copyTextToClipboard(url);
                                      toastSuccess(copied ? '分享链接已创建并复制' : '分享链接已创建，请手动复制');
                                    },
                                    onError: toastError,
                                  },
                                )
                              }
                            >
                              {quickShare.isPending ? (
                                <LoaderCircle data-icon="inline-start" className="animate-spin" />
                              ) : (
                                <Link2 data-icon="inline-start" aria-hidden="true" />
                              )}
                              复制分享链接
                            </Button>
                          )}
                          <ShareDialog
                            conversationId={cid}
                            runId={sel.runId}
                            path={sel.path}
                            createdAt={shown?.createdAt ?? null}
                            restricted={dataDomainRestricted}
                          />
                        </>
                      )}
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => onFeedback({ runId: sel.runId, path: sel.path })}
                      >
                        <Pencil data-icon="inline-start" /> 基于此版本修改
                      </Button>
                    </>
                  }
                />
                <OutputPreviewBody
                  path={sel.path}
                  kind={shownKind}
                  mode={sel.mode}
                  mediaType={shown?.mediaType}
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
