import { type ChannelListItem, channelCreateSchema } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { Hash, Lock, Plus } from 'lucide-react';
import { useState } from 'react';
import { CursorListFooter } from '../../components/cursor-list-footer.js';
import { FormDialog, FormField } from '../../components/form-fields.js';
import { ListStateBoundary } from '../../components/list-scaffold.js';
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
import { Input } from '../../components/ui/input.js';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '../../components/ui/table.js';
import { Textarea } from '../../components/ui/textarea.js';
import { type ListView, ViewToggle } from '../../components/view-toggle.js';
import { can } from '../../lib/access.js';
import { formatRelative } from '../../lib/format.js';
import { meQuery, useChannels, useCreateChannel } from '../../lib/queries.js';
import { toastError } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';

export function ChannelsPage() {
  const me = useQuery(meQuery);
  const channels = useChannels();
  const navigate = useNavigate({ from: '/channels/' });
  const search = useSearch({ from: '/_shell/channels/' });
  const view = search.view ?? 'cards';
  const setView = (next: ListView): void => {
    void navigate({ to: '/channels', search: { ...search, view: next }, replace: true });
  };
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
        <ListStateBoundary
          isLoading={channels.isPending}
          error={channels.isError && channels.data === undefined ? channels.error : undefined}
          refreshError={
            channels.isRefetchError && channels.data !== undefined ? channels.error : undefined
          }
          refreshErrorTitle="刷新失败，已保留加载的内容"
          onRetry={() => void channels.refetch()}
          loadingRows={4}
          loadingLayout={view === 'cards' ? 'cards' : 'rows'}
          isEmpty={items.length === 0}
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
        >
          <PageSection divided={false}>
            {view === 'cards' ? (
              <ul
                aria-label="频道列表"
                className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,256px),1fr))] gap-4 pt-2"
              >
                {items.map((channel) => (
                  <li key={channel.id} className="min-w-0">
                    <ChannelCard channel={channel} />
                  </li>
                ))}
              </ul>
            ) : (
              <Table aria-label="频道列表">
                <TableHeader>
                  <TableRow>
                    <TableHead>频道</TableHead>
                    <TableHead>最近消息</TableHead>
                    <TableHead>成员</TableHead>
                    <TableHead>智能体</TableHead>
                    <TableHead>未读</TableHead>
                    <TableHead>更新时间</TableHead>
                    <TableHead className="text-right">操作</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {items.map((channel) => (
                    <TableRow key={channel.id}>
                      <TableCell className="max-w-72">
                        <div className="flex min-w-0 items-center gap-2">
                          <Link
                            to="/channels/$channelId"
                            params={{ channelId: channel.id }}
                            title={channel.name}
                            className="min-w-0 truncate rounded-item text-sm font-medium text-fg transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            {channel.name}
                          </Link>
                          {channel.archivedAt ? <Badge variant="outline">已关闭</Badge> : null}
                        </div>
                      </TableCell>
                      <TableCell>
                        <span className="block max-w-96 truncate">
                          {channel.lastMessage === null ? (
                            <span className="text-muted-foreground">尚未发起讨论</span>
                          ) : (
                            channel.lastMessage.body
                          )}
                        </span>
                      </TableCell>
                      <TableCell className="tabular-nums text-muted-foreground">
                        {channel.memberCount}
                      </TableCell>
                      <TableCell className="tabular-nums text-muted-foreground">
                        {channel.agentCount}
                      </TableCell>
                      <TableCell>
                        {channel.unreadCount > 0 ? (
                          <Badge aria-label={`${channel.unreadCount} 条未读`}>
                            {channel.unreadCount}
                          </Badge>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </TableCell>
                      <TableCell className="text-muted-foreground">
                        {formatRelative(channel.updatedAt)}
                      </TableCell>
                      <TableCell className="text-right">
                        <Link
                          to="/channels/$channelId"
                          params={{ channelId: channel.id }}
                          aria-label={`进入频道 ${channel.name}`}
                          className="text-link underline underline-offset-2 hover:text-link/80"
                        >
                          进入
                        </Link>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </PageSection>
          <CursorListFooter className="pt-2" query={channels} errorTitle="列表没有加载完" />
        </ListStateBoundary>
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
  const {
    register,
    handleSubmit,
    formState: { errors, isDirty, isSubmitting },
  } = useZodForm(channelCreateSchema, { defaultValues: { name: '', description: '' } });
  const pending = create.isPending || isSubmitting;

  return (
    <FormDialog
      title="新建频道"
      size="md"
      isDirty={isDirty}
      isSubmitting={pending}
      submitLabel="创建频道"
      submittingLabel="创建中…"
      confirmDiscard={{ draft: '新建频道草稿会丢失。' }}
      onClose={onClose}
      onSubmit={handleSubmit(async (values) => {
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
      <FormField
        label="名称"
        htmlFor="channel-name"
        error={errors.name?.message}
        disabled={pending}
      >
        <Input
          {...register('name')}
          id="channel-name"
          placeholder="例如：产品发布"
          disabled={pending}
          aria-invalid={Boolean(errors.name)}
          aria-describedby={errors.name ? 'channel-name-error' : undefined}
        />
      </FormField>
      <FormField
        label="描述"
        htmlFor="channel-description"
        error={errors.description?.message}
        disabled={pending}
      >
        <Textarea
          {...register('description')}
          id="channel-description"
          rows={3}
          placeholder="这个频道用来做什么"
          disabled={pending}
          aria-invalid={Boolean(errors.description)}
          aria-describedby={errors.description ? 'channel-description-error' : undefined}
        />
      </FormField>
    </FormDialog>
  );
}
