import type { PersonalOutputShare } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { Check, Copy, FileText, RefreshCw } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { DataColumn } from '../../components/data-table.js';
import {
  ActionConfirm,
  EntityCard,
  DataView as ListDataView,
  useActionConfirm,
} from '../../components/list-scaffold.js';
import { Page, PageBody, PageHeader, PageTopbar } from '../../components/page.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import { type ListView, ViewToggle } from '../../components/view-toggle.js';
import { can } from '../../lib/access.js';
import { cn } from '../../lib/cn.js';
import { formatDateTime } from '../../lib/format.js';
import {
  meQuery,
  usePersonalOutputShares,
  useRevokePersonalOutputShare,
} from '../../lib/queries.js';
import { col } from '../../lib/table-columns.js';
import { toastError, toastSuccess } from '../../lib/toast.js';

const shareLink = (s: PersonalOutputShare) => `${window.location.origin}${s.urlPath}`;
const fileName = (path: string) => path.slice(path.lastIndexOf('/') + 1) || path;

function ShareSourceCell({
  share,
  canOpenConversation,
}: {
  share: PersonalOutputShare;
  canOpenConversation: boolean;
}) {
  const [open, setOpen] = useState(false);
  const sourceTitle = share.conversationTitle || share.conversationId;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {open && canOpenConversation ? (
        <Link
          to="/chat"
          search={{ agent: share.agentId, conversation: share.conversationId }}
          className="break-words text-sm text-link underline underline-offset-4"
        >
          {sourceTitle}
        </Link>
      ) : (
        <span
          className={open ? 'break-words text-sm text-fg' : 'line-clamp-2 text-sm text-fg'}
          title={open ? undefined : sourceTitle}
        >
          {sourceTitle}
        </span>
      )}
      <Button
        variant="plain"
        size="none"
        className="justify-start"
        aria-expanded={open}
        aria-label={
          open ? `收起 ${fileName(share.path)} 的来源` : `展开 ${fileName(share.path)} 的来源`
        }
        onClick={() => setOpen((v) => !v)}
      >
        <span className="inline-flex h-7 w-full items-center rounded-lg text-sm text-muted-foreground group-hover/button:bg-hover group-hover/button:text-fg">
          {open ? '收起来源' : '展开来源'}
        </span>
      </Button>
    </div>
  );
}

function ShareCopyButton({ value, name }: { value: string; name: string }) {
  const [copiedValue, setCopiedValue] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const copied = copiedValue === value;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    setCopiedValue((c) => (c === value ? c : null));
    return () => {
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = null;
    };
  }, [value]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      if (timer.current !== null) clearTimeout(timer.current);
      setNonce((n) => n + 1);
      setCopiedValue(value);
      timer.current = setTimeout(() => setCopiedValue(null), 2500);
    } catch {
      toastError(new Error('无法复制，请选择内容后手动复制。'));
    }
  };
  const label = copied ? '已复制' : '复制链接';
  return (
    <Button
      variant="ghost"
      size="sm"
      onClick={() => void copy()}
      aria-label={copied ? `已复制 ${name} 的链接` : `复制 ${name} 的链接`}
      title={label}
    >
      <span key={`icons-${nonce}`} className="grid">
        <Copy
          aria-hidden="true"
          data-icon="inline-start"
          className={cn(
            'col-start-1 row-start-1 transition-opacity duration-150 ease-out-soft',
            copied ? 'opacity-0' : 'opacity-100',
          )}
        />
        <Check
          aria-hidden="true"
          data-icon="inline-start"
          className={cn(
            'col-start-1 row-start-1 text-success transition-opacity duration-150 ease-out-soft',
            copied ? 'saved-check-decay opacity-100' : 'opacity-0',
          )}
        />
      </span>
      <span key={`label-${nonce}`} className={cn(copied && 'saved-check-decay')}>
        {label}
      </span>
    </Button>
  );
}

function ShareActions({
  share,
  revokePending,
  onRevoke,
  className,
}: {
  share: PersonalOutputShare;
  revokePending: boolean;
  onRevoke: (share: PersonalOutputShare) => void;
  className?: string;
}) {
  const name = fileName(share.path);
  return (
    <div className={cn('flex items-center gap-x-3 whitespace-nowrap', className)}>
      <a
        href={share.urlPath}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={`查看 ${name} 的分享`}
        className={buttonVariants({ variant: 'outline', size: 'sm' })}
      >
        查看分享
      </a>
      <ShareCopyButton value={shareLink(share)} name={name} />
      <Button
        variant="destructive"
        size="sm"
        aria-label={`撤销 ${name} 的分享`}
        disabled={revokePending}
        onClick={() => onRevoke(share)}
      >
        撤销
      </Button>
    </div>
  );
}

