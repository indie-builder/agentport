import type { OutputFile, OutputList, OutputRef } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { History, Pencil } from 'lucide-react';
import { useMemo } from 'react';
import { can } from '../../lib/access.js';
import { api } from '../../lib/api.js';
import { cn } from '../../lib/cn.js';
import { formatBytes, formatDateTime, formatRelative } from '../../lib/format.js';
import { outputPreviewKind, outputSelectionMode } from '../../lib/output-preview.js';
import {
  meQuery,
  useConversationOutputs,
  useOutputBlob,
  useOutputContent,
  useOutputFile,
} from '../../lib/queries.js';
import { ListStateBoundary } from '../list-scaffold.js';
import { OutputFilePreview } from '../media/output-preview.js';
import { ReaderToolbar } from '../reader-toolbar.js';
import { ShareDialog } from '../share-dialog.js';
import { Button } from '../ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu.js';

export interface OutputSelection {
  runId: string;
  path: string;
  mode: 'read' | 'source';
}

function latestByPath(list: OutputList): OutputFile[] {
  const latest = new Map<string, OutputFile>();
  for (const file of list.items) {
    const current = latest.get(file.path);
    if (!current || file.createdAt > current.createdAt) latest.set(file.path, file);
  }
  return [...latest.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function versionsOf(list: OutputList, path: string): OutputFile[] {
  return list.items
    .filter((file) => file.path === path)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function versionLabel(index: number, createdAt: string): string {
  const position = index === 0 ? '最新' : index === 1 ? '上一版' : `前 ${index} 版`;
  return `${position} · ${formatDateTime(createdAt)}`;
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
  const me = useQuery(meQuery);
  const canShare = can(me.data, 'conversations.share');
  const outputs = useConversationOutputs(conversationId);
  const list: OutputList | null = outputs.data ?? null;
  const files = useMemo(() => (list ? latestByPath(list) : []), [list]);
  const versions = list && selection ? versionsOf(list, selection.path) : [];
  const meta = versions.find((file) => file.runId === selection?.runId) ?? null;
  const fileQuery = useOutputFile(
    conversationId,
    selection?.runId ?? null,
    selection?.path ?? null,
    selection !== null && !outputs.isPending && meta === null,
  );
  const file = meta ?? fileQuery.data?.file ?? null;
  const kind = file ? outputPreviewKind(file.mediaType) : null;
  const textPreview = kind === 'markdown' || kind === 'text';
  const isBlob = kind === 'image' || kind === 'pdf';
  const content = useOutputContent(
    conversationId,
    selection && textPreview ? selection.runId : null,
    selection && textPreview ? selection.path : null,
  );
  const blob = useOutputBlob(
    conversationId,
    selection && isBlob ? selection.runId : null,
    selection && isBlob ? selection.path : null,
    isBlob,
  );
  const shown = content.data?.file ?? file;
  const shownKind = shown ? outputPreviewKind(shown.mediaType) : kind;
  const currentVersion = selection
    ? versions.findIndex((item) => item.runId === selection.runId)
    : -1;
  const versionTriggerLabel =
    currentVersion >= 0
      ? versionLabel(currentVersion, versions[currentVersion]?.createdAt ?? '')
      : formatDateTime(shown?.createdAt);
  const downloadUrl = selection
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
        <ListStateBoundary
          isLoading={conversationId !== null && outputs.isPending}
          error={
            conversationId !== null && outputs.isError && outputs.data === undefined
              ? outputs.error
              : undefined
          }
          refreshError={outputs.isError && outputs.data !== undefined ? outputs.error : undefined}
          refreshErrorTitle="刷新失败，已保留加载的内容"
          onRetry={() => void outputs.refetch()}
          isEmpty={conversationId === null || files.length === 0}
          empty={{
            specimen: 'outputs',
            scale: 'panel',
            title: '会话成果会汇集在这里',
            description: '专家生成的报告、代码与文件将自动归档，支持预览、换版与分享。',
          }}
        >
          <div className="grid min-w-0 gap-4">
            <div className="flex min-w-0 flex-col gap-0.5">
              <ul className="flex flex-col gap-0.5">
                {files.map((item) => {
                  const active = selection?.path === item.path;
                  return (
                    <li key={item.path}>
                      <ButtonPrimitive
                        type="button"
                        aria-current={active ? 'true' : undefined}
                        onClick={() =>
                          onSelect({
                            runId: item.runId,
                            path: item.path,
                            mode: outputSelectionMode(item.mediaType),
                          })
                        }
                        className={cn(
                          'flex w-full min-w-0 items-start justify-between gap-2 rounded-item px-2 py-1.5 text-left text-sm font-normal whitespace-normal outline-none transition-colors duration-150 ease-out-soft focus-visible:ring-2 focus-visible:ring-ring',
                          active
                            ? 'bg-selected text-selected-foreground hover:bg-selected hover:text-selected-foreground'
                            : 'text-muted-foreground hover:bg-hover hover:text-foreground',
                        )}
                      >
                        <span className="min-w-0 break-words text-sm">{item.path}</span>
                        <span className="shrink-0 text-xs text-muted-foreground">
                          {formatRelative(item.createdAt)}
                        </span>
                      </ButtonPrimitive>
                    </li>
                  );
                })}
              </ul>

              {outputs.hasNextPage ? (
                <Button
                  variant="muted"
                  size="sm"
                  className="self-start"
                  disabled={outputs.isFetchingNextPage}
                  onClick={() => void outputs.fetchNextPage()}
                >
                  {outputs.isFetchingNextPage ? '正在加载…' : '加载更多版本'}
                </Button>
              ) : null}
            </div>

            {selection ? (
              <div className="flex min-w-0 flex-col gap-2 border-t pt-3">
                <ReaderToolbar
                  identity={
                    <span className="block truncate" title={selection.path}>
                      {selection.path}
                    </span>
                  }
                  {...(shown ? { meta: <span>{formatBytes(shown.size)}</span> } : {})}
                  {...(shownKind === 'markdown'
                    ? {
                        mode: selection.mode,
                        onModeChange: (mode: 'read' | 'source') => onSelect({ ...selection, mode }),
                      }
                    : {})}
                  {...(shownKind !== 'binary' && content.data
                    ? { copy: { value: content.data.content, label: `复制 ${selection.path}` } }
                    : {})}
                  download={{
                    href: downloadUrl,
                    label: `下载 ${selection.path}`,
                    text: '下载',
                  }}
                  actions={
                    <>
                      {versions.length > 1 ? (
                        <DropdownMenu>
                          <DropdownMenuTrigger
                            render={<Button variant="muted" size="sm" aria-label="选择版本" />}
                          >
                            <History />
                            {versionTriggerLabel}
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="start" className="w-44">
                            <DropdownMenuRadioGroup
                              value={selection.runId}
                              onValueChange={(runId: string) => onSelect({ ...selection, runId })}
                            >
                              {versions.map((item, index) => (
                                <DropdownMenuRadioItem
                                  key={item.runId}
                                  value={item.runId}
                                  closeOnSelect
                                >
                                  {versionLabel(index, item.createdAt)}
                                </DropdownMenuRadioItem>
                              ))}
                            </DropdownMenuRadioGroup>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      ) : (
                        <span className="text-xs text-muted-foreground">
                          {formatDateTime(shown?.createdAt)}
                        </span>
                      )}
                      {conversationId !== null && canShare ? (
                        <ShareDialog
                          conversationId={conversationId}
                          runId={selection.runId}
                          path={selection.path}
                          createdAt={shown?.createdAt ?? null}
                        />
                      ) : null}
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
                <OutputFilePreview
                  kind={shownKind}
                  path={selection.path}
                  mediaType={shown?.mediaType}
                  downloadUrl={downloadUrl}
                  mode={selection.mode}
                  fileError={fileQuery.isError ? fileQuery.error : undefined}
                  onRetryFile={() => void fileQuery.refetch()}
                  blob={blob}
                  content={content}
                />
              </div>
            ) : null}
          </div>
        </ListStateBoundary>
      </div>
    </aside>
  );
}
