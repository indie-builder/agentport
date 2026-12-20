import type { PersonalOutputShare } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { Copy, FileText, RefreshCw, Trash2 } from 'lucide-react';
import { useState } from 'react';

import {
  col,
  CrudCollection,
  RowActionsMenu,
  RowActionTrigger,
  useRowActionsMenu,
} from '../../components/crud-collection.js';
import { PageNote, PageToolbar } from '../../components/page.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import type { ListView } from '../../components/view-toggle.js';
import { can } from '../../lib/access.js';
import { errorMessage } from '../../lib/api.js';
import { copyTextToClipboard } from '../../lib/chat-steering.js';
import { formatDateTime } from '../../lib/format.js';
import * as Q from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';

const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1) || path;

function SourceCell({ share, canOpen }: { share: PersonalOutputShare; canOpen: boolean }) {
  const [open, setOpen] = useState(false);
  const title = share.conversationTitle || share.conversationId;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {open && canOpen ? (
        <Link
          to="/chat"
          search={{ agent: share.agentId, conversation: share.conversationId }}
          className="break-words text-sm text-link underline underline-offset-4"
        >
          {title}
        </Link>
      ) : (
        <span
          className={open ? 'break-words text-sm text-fg' : 'line-clamp-2 text-sm text-fg'}
          title={open ? undefined : title}
        >
          {title}
        </span>
      )}
      <Button
        variant="plain"
        size="none"
        className="justify-start"
        aria-expanded={open}
        aria-label={`${open ? '收起' : '展开'} ${baseName(share.path)} 的来源`}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="inline-flex h-7 w-full items-center rounded-lg text-sm text-muted-foreground group-hover/button:bg-hover group-hover/button:text-fg">
          {open ? '收起来源' : '展开来源'}
        </span>
      </Button>
    </div>
  );
}

const viewShareLink = (share: PersonalOutputShare) => (
  <a
    href={share.urlPath}
    target="_blank"
    rel="noopener noreferrer"
    aria-label={`查看 ${baseName(share.path)} 的分享`}
    className={buttonVariants({ variant: 'outline', size: 'sm' })}
  >
    查看分享
  </a>
);

