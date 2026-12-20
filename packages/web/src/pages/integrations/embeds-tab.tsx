import type { EmbedChannel } from '@agentport/shared';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import * as I from 'lucide-react';
import { useMemo, useState } from 'react';

import { CodeBlock } from '../../components/code-block.js';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { useInspector } from '../../components/detail-inspector.js';
import {
  buildFloatingWidgetSnippet,
  buildIframeSnippet,
  EMBED_CHANNELS_KEY,
  EmbedChannelDialog,
  embedFullUrl,
  embedPath,
  THEME_LABEL,
} from '../../components/integrations/embed-dialogs.js';
import * as S from '../../components/integrations/shared.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import * as Tabs from '../../components/ui/tabs.js';
import { formatDateTime } from '../../lib/format.js';
import { rpc } from '../../lib/orpc.js';
import * as q from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { dtCell, IntegrationTab, runAction, type SharedTabProps } from './tab-shell.js';

const embedBadge = (c: EmbedChannel) => (
  <StatusBadge tone={c.enabled ? 'success' : 'default'}>{c.enabled ? '已启用' : '已停用'}</StatusBadge>
);

function EmbedPreviewSection({ channel }: { channel: EmbedChannel }) {
  const [reloadNonce, setReloadNonce] = useState(0);
  const [snippetTab, setSnippetTab] = useState<'iframe' | 'script'>('iframe');
  const url = embedPath(channel.publicToken);
  const fullUrl = embedFullUrl(channel.publicToken);
  const iframeCode = buildIframeSnippet(channel);
  const scriptCode = buildFloatingWidgetSnippet(channel);

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-fg">实时预览</span>
          <div className="flex items-center gap-1.5">
            <Button type="button" variant="outline" size="sm" onClick={() => setReloadNonce((n) => n + 1)}>
              <I.RefreshCw data-icon="inline-start" aria-hidden="true" /> 刷新
            </Button>
            <a
              href={url}
              target="_blank"
              rel="noreferrer noopener"
              className={buttonVariants({ variant: 'outline', size: 'sm' })}
            >
              <I.ExternalLink data-icon="inline-start" aria-hidden="true" /> 新窗口打开
            </a>
          </div>
        </div>
        {channel.enabled ? (
          <iframe
            key={`${channel.publicToken}-${reloadNonce}`}
            src={url}
            title={`预览 ${channel.name}`}
            className="h-96 w-full rounded-card border border-line bg-surface"
          />
        ) : (
          <div className="flex h-36 items-center justify-center rounded-card border border-line bg-sunken text-xs text-muted-foreground">
            渠道已停用，启用后可预览。
          </div>
        )}
      </div>

      <div className="flex flex-col gap-2">
        <Tabs.Tabs value={snippetTab} onValueChange={(v) => setSnippetTab(v === 'script' ? 'script' : 'iframe')}>
          <Tabs.TabsList aria-label="嵌入代码格式">
            <Tabs.TabsTrigger value="iframe">iframe 嵌入</Tabs.TabsTrigger>
            <Tabs.TabsTrigger value="script">悬浮气泡 Script</Tabs.TabsTrigger>
          </Tabs.TabsList>
        </Tabs.Tabs>
        <CodeBlock
          code={snippetTab === 'iframe' ? iframeCode : scriptCode}
          maxHeight="14rem"
          copyLabel="复制嵌入代码"
        />
        <p className="text-xs text-muted-foreground">
          直接访问地址：<span className="font-mono break-all text-fg">{fullUrl}</span>
        </p>
      </div>
    </div>
  );
}

