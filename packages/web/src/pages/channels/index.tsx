import { type ChannelListItem, channelCreateSchema } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { Lock, Plus } from 'lucide-react';
import { useState } from 'react';
import { CrudCollection } from '../../components/crud-collection.js';
import type { DataColumn } from '../../components/data-table.js';
import { FormDialog, FormField, TextareaField } from '../../components/form-dialog.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import type { ListView } from '../../components/view-toggle.js';
import { can } from '../../lib/access.js';
import { formatRelative } from '../../lib/format.js';
import { meQuery, useChannels, useCreateChannel } from '../../lib/queries.js';
import { StaleNote } from './channel-run-sheet.js';

const LINK_CLS =
  'min-w-0 truncate rounded-item text-sm font-medium text-fg transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

const chLink = (c: ChannelListItem) => (
  <Link to="/channels/$channelId" params={{ channelId: c.id }} title={c.name} className={LINK_CLS}>
    {c.name}
  </Link>
);
const muted = (t: string) => <span className="text-muted-foreground">{t}</span>;
const unread = (n: number) => (n > 0 ? <Badge aria-label={`${n} 条未读`}>{n}</Badge> : muted('—'));

const cols: DataColumn<ChannelListItem>[] = [
  {
    id: 'name',
    header: '频道',
    locked: true,
    width: 'minmax(180px,1.2fr)',
    cell: (c) => (
      <div className="flex min-w-0 items-center gap-2">
        {chLink(c)}
        {c.archivedAt && <Badge variant="outline">已关闭</Badge>}
      </div>
    ),
  },
  {
    id: 'last',
    header: '最近消息',
    width: 'minmax(200px,2fr)',
    cell: (c) => c.lastMessage?.body ?? muted('尚未发起讨论'),
  },
  { id: 'members', header: '成员', numeric: true, width: '72px', cell: (c) => c.memberCount },
  { id: 'agents', header: '智能体', numeric: true, width: '80px', cell: (c) => c.agentCount },
  { id: 'unread', header: '未读', width: '72px', cell: (c) => unread(c.unreadCount) },
  { id: 'updatedAt', header: '更新时间', width: '112px', cell: (c) => formatRelative(c.updatedAt) },
];

const EMPTY = {
  variant: 'stage',
  scale: 'page',
  specimen: 'channels',
  title: '创建团队协作频道',
  description: '在同一频道内邀请成员与多位专家共同讨论并追踪执行过程。',
} as const;

export function ChannelsPage() {
  const me = useQuery(meQuery);
  const chs = useChannels();
  const create = useCreateChannel();
  const nav = useNavigate({ from: '/channels/' });
  const search = useSearch({ from: '/_shell/channels/' });
  const [creating, setCreating] = useState(false);

  const canCreate = can(me.data, 'conversations.create');
  const items = chs.data ?? [];
  const has = items.length > 0;
  const status = chs.isPending ? 'pending' : chs.isError && !chs.data ? 'error' : 'success';
  const createBtn = canCreate ? (
    <Button onClick={() => setCreating(true)}>
      <Plus aria-hidden="true" />
      新建频道
    </Button>
  ) : undefined;
  const open = (c: ChannelListItem) =>
    void nav({ to: '/channels/$channelId', params: { channelId: c.id } });
  const setView = (view: ListView) =>
    void nav({ to: '/channels', search: { ...search, view }, replace: true });
  const retry = () => void chs.refetch();
  const lock = !canCreate ? (
    <span className="inline-flex items-center gap-1.5">
      <Lock className="size-3.5" aria-hidden="true" />
      管理员把你加入频道后，频道会显示在这里。
    </span>
  ) : undefined;

  return (
    <CrudCollection
      title="频道"
      description={has ? `${chs.hasNextPage ? '已加载' : '共'} ${items.length} 个频道` : undefined}
      headerActions={status !== 'success' || has ? createBtn : undefined}
      rows={items}
      rowKey={(c) => c.id}
      rowLabel={(c) => c.name}
      columns={cols}
      tableLabel="频道列表"
      storageKey="channels.columns"
      onRowClick={open}
      view={search.view ?? 'cards'}
      onViewChange={has ? setView : undefined}
      status={status}
      error={chs.error}
      onRetry={retry}
      card={{
        title: chLink,
        subtitle: (c) => c.description || undefined,
        badge: (c) => (c.archivedAt ? <Badge variant="outline">已关闭</Badge> : null),
      }}
      beforeContent={
        chs.isRefetchError && chs.data ? (
          <StaleNote title="刷新失败，已保留加载的内容" error={chs.error} onRetry={retry} />
        ) : null
      }
      empty={{ ...EMPTY, action: createBtn, footer: lock }}
      cursorFooter={
        has ? { className: 'pt-2', query: chs, errorTitle: '列表没有加载完' } : undefined
      }
      extra={
        creating && (
          <FormDialog
            title="新建频道"
            schema={channelCreateSchema}
            defaultValues={{ name: '', description: '' }}
            submitLabel="创建频道"
            pendingLabel="创建中…"
            draft="新建频道草稿会丢失。"
            pending={create.isPending}
            onClose={() => setCreating(false)}
            onSubmit={async ({ name, description }) => {
              const d = description?.trim();
              const ch = await create.mutateAsync({ name, ...(d ? { description: d } : {}) });
              void nav({
                to: '/channels/$channelId',
                params: { channelId: ch.id },
                ignoreBlocker: true,
              });
            }}
          >
            {(f, { pending }) => {
              const fc = { control: f.control, disabled: pending };
              return (
                <>
                  <FormField {...fc} name="name" label="名称" placeholder="例如：产品发布" />
                  <TextareaField
                    {...fc}
                    name="description"
                    label="描述"
                    placeholder="这个频道用来做什么"
                  />
                </>
              );
            }}
          </FormDialog>
        )
      }
    />
  );
}