export function PersonalSharesPage() {
  const me = useQuery(meQuery);
  const search = useSearch({ from: '/_shell/personal/shares' });
  const navigate = useNavigate({ from: '/personal/shares' });
  const cursor = search.cursor ?? null;
  const view = search.view ?? 'cards';
  const shares = usePersonalOutputShares(cursor);
  const revoke = useRevokePersonalOutputShare();
  const canOpenConversation = can(me.data, 'conversations.read');
  const items = shares.data?.items ?? [];

  const revoking = useActionConfirm<PersonalOutputShare>(async (share) => {
    await revoke.mutateAsync(share.id);
    toastSuccess('分享已撤销');
  });

  const columns: DataColumn<PersonalOutputShare>[] = [
    {
      id: 'file',
      header: '文件',
      locked: true,
      width: 'minmax(150px,1.4fr)',
      cell: (share) => {
        const name = fileName(share.path);
        return (
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="break-words text-base text-fg" title={share.path}>
              {name}
            </span>
            {name === share.path ? null : (
              <span className="break-all font-mono text-xs text-muted-foreground">
                {share.path}
              </span>
            )}
          </div>
        );
      },
    },
    {
      id: 'conversation',
      header: '来源会话',
      width: 'minmax(140px,1fr)',
      cell: (share) => <ShareSourceCell share={share} canOpenConversation={canOpenConversation} />,
    },
    col.date('createdAt', '分享于', (s) => s.createdAt, { width: '96px', sortable: false }),
    col.actions(
      (share) => (
        <ShareActions
          share={share}
          revokePending={revoke.isPending}
          onRevoke={revoking.ask}
          className="justify-end"
        />
      ),
      { width: 'minmax(270px,auto)', locked: false },
    ),
  ];

  return (
    <Page>
      <PageTopbar>
        <PageHeader
          title="我的分享"
          actions={
            <>
              <ViewToggle
                value={view}
                onChange={(next: ListView) =>
                  void navigate({
                    to: '/personal/shares',
                    search: (current) => ({ ...current, view: next }),
                  })
                }
              />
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
            </>
          }
        />
      </PageTopbar>

      <PageBody>
        <ListDataView
          view={view}
          items={items}
          itemKey={(s) => s.id}
          label={view === 'cards' ? '公开分享列表' : '我的会话分享'}
          columns={columns}
          isLoading={shares.isPending}
          loadingRows={3}
          error={shares.data === undefined ? shares.error : undefined}
          refreshError={shares.data !== undefined && shares.isError ? shares.error : undefined}
          refreshErrorTitle="刷新失败，已保留加载的内容"
          onRetry={() => void shares.refetch()}
          empty={{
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
          renderCard={(share) => {
            const name = fileName(share.path);
            return (
              <EntityCard
                title={
                  <span className="flex items-start gap-2">
                    <FileText
                      className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                      aria-hidden="true"
                    />
                    <span className="min-w-0 break-words">{name}</span>
                  </span>
                }
                titleAttr={share.path}
                subtitle={
                  name === share.path ? undefined : (
                    <span className="break-all font-mono text-xs">{share.path}</span>
                  )
                }
                footer={
                  <ShareActions
                    share={share}
                    revokePending={revoke.isPending}
                    onRevoke={revoking.ask}
                    className="flex-wrap justify-end gap-y-1"
                  />
                }
              >
                <span className="text-xs text-muted-foreground" title={share.createdAt}>
                  分享于 {formatDateTime(share.createdAt)}
                </span>
                <div className="flex min-w-0 flex-col gap-1">
                  <span className="text-xs text-muted-foreground">来源会话</span>
                  <ShareSourceCell share={share} canOpenConversation={canOpenConversation} />
                </div>
              </EntityCard>
            );
          }}
        />

        {cursor || shares.data?.nextCursor ? (
          <div className="flex flex-wrap items-center gap-2">
            {cursor ? (
              <Button
                variant="outline"
                size="sm"
                onClick={() =>
                  void navigate({
                    to: '/personal/shares',
                    search: (current) => ({ ...current, cursor: undefined }),
                  })
                }
              >
                回到最新
              </Button>
            ) : null}
            {shares.data?.nextCursor ? (
              <Button
                variant="outline"
                size="sm"
                className="ml-auto"
                onClick={() =>
                  void navigate({
                    to: '/personal/shares',
                    search: (current) => ({
                      ...current,
                      cursor: shares.data?.nextCursor ?? undefined,
                    }),
                  })
                }
              >
                下一页
              </Button>
            ) : null}
          </div>
        ) : null}
      </PageBody>

      <ActionConfirm
        state={revoking}
        title="撤销这次分享？"
        confirmLabel="撤销分享"
        description={(s) => `「${fileName(s.path)}」的公开链接会立即失效，已打开的人也无法再访问。`}
      />
    </Page>
  );
}
