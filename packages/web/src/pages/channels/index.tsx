import { type ChannelListItem, channelCreateSchema } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { Hash, Lock, Plus } from 'lucide-react';
import { useState } from 'react';
import type { DataColumn } from '../../components/data-table.js';
import { FormDialog, RhfInput, RhfTextarea } from '../../components/form-fields.js';
import { DataView as ListDataView } from '../../components/list-scaffold.js';
import { Page, PageBody, PageHeader, PageSection, PageTopbar } from '../../components/page.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '../../components/ui/card.js';
import { type ListView, ViewToggle } from '../../components/view-toggle.js';
import { can } from '../../lib/access.js';
import { formatRelative } from '../../lib/format.js';
import { meQuery, useChannels, useCreateChannel } from '../../lib/queries.js';
import { col } from '../../lib/table-columns.js';
import { toastError } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';

const CHANNEL_COLUMNS: DataColumn<ChannelListItem>[] = [
  {
    id: 'name',
    header: '频道',
    cell: (c) => (
      <div className="flex max-w-72 min-w-0 items-center gap-2">
        <Link
          to="/channels/$channelId"
          params={{ channelId: c.id }}
          title={c.name}
          className="min-w-0 truncate rounded-item text-sm font-medium text-fg transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {c.name}
        </Link>
        {c.archivedAt ? <Badge variant="outline">已关闭</Badge> : null}
      </div>
    ),
  },
  {
    id: 'lastMessage',
    header: '最近消息',
    cell: (c) => (
      <span className="block max-w-96 truncate">
        {c.lastMessage === null ? (
          <span className="text-muted-foreground">尚未发起讨论</span>
        ) : (
          c.lastMessage.body
        )}
      </span>
    ),
  },
  {
    id: 'members',
    header: '成员',
    numeric: true,
    cell: (c) => <span className="text-muted-foreground">{c.memberCount}</span>,
  },
  {
    id: 'agents',
    header: '智能体',
    numeric: true,
    cell: (c) => <span className="text-muted-foreground">{c.agentCount}</span>,
  },
  {
    id: 'unread',
    header: '未读',
    cell: (c) =>
      c.unreadCount > 0 ? (
        <Badge aria-label={`${c.unreadCount} 条未读`}>{c.unreadCount}</Badge>
      ) : (
        <span className="text-muted-foreground">—</span>
      ),
  },
  col.date<ChannelListItem>('updatedAt', '更新时间', (c) => c.updatedAt, {
    mode: 'relative',
    sortable: false,
  }),
  col.actions<ChannelListItem>((c) => (
    <Link
      to="/channels/$channelId"
      params={{ channelId: c.id }}
      aria-label={`进入频道 ${c.name}`}
      className="text-link underline underline-offset-2 hover:text-link/80"
    >
      进入
    </Link>
  )),
];

export function ChannelsPage() {
  const me = useQuery(meQuery);
  const channels = useChannels();
  const navigate = useNavigate({ from: '/channels/' });
  const search = useSearch({ from: '/_shell/channels/' });
  const view = search.view ?? 'cards';
  const setView = (next: ListView): void =>
    void navigate({ to: '/channels', search: { ...search, view: next }, replace: true });
  const canCreate = can(me.data, 'conversations.create');
  const [creating, setCreating] = useState(false);
  const items = channels.data ?? [];
  const showCreate =
    canCreate &&
    (channels.isPending || (channels.isError && channels.data === undefined) || items.length > 0);

  return (
    <Page>
      <PageTopbar>
        <PageHeader
          title="频道"
          {...(items.length > 0
            ? {
                description: channels.hasNextPage
                  ? `已加载 ${items.length} 个频道`
                  : `共 ${items.length} 个频道`,
              }
            : {})}
          actions={
            items.length > 0 || showCreate ? (
              <>
                {items.length > 0 ? <ViewToggle value={view} onChange={setView} /> : null}
                {showCreate ? (
                  <Button onClick={() => setCreating(true)}>
                    <Plus aria-hidden="true" />
                    新建频道
                  </Button>
                ) : null}
              </>
            ) : undefined
          }
        />
      </PageTopbar>
      <PageBody>
        <PageSection divided={false}>
          <ListDataView
            view={view}
            items={items}
            itemKey={(c) => c.id}
            label="频道列表"
            columns={CHANNEL_COLUMNS}
            isLoading={channels.isPending}
            error={channels.isError && channels.data === undefined ? channels.error : undefined}
            refreshError={
              channels.isRefetchError && channels.data !== undefined ? channels.error : undefined
            }
            refreshErrorTitle="刷新失败，已保留加载的内容"
            onRetry={() => void channels.refetch()}
            loadingRows={4}
            empty={{
              specimen: 'channels',
              scale: 'page',
              title: '创建团队协作频道',
              description: '在同一频道内邀请成员与多位专家共同讨论并追踪执行过程。',
              action: canCreate ? (
                <Button onClick={() => setCreating(true)}>
                  <Plus data-icon="inline-start" aria-hidden="true" />
                  新建频道
                </Button>
              ) : undefined,
              footer: !canCreate ? (
                <span className="inline-flex items-center gap-1.5">
                  <Lock className="size-3.5" aria-hidden="true" />
                  管理员把你加入频道后，频道会显示在这里。
                </span>
              ) : undefined,
            }}
            pagination={{ className: 'pt-2', query: channels, errorTitle: '列表没有加载完' }}
            renderCard={(channel) => <ChannelCard channel={channel} />}
          />
        </PageSection>
      </PageBody>
      {creating ? <CreateChannelDialog onClose={() => setCreating(false)} /> : null}
    </Page>
  );
}