export function EmbedsTab(p: SharedTabProps & { filterAgentId?: string | undefined }) {
  const qc = useQueryClient();
  const agents = q.useAgents();
  const insp = useInspector<EmbedChannel>();
  const [editing, setEditing] = useState<EmbedChannel | null>(null);
  const [rotating, setRotating] = useState<EmbedChannel | null>(null);
  const [deleting, setDeleting] = useState<EmbedChannel | null>(null);

  const query = useInfiniteQuery({
    queryKey: [...EMBED_CHANNELS_KEY, p.filterAgentId ?? 'all'],
    queryFn: ({ pageParam, signal }) =>
      rpc.integrations.embedChannels.list(
        {
          query: {
            limit: 50,
            ...(pageParam ? { cursor: pageParam } : {}),
            ...(p.filterAgentId ? { agentId: p.filterAgentId } : {}),
          },
        },
        { signal },
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    select: (data) => data.pages.flatMap((pg) => pg.items),
  });

  const updateMut = useMutation({
    mutationFn: (v: { id: string; enabled: boolean }) =>
      rpc.integrations.embedChannels.update({ params: { id: v.id }, body: { enabled: v.enabled } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: EMBED_CHANNELS_KEY }),
  });

  const rotateMut = useMutation({
    mutationFn: (id: string) => rpc.integrations.embedChannels.rotateToken({ params: { id } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: EMBED_CHANNELS_KEY }),
  });

  const removeMut = useMutation({
    mutationFn: (id: string) => rpc.integrations.embedChannels.remove({ params: { id } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: EMBED_CHANNELS_KEY }),
  });

  const allRows = useMemo(() => query.data ?? [], [query.data]);
  const agentNameById = useMemo(() => new Map((agents.data ?? []).map((a) => [a.id, a.name])), [agents.data]);
  const term = p.query.trim().toLowerCase();
  const rows = useMemo(
    () =>
      allRows.filter((c) => {
        if (!term) return true;
        const aName = c.agentName ?? agentNameById.get(c.agentId) ?? '';
        return [c.name, aName, c.publicToken, ...c.allowedOrigins].some((v) => v.toLowerCase().includes(term));
      }),
    [allRows, agentNameById, term],
  );

  return (
    <>
      <IntegrationTab
        {...p}
        inspectorRef={insp}
        queryRes={query}
        allRows={allRows}
        rows={rows}
        badge={embedBadge}
        cardRows={(c) => [
          { label: '绑定专家', value: S.trunc(c.agentName ?? agentNameById.get(c.agentId) ?? c.agentId) },
          { label: '主题', value: THEME_LABEL[c.theme] },
          {
            label: '限流配额',
            value: S.trunc(
              `${c.rateLimitPerMinute}/分 · ${c.rateLimitPerDay}/天`,
              'text-xs tabular-nums text-muted-foreground',
            ),
          },
        ]}
        meta={[
          '网站嵌入',
          'pace.integrations.embeds-columns',
          '搜索渠道名称、专家或来源域名…',
          '个嵌入渠道',
          '发布网站嵌入挂件',
          '将已发布专家一键嵌入到官网、文档站或帮助中心，支持域名白名单与限流。',
          '新建网站嵌入',
          '没有符合条件的网站嵌入渠道',
          '更多嵌入渠道没有加载出来',
        ]}
        filterSpecs={[]}
        cols={[
          ['name', '名称', (c) => S.trunc(c.name, 'font-medium text-fg'), '160/1.2', 'L', 'name'],
          [
            'agent',
            '绑定专家',
            (c) => S.trunc(c.agentName ?? agentNameById.get(c.agentId) ?? c.agentId),
            '140/1',
            '',
            (c) => c.agentName ?? c.agentId,
          ],
          ['theme', '主题', (c) => S.trunc(THEME_LABEL[c.theme], 'text-xs'), '84', '', 'theme'],
          [
            'rate',
            '限流配额',
            (c) =>
              S.trunc(
                `${c.rateLimitPerMinute}/分 · ${c.rateLimitPerDay}/天`,
                'text-xs tabular-nums text-muted-foreground',
              ),
            '140',
            '',
            'rateLimitPerMinute',
          ],
          [
            'origins',
            '来源白名单',
            (c) =>
              S.trunc(
                c.allowedOrigins.length > 0 ? `${c.allowedOrigins.length} 个来源` : '不限来源',
                'text-xs text-muted-foreground',
              ),
            '112',
            'H',
            (c) => c.allowedOrigins.length,
          ],
          ['updatedAt', '更新时间', (c) => dtCell(c.updatedAt), '132', '', 'updatedAt'],
          ['status', '状态', embedBadge, '88', '', (c) => (c.enabled ? 0 : 1)],
        ]}
        inspector={{
          size: 'lg',
          title: (c) => c.name,
          eyebrow: (c) => (
            <>
              {embedBadge(c)}
              <StatusBadge>{THEME_LABEL[c.theme]}</StatusBadge>
            </>
          ),
          description: (c) => `绑定专家：${c.agentName ?? agentNameById.get(c.agentId) ?? c.agentId}`,
          footer: (c) =>
            p.canManage ? (
              <div className="flex flex-wrap justify-end gap-2">
                <Button variant="outline" size="sm" onClick={() => setEditing(c)}>
                  <I.Pencil data-icon="inline-start" aria-hidden="true" /> 编辑配置
                </Button>
                <Button variant="outline" size="sm" onClick={() => setRotating(c)}>
                  <I.KeyRound data-icon="inline-start" aria-hidden="true" /> 轮换 Token
                </Button>
                <Button variant="destructive" size="sm" onClick={() => setDeleting(c)}>
                  删除渠道
                </Button>
              </div>
            ) : undefined,
          sections: (c) => [
            {
              title: '基本信息',
              rows: S.rowsOf([
                ['渠道 ID', S.copyInline(c.id, '复制渠道 ID'), true],
                ['公开 Token', S.copyInline(c.publicToken, '复制 Token'), true],
                ['嵌入地址', S.copyInline(embedFullUrl(c.publicToken), '复制嵌入地址'), true],
                ['限流配额', `${c.rateLimitPerMinute} 次/分 · ${c.rateLimitPerDay} 次/天`],
                ['欢迎语', c.welcomeMessage || '未设置'],
                ['创建时间', formatDateTime(c.createdAt)],
              ]),
            },
            {
              title: '允许的来源域名',
              content:
                c.allowedOrigins.length === 0 ? (
                  <p className="text-xs text-muted-foreground">未配置白名单，允许任意站点嵌入。</p>
                ) : (
                  <ul className="flex flex-col gap-1">
                    {c.allowedOrigins.map((origin) => (
                      <li key={origin} className="font-mono text-xs text-fg">
                        {origin}
                      </li>
                    ))}
                  </ul>
                ),
            },
            {
              title: '预览与嵌入代码',
              content: <EmbedPreviewSection channel={c} />,
            },
          ],
        }}
        confirm={
          deleting && {
            open: true,
            title: `删除嵌入渠道「${deleting.name}」？`,
            description: '删除后原嵌入地址立即失效，访客将无法继续通过该挂件对话。',
            confirmLabel: '删除渠道',
            onClose: () => setDeleting(null),
            onConfirm: async () => {
              await removeMut.mutateAsync(deleting.id);
              toastSuccess('嵌入渠道已删除');
              if (insp.item?.id === deleting.id) insp.close();
            },
          }
        }
        menuItems={(c) =>
          p.canManage
            ? [
                { label: '编辑配置', icon: I.Pencil, onSelect: () => setEditing(c) },
                {
                  label: c.enabled ? '停用渠道' : '启用渠道',
                  icon: c.enabled ? I.Pause : I.Play,
                  onSelect: () =>
                    void runAction(
                      () => updateMut.mutateAsync({ id: c.id, enabled: !c.enabled }),
                      c.enabled ? '已停用嵌入渠道' : '已启用嵌入渠道',
                    ),
                },
                { label: '轮换 Token', icon: I.KeyRound, onSelect: () => setRotating(c) },
                {
                  label: '删除渠道',
                  icon: I.Trash2,
                  danger: true,
                  separatorBefore: true,
                  onSelect: () => setDeleting(c),
                },
              ]
            : []
        }
      />

      {editing && <EmbedChannelDialog editing={editing} onClose={() => setEditing(null)} />}

      <ConfirmDialog
        open={rotating !== null}
        onClose={() => setRotating(null)}
        title={`轮换「${rotating?.name ?? ''}」的公开 Token？`}
        description="轮换后旧嵌入地址会立即失效，请及时更新外部网站的 iframe 或脚本代码。"
        confirmLabel="确认轮换"
        confirmDisabled={rotateMut.isPending}
        onConfirm={async () => {
          if (!rotating) return;
          try {
            await rotateMut.mutateAsync(rotating.id);
            toastSuccess('公开 Token 已轮换');
            setRotating(null);
          } catch (err) {
            toastError(err);
          }
        }}
      />
    </>
  );
}
