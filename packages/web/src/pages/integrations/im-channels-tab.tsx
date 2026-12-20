import type { ImChannel, ImChannelTestResult } from '@agentport/shared';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import * as I from 'lucide-react';
import { useMemo, useState } from 'react';

import { useInspector } from '../../components/detail-inspector.js';
import {
  IM_CHANNELS_KEY,
  IM_PLATFORM_GUIDE,
  IM_PLATFORM_LABEL,
  IM_SESSION_MODE_LABEL,
  imCallbackFullUrl,
  ImChannelDialog,
} from '../../components/integrations/im-channel-dialogs.js';
import * as S from '../../components/integrations/shared.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import { formatDateTime } from '../../lib/format.js';
import { rpc } from '../../lib/orpc.js';
import * as q from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { dtCell, type ImPlatformFilter, IntegrationTab, runAction, type SharedTabProps } from './tab-shell.js';

const PLATFORM_FILTER_OPTS = [
  { value: 'all', label: '全部平台' },
  { value: 'feishu', label: '飞书' },
  { value: 'wecom', label: '企业微信' },
  { value: 'dingtalk', label: '钉钉' },
  { value: 'slack', label: 'Slack' },
];

const statusBadge = (c: ImChannel) => (
  <StatusBadge tone={c.enabled ? 'success' : 'default'}>{c.enabled ? '已启用' : '已停用'}</StatusBadge>
);

const platformBadge = (c: ImChannel) => <StatusBadge>{IM_PLATFORM_LABEL[c.platform]}</StatusBadge>;

function configSummaryRows(c: ImChannel): [string, string, boolean?][] {
  const rows: [string, string, boolean?][] = [];
  if (c.config.appId) rows.push(['App ID', c.config.appId, true]);
  if (c.config.corpId) rows.push(['企业 CorpID', c.config.corpId, true]);
  if (c.config.agentId) rows.push(['应用 AgentID', c.config.agentId, true]);
  if (c.config.botUserId) rows.push(['Bot User ID', c.config.botUserId, true]);
  rows.push(['密钥凭证', c.hasSecrets ? '已加密保存' : '未配置']);
  return rows;
}