function ChannelCard({ channel }: { channel: ChannelListItem }) {
  return (
    <Link
      to="/channels/$channelId"
      params={{ channelId: channel.id }}
      className="group block h-full rounded-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <Card hover="lift" gap="sm" muted={Boolean(channel.archivedAt)} className="h-full min-h-44">
        <CardHeader className="grid-cols-[auto_minmax(0,1fr)_auto]! items-start gap-3">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-item bg-sunken text-muted-foreground">
            <Hash aria-hidden="true" />
          </span>
          <div className="flex min-w-0 flex-col gap-1">
            <CardTitle>
              <h2 className="flex min-w-0 items-center gap-2">
                <span
                  className="min-w-0 truncate text-base font-medium text-fg transition-colors group-hover:text-primary"
                  title={channel.name}
                >
                  {channel.name}
                </span>
                {channel.archivedAt ? <Badge variant="outline">已关闭</Badge> : null}
              </h2>
            </CardTitle>
            {channel.description ? (
              <CardDescription className="line-clamp-1">{channel.description}</CardDescription>
            ) : null}
          </div>
          {channel.unreadCount > 0 ? (
            <Badge aria-label={`${channel.unreadCount} 条未读`}>{channel.unreadCount}</Badge>
          ) : null}
        </CardHeader>
        <CardContent className="flex flex-1 flex-col justify-center">
          <p className="line-clamp-2 text-sm text-muted-foreground">
            {channel.lastMessage === null ? '尚未发起讨论' : channel.lastMessage.body}
          </p>
        </CardContent>
        <CardContent>
          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span className="min-w-0 truncate">
              {channel.memberCount} 成员 · {channel.agentCount} 智能体
            </span>
            <span className="shrink-0 whitespace-nowrap">{formatRelative(channel.updatedAt)}</span>
          </div>
        </CardContent>
      </Card>
    </Link>
  );
}

function CreateChannelDialog({ onClose }: { onClose: () => void }) {
  const navigate = useNavigate();
  const create = useCreateChannel();
  const rhf = useZodForm(channelCreateSchema, { defaultValues: { name: '', description: '' } });
  const pending = create.isPending || rhf.formState.isSubmitting;

  return (
    <FormDialog
      title="新建频道"
      size="md"
      isDirty={rhf.formState.isDirty}
      isSubmitting={pending}
      submitLabel="创建频道"
      submittingLabel="创建中…"
      confirmDiscard={{ draft: '新建频道草稿会丢失。' }}
      onClose={onClose}
      onSubmit={rhf.handleSubmit(async (values) => {
        const description = values.description?.trim();
        try {
          const channel = await create.mutateAsync({
            name: values.name,
            ...(description ? { description } : {}),
          });
          onClose();
          void navigate({
            to: '/channels/$channelId',
            params: { channelId: channel.id },
            ignoreBlocker: true,
          });
        } catch (error) {
          toastError(error);
        }
      })}
    >
      <RhfInput
        control={rhf.control}
        name="name"
        id="channel-name"
        label="名称"
        placeholder="例如：产品发布"
        disabled={pending}
      />
      <RhfTextarea
        control={rhf.control}
        name="description"
        id="channel-description"
        label="描述"
        rows={3}
        placeholder="这个频道用来做什么"
        disabled={pending}
      />
    </FormDialog>
  );
}
