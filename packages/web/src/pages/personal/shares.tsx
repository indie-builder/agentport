import type { PersonalOutputShare } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { FileText, RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { CopyButton } from '../../components/copy-button.js';
import { CrudCollection } from '../../components/crud-collection.js';
import type { DataColumn } from '../../components/data-table.js';
import { PageNote, PageToolbar } from '../../components/page.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import type { ListView } from '../../components/view-toggle.js';
import { can } from '../../lib/access.js';
import { errorMessage } from '../../lib/api.js';
import { cn } from '../../lib/cn.js';
import { formatDateTime } from '../../lib/format.js';
import * as Q from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';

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

const Actions = (p: {
  share: PersonalOutputShare;
  pending: boolean;
  onRevoke: (s: PersonalOutputShare) => void;
  className?: string;
}) => {
  const name = baseName(p.share.path);
  return (
    <div className={cn('flex items-center gap-x-3 whitespace-nowrap', p.className)}>
      <a
        href={p.share.urlPath}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={`查看 ${name} 的分享`}
        className={buttonVariants({ variant: 'outline', size: 'sm' })}
      >
        查看分享
      </a>
      <CopyButton
        value={`${window.location.origin}${p.share.urlPath}`}
        label="复制链接"
        showLabel
        variant="ghost"
      />
      <Button
        variant="destructive"
        size="sm"
        aria-label={`撤销 ${name} 的分享`}
        disabled={p.pending}
        onClick={() => p.onRevoke(p.share)}
      >
        撤销
      </Button>
    </div>
  );
};

export function PersonalSharesPage() {
  const me = useQuery(Q.meQuery);
  const s = useSearch({ from: '/_shell/personal/shares' });
  const nav = useNavigate({ from: '/personal/shares' });
  const cursor = s.cursor ?? null;
  const view: ListView = s.view ?? 'cards';
  const shares = Q.usePersonalOutputShares(cursor);
  const revoke = Q.useRevokePersonalOutputShare();
  const [target, setTarget] = useState<PersonalOutputShare | null>(null);
  const canOpen = can(me.data, 'conversations.read');
  const go = (p: { view?: ListView; cursor?: string | undefined }) =>
    void nav({ to: '/personal/shares', search: (c) => ({ ...c, ...p }) });

  const columns: DataColumn<PersonalOutputShare>[] = [
    {
      id: 'file',
      header: '文件',
      locked: true,
      width: 'minmax(150px,1.4fr)',
      cell: (x) => (
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="break-words text-base text-fg" title={x.path}>
            {baseName(x.path)}
          </span>
          {baseName(x.path) !== x.path && (
            <span className="break-all font-mono text-xs text-muted-foreground">{x.path}</span>
          )}
        </div>
      ),
    },
    {
      id: 'conversation',
      header: '来源会话',
      width: 'minmax(140px,1fr)',
      cell: (x) => <SourceCell share={x} canOpen={canOpen} />,
    },
    {
      id: 'createdAt',
      header: '分享于',
      width: '96px',
      cell: (x) => (
        <span className="block text-xs text-muted-foreground" title={x.createdAt}>
          {formatDateTime(x.createdAt)}
        </span>
      ),
    },
    {
      id: 'actions',
      header: '操作',
      align: 'end',
      width: 'minmax(270px,auto)',
      cell: (x) => (
        <Actions
          share={x}
          pending={revoke.isPending}
          onRevoke={setTarget}
          className="justify-end"
        />
      ),
    },
  ];

  const next = shares.data?.nextCursor;
  const confirm = target
    ? {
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
    : null;

  return (
    <CrudCollection
      title="我的分享"
      tableLabel="我的会话分享"
      rows={shares.data?.items ?? []}
      rowKey={(x) => x.id}
      columns={columns}
      view={view}
      onViewChange={(v) => go({ view: v })}
      status={shares.isPending ? 'pending' : shares.isError && !shares.data ? 'error' : 'success'}
      error={shares.error}
      onRetry={() => void shares.refetch()}
      loadingRows={3}
      headerActions={
        <Button
          variant="outline"
          onClick={() => void shares.refetch()}
          disabled={shares.isFetching}
        >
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
        rows: (x) => [
          { label: '分享于', value: formatDateTime(x.createdAt), title: x.createdAt },
          { label: '来源会话', value: <SourceCell share={x} canOpen={canOpen} /> },
        ],
        footer: (x) => (
          <Actions
            share={x}
            pending={revoke.isPending}
            onRevoke={setTarget}
            className="w-full flex-wrap justify-end gap-y-1"
          />
        ),
      }}
      confirm={confirm}
      extra={
        cursor || next ? (
          <PageToolbar>
            {cursor && (
              <Button variant="outline" size="sm" onClick={() => go({ cursor: undefined })}>
                回到最新
              </Button>
            )}
            {next && (
              <Button
                variant="outline"
                size="sm"
                className="ml-auto"
                onClick={() => go({ cursor: next })}
              >
                下一页
              </Button>
            )}
          </PageToolbar>
        ) : null
      }
    />
  );
}