export function ImChannelsTab(p: SharedTabProps & { filterAgentId?: string | undefined; platform: ImPlatformFilter }) {
  const qc = useQueryClient();
  const agents = q.useAgents();
  const insp = useInspector<ImChannel>();
  const [editing, setEditing] = useState<ImChannel | null>(null);
  const [deleting, setDeleting] = useState<ImChannel | null>(null);
  const [testResults, setTestResults] = useState<Record<string, ImChannelTestResult>>({});

  const query = useInfiniteQuery({
    queryKey: [...IM_CHANNELS_KEY, p.filterAgentId ?? 'all', p.platform],
    queryFn: ({ pageParam, signal }) =>
      rpc.integrations.imChannels.list(
        {
          query: {
            limit: 50,
            ...(pageParam ? { cursor: pageParam } : {}),
            ...(p.filterAgentId ? { agentId: p.filterAgentId } : {}),
            ...(p.platform !== 'all' ? { platform: p.platform } : {}),
          },
        },
        { signal },
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    select: (data) => data.pages.flatMap((pg) => pg.items),
  });

  const toggleMut = useMutation({
    mutationFn: (v: { id: string; enabled: boolean }) =>
      rpc.integrations.imChannels.update({ params: { id: v.id }, body: { enabled: v.enabled } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: IM_CHANNELS_KEY }),
  });

  const testMut = useMutation({
    mutationFn: (id: string) => rpc.integrations.imChannels.test({ params: { id } }),
    onSuccess: (res, id) => {
      setTestResults((prev) => ({ ...prev, [id]: res }));
      const suffix = res.latencyMs !== undefined ? `（${res.latencyMs}ms）` : '';
      if (res.ok) toastSuccess(`${res.message}${suffix}`);
      else toastError(new Error(`${res.message}${suffix}`));
    },
    onError: toastError,
  });

  const removeMut = useMutation({
    mutationFn: (id: string) => rpc.integrations.imChannels.remove({ params: { id } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: IM_CHANNELS_KEY }),
  });

  const allRows = useMemo(() => query.data ?? [], [query.data]);
  const agentNameById = useMemo(() => new Map((agents.data ?? []).map((a) => [a.id, a.name])), [agents.data]);
  const term = p.query.trim().toLowerCase();
  const rows = useMemo(
    () =>
      allRows.filter((c) => {
        if (!term) return true;
        const aName = c.agentName ?? agentNameById.get(c.agentId) ?? '';
        return [c.name, aName, IM_PLATFORM_LABEL[c.platform], c.callbackPath].some((v) =>
          v.toLowerCase().includes(term),
        );
      }),
    [allRows, agentNameById, term],
  );

  const testingId = testMut.isPending ? (testMut.variables ?? null) : null;

  return (
    <>
      <IntegrationTab
        {...p}
        inspectorRef={insp}
        queryRes={query}
        allRows={allRows}
        rows={rows}
        badge={statusBadge}
        cardRows={(c) => [
          { label: '平台', value: platformBadge(c) },
          { label: '绑定专家', value: S.trunc(c.agentName ?? agentNameById.get(c.agentId) ?? c.agentId) },
          { label: '会话模式', value: IM_SESSION_MODE_LABEL[c.sessionMode] },
        ]}
        meta={[
          '外部 IM 机器人',
          'pace.integrations.im-channels-columns',
          '搜索渠道名称、专家或平台…',
          '个 IM 机器人',
          '接入外部 IM 机器人',
          '将专家接入飞书、企业微信、钉钉或 Slack，自动处理回调验签与会话绑定。',
          '新建 IM 机器人',
          '没有符合条件的 IM 机器人渠道',
          '更多 IM 机器人渠道没有加载出来',
        ]}
        filterSpecs={[['imPlatform', p.platform, 'IM 平台', '平台', PLATFORM_FILTER_OPTS, 'w-32']]}
        cols={[
          ['name', '名称', (c) => S.trunc(c.name, 'font-medium text-fg'), '160/1.2', 'L', 'name'],
          ['platform', '平台', platformBadge, '96', '', 'platform'],
          [
            'agent',
            '绑定专家',
            (c) => S.trunc(c.agentName ?? agentNameById.get(c.agentId) ?? c.agentId),
            '140/1',
            '',
            (c) => c.agentName ?? c.agentId,
          ],
          [
            'sessionMode',
            '会话模式',
            (c) => S.trunc(IM_SESSION_MODE_LABEL[c.sessionMode], 'text-xs'),
            '88',
            '',
            'sessionMode',
          ],
          [
            'callback',
            '回调地址',
            (c) => S.copyInline(imCallbackFullUrl(c.callbackPath), '复制 Webhook 回调地址'),
            '220/1.4',
            'H',
            'callbackPath',
          ],
          ['updatedAt', '更新时间', (c) => dtCell(c.updatedAt), '132', '', 'updatedAt'],
          ['status', '状态', statusBadge, '88', '', (c) => (c.enabled ? 0 : 1)],
        ]}
        inspector={{
          size: 'md',
          title: (c) => c.name,
          eyebrow: (c) => (
            <>
              {platformBadge(c)}
              {statusBadge(c)}
              <StatusBadge>{IM_SESSION_MODE_LABEL[c.sessionMode]}</StatusBadge>
            </>
          ),
          description: (c) => `绑定专家：${c.agentName ?? agentNameById.get(c.agentId) ?? c.agentId}`,
          footer: (c) =>
            p.canManage ? (
              <div className="flex flex-wrap justify-end gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={testingId !== null}
                  aria-busy={testingId === c.id}
                  onClick={() => testMut.mutate(c.id)}
                >
                  <I.Activity data-icon="inline-start" aria-hidden="true" />
                  {testingId === c.id ? '测试中…' : '连通性测试'}
                </Button>
                <Button variant="outline" size="sm" onClick={() => setEditing(c)}>
                  <I.Pencil data-icon="inline-start" aria-hidden="true" /> 编辑配置
                </Button>
                <Button variant="destructive" size="sm" onClick={() => setDeleting(c)}>
                  删除渠道
                </Button>
              </div>
            ) : undefined,
          sections: (c) => {
            const testResult = testResults[c.id];
            return [
              {
                title: '基本信息与回调地址',
                rows: S.rowsOf([
                  ['渠道 ID', S.copyInline(c.id, '复制渠道 ID'), true],
                  ['IM 平台', IM_PLATFORM_LABEL[c.platform]],
                  ['会话模式', IM_SESSION_MODE_LABEL[c.sessionMode]],
                  ['Webhook 回调 URL', S.copyInline(imCallbackFullUrl(c.callbackPath), '复制 Webhook 回调地址'), true],
                  ['欢迎语', c.welcomeMessage || '未设置'],
                  ['创建时间', formatDateTime(c.createdAt)],
                ]),
              },
              {
                title: '平台配置参数',
                rows: S.rowsOf(configSummaryRows(c)),
              },
              ...(testResult
                ? [
                    {
                      title: '最近连通性测试',
                      content: (
                        <div className="flex flex-col gap-1.5 rounded-card border border-line bg-sunken px-3.5 py-2.5 text-xs">
                          <div className="flex items-center justify-between gap-2">
                            <StatusBadge tone={testResult.ok ? 'success' : 'danger'}>
                              {testResult.ok ? '连通正常' : '测试失败'}
                            </StatusBadge>
                            {testResult.latencyMs !== undefined && (
                              <span className="font-mono text-2xs tabular-nums text-muted-foreground">
                                {testResult.latencyMs}ms
                              </span>
                            )}
                          </div>
                          <p className="text-fg [overflow-wrap:anywhere]">{testResult.message}</p>
                        </div>
                      ),
                    },
                  ]
                : []),
              {
                title: '接入指引',
                content: (
                  <p className="text-xs leading-relaxed text-muted-foreground">{IM_PLATFORM_GUIDE[c.platform]}</p>
                ),
              },
            ];
          },
        }}
        confirm={
          deleting && {
            open: true,
            title: `删除 IM 机器人「${deleting.name}」？`,
            description: '删除后 Webhook 回调地址将立即失效，外部平台发来的消息不再被处理。',
            confirmLabel: '删除渠道',
            onClose: () => setDeleting(null),
            onConfirm: async () => {
              await removeMut.mutateAsync(deleting.id);
              toastSuccess('IM 机器人渠道已删除');
              if (insp.item?.id === deleting.id) insp.close();
            },
          }
        }
        menuItems={(c) =>
          p.canManage
            ? [
                {
                  label: testingId === c.id ? '测试中…' : '连通性测试',
                  icon: I.Activity,
                  disabled: testingId !== null,
                  onSelect: () => testMut.mutate(c.id),
                },
                { label: '编辑配置', icon: I.Pencil, onSelect: () => setEditing(c) },
                {
                  label: c.enabled ? '停用渠道' : '启用渠道',
                  icon: c.enabled ? I.Pause : I.Play,
                  onSelect: () =>
                    void runAction(
                      () => toggleMut.mutateAsync({ id: c.id, enabled: !c.enabled }),
                      c.enabled ? '已停用 IM 机器人渠道' : '已启用 IM 机器人渠道',
                    ),
                },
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

      {editing && <ImChannelDialog editing={editing} onClose={() => setEditing(null)} />}
    </>
  );
}