export function PersonalSharesPage() {
  const canOpen = can(useQuery(Q.meQuery).data, 'conversations.read');
  const s = useSearch({ from: '/_shell/personal/shares' });
  const nav = useNavigate({ from: '/personal/shares' });
  const [cursor, view] = [s.cursor ?? null, s.view ?? ('cards' as ListView)];
  const shares = Q.usePersonalOutputShares(cursor);
  const revoke = Q.useRevokePersonalOutputShare();
  const menu = useRowActionsMenu<PersonalOutputShare>();
  const [target, setTarget] = useState<PersonalOutputShare | null>(null);
  const go = (p: { view?: ListView; cursor?: string | undefined }) =>
    void nav({ to: '/personal/shares', search: (c) => ({ ...c, ...p }) });
  const next = shares.data?.nextCursor;

  return (
    <CrudCollection
      title="我的分享"
      tableLabel="我的会话分享"
      rows={shares.data?.items ?? []}
      rowKey={(x) => x.id}
      columns={[
        col<PersonalOutputShare>(
          'file',
          '文件',
          (x) => (
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="break-words text-sm text-fg" title={x.path}>
                {baseName(x.path)}
              </span>
              {baseName(x.path) !== x.path && (
                <span className="break-all font-mono text-xs text-muted-foreground">{x.path}</span>
              )}
            </div>
          ),
          { locked: true, width: 'minmax(150px,1.4fr)' },
        ),
        col<PersonalOutputShare>('conversation', '来源会话', (x) => <SourceCell share={x} canOpen={canOpen} />, {
          width: 'minmax(140px,1fr)',
        }),
        col<PersonalOutputShare>(
          'createdAt',
          '分享于',
          (x) => (
            <span className="block text-xs text-muted-foreground" title={x.createdAt}>
              {formatDateTime(x.createdAt)}
            </span>
          ),
          { width: '96px' },
        ),
        col<PersonalOutputShare>(
          'actions',
          '操作',
          (x) => (
            <div className="flex items-center justify-end gap-1 whitespace-nowrap">
              {viewShareLink(x)}
              <RowActionTrigger menu={menu} row={x} label={`${baseName(x.path)} 更多操作`} />
            </div>
          ),
          { align: 'end', width: '140px' },
        ),
      ]}
      view={view}
      onViewChange={(v) => go({ view: v })}
      status={shares.isPending ? 'pending' : shares.isError && !shares.data ? 'error' : 'success'}
      error={shares.error}
      onRetry={() => void shares.refetch()}
      loadingRows={3}
      headerActions={
        <Button variant="outline" onClick={() => void shares.refetch()} disabled={shares.isFetching}>
          <RefreshCw
            data-icon="inline-start"
            className={shares.isFetching ? 'animate-spin' : undefined}
            aria-hidden="true"
          />
          {shares.isFetching ? '刷新中…' : '刷新'}
        </Button>
      }
      beforeContent={
        shares.isError && shares.data ? (
          <PageNote
            tone="danger"
            title="刷新失败，已保留加载的内容"
            description={errorMessage(shares.error)}
            action={
              <Button variant="outline" size="sm" onClick={() => void shares.refetch()}>
                重试
              </Button>
            }
          />
        ) : undefined
      }
      empty={{
        variant: 'stage',
        scale: 'page',
        specimen: 'shares',
        title: '还没有分享过成果',
        description: '在对话右侧的会话成果面板中，可为任意版本生成只读分享链接。',
        action: (
          <Link to="/chat" className={buttonVariants({ size: 'sm' })}>
            去对话
          </Link>
        ),
      }}
      card={{
        title: (x) => (
          <span className="inline-flex min-w-0 items-center gap-1.5" title={x.path}>
            <FileText className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="truncate">{baseName(x.path)}</span>
          </span>
        ),
        subtitle: (x) => (baseName(x.path) === x.path ? undefined : x.path),
        actions: (x) => <RowActionTrigger menu={menu} row={x} label={`${baseName(x.path)} 更多操作`} />,
        rows: (x) => {
          const title = x.conversationTitle || x.conversationId;
          return [
            {
              label: '来源会话',
              value: canOpen ? (
                <Link
                  to="/chat"
                  search={{ agent: x.agentId, conversation: x.conversationId }}
                  className="text-link underline underline-offset-4"
                >
                  {title}
                </Link>
              ) : (
                title
              ),
              title,
            },
            { label: '分享于', value: formatDateTime(x.createdAt), title: x.createdAt },
          ];
        },
        footer: (x) => <div className="ml-auto">{viewShareLink(x)}</div>,
      }}
      confirm={
        target && {
          open: true,
          title: '撤销这次分享？',
          description: `「${baseName(target.path)}」的公开链接会立即失效，已打开的人也无法再访问。`,
          confirmLabel: '撤销分享',
          onClose: () => setTarget(null),
          onConfirm: async () => {
            await revoke.mutateAsync(target.id);
            setTarget(null);
            toastSuccess('分享已撤销');
          },
        }
      }
      extra={
        <>
          <RowActionsMenu
            menu={menu}
            items={(x) => [
              {
                label: '复制链接',
                icon: Copy,
                onSelect: () =>
                  void copyTextToClipboard(`${window.location.origin}${x.urlPath}`).then((ok) =>
                    ok ? toastSuccess('链接已复制') : toastError(new Error('无法复制，请选择内容后手动复制。')),
                  ),
              },
              {
                label: '撤销分享',
                icon: Trash2,
                danger: true,
                separatorBefore: true,
                disabled: revoke.isPending,
                onSelect: () => setTarget(x),
              },
            ]}
          />
          {(cursor || next) && (
            <PageToolbar>
              {cursor && (
                <Button variant="outline" size="sm" onClick={() => go({ cursor: undefined })}>
                  回到最新
                </Button>
              )}
              {next && (
                <Button variant="outline" size="sm" className="ml-auto" onClick={() => go({ cursor: next })}>
                  下一页
                </Button>
              )}
            </PageToolbar>
          )}
        </>
      }
    />
  );
}
