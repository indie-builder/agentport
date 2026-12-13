import type { WebhookEndpoint } from '@agentport/shared';
import * as I from 'lucide-react';
import { useMemo, useState } from 'react';

import { CopyButton } from '../../components/copy-button.js';
import * as CC from '../../components/crud-collection.js';
import { useInspector } from '../../components/detail-inspector.js';
import * as S from '../../components/integrations/shared.js';
import { WebhookDeliveriesSection } from '../../components/integrations/webhook-deliveries-section.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import { copyTextToClipboard } from '../../lib/chat-steering.js';
import { buildCliListenCommand } from '../../lib/cli-commands.js';
import { formatDateTime } from '../../lib/format.js';
import * as q from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import {
  dtCell,
  hookBadge,
  type HookDir,
  type HookStatus,
  IntegrationTab,
  monoList,
  runAction,
  type SharedTabProps,
  span,
} from './tab-shell.js';

const HOOK_STATUS_OPTS = CC.toOpts({ enabled: '已启用', disabled: '已停用' }, '全部状态');
const HOOK_DIR_OPTS = CC.toOpts(S.DIR_LABEL, '全部方向');

export function WebhooksTab(
  p: SharedTabProps & {
    direction: HookDir;
    status: HookStatus;
    onOpenDoc: (el?: HTMLElement | null) => void;
    onRotate: (e: WebhookEndpoint) => void;
  },
) {
  const endpoints = q.useWebhookEndpoints();
  const remove = q.useRemoveWebhookEndpoint();
  const update = q.useUpdateWebhookEndpoint();
  const testEndpoint = q.useTestWebhookEndpoint();
  const [deleting, setDeleting] = useState<WebhookEndpoint | null>(null);
  const insp = useInspector<WebhookEndpoint>();
  const allRows = useMemo(() => endpoints.data ?? [], [endpoints.data]);
  const term = p.query.trim().toLowerCase();
  const testing = (id: string) => testEndpoint.isPending && testEndpoint.variables === id;
  const toggling = (id: string) => update.isPending && update.variables?.id === id;

  const rows = useMemo(
    () =>
      allRows.filter((e) => {
        if (
          (p.direction !== 'all' && e.direction !== p.direction) ||
          (p.status === 'enabled' && !e.enabled) ||
          (p.status === 'disabled' && e.enabled)
        )
          return false;
        return (
          !term ||
          [e.name, e.id, e.url ?? '', e.agentName ?? '', e.agentId ?? '', S.inPath(e.id)].some((v) =>
            v.toLowerCase().includes(term),
          ) ||
          e.events.some((ev) => ev.toLowerCase().includes(term) || S.EVENT_LABEL[ev].toLowerCase().includes(term))
        );
      }),
    [allRows, p.direction, p.status, term],
  );
  const renderTarget = (e: WebhookEndpoint) => {
    const isIn = e.direction === 'inbound';
    const url = isIn ? S.inUrl(e.id) : e.url;
    return (
      <div className="flex min-w-0 items-center gap-1.5">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          {isIn && S.trunc(e.agentName ?? e.agentId ?? '—', 'text-fg')}
          <code className="block truncate font-mono text-xs text-muted-foreground" title={url ?? undefined}>
            {isIn ? `POST ${S.inPath(e.id)}` : (e.url ?? '—')}
          </code>
        </div>
        {url && <CopyButton value={url} label={`复制${isIn ? '入站' : '目标'} URL ${e.name}`} className="shrink-0" />}
      </div>
    );
  };

  const cliListenCmd = buildCliListenCommand();
  const copyCliListen = async () => {
    const ok = await copyTextToClipboard(cliListenCmd);
    if (ok) toastSuccess('已复制 CLI 监听命令');
    else toastError(new Error('无法复制，请选择内容后手动复制。'));
  };

  return (
    <IntegrationTab
      {...p}
      headerActions={
        <>
          <Button variant="outline" onClick={() => void copyCliListen()}>
            <I.Terminal data-icon="inline-start" aria-hidden="true" /> 复制 CLI 命令
          </Button>
          {p.headerActions}
        </>
      }
      inspectorRef={insp}
      queryRes={endpoints}
      allRows={allRows}
      rows={rows}
      badge={hookBadge}
      meta={[
        'Webhook 端点',
        'pace.integrations.webhooks-columns',
        '搜索名称、URL 或专家…',
        '个端点',
        '配置 Webhook 端点',
        '接收外部签名触发，或将运行事件实时推送到你的服务。',
        '新建 Webhook',
        '没有符合条件的 Webhook 端点',
        '更多端点没有加载出来',
      ]}
      filterSpecs={[
        ['direction', p.direction, '按方向筛选', '方向', HOOK_DIR_OPTS, 'w-28'],
        ['webhookStatus', p.status, '按端点状态筛选', '状态', HOOK_STATUS_OPTS, 'w-28'],
      ]}
      cols={[
        ['name', '名称', (e) => S.trunc(e.name, 'font-medium text-fg'), '150/1', 'L', 'name'],
        ['direction', '方向', (e) => S.DIR_LABEL[e.direction], '76', '', (e) => S.DIR_LABEL[e.direction]],
        [
          'target',
          '目标',
          renderTarget,
          '220/1.6',
          '',
          (e) => (e.direction === 'inbound' ? (e.agentName ?? e.agentId ?? e.id) : (e.url ?? '')),
        ],
        ['events', '订阅事件', (e) => S.trunc(S.hookEvents(e)), '150/1.1', '', S.hookEvents],
        ['updatedAt', '更新时间', (e) => dtCell(e.updatedAt), '128', 'H', 'updatedAt'],
        ['status', '状态', hookBadge, '80', '', (e) => (e.enabled ? 0 : 1)],
      ]}
      inspector={{
        title: (e) => e.name,
        eyebrow: (e) => (
          <>
            {hookBadge(e)}
            <StatusBadge tone="outline">{S.DIR_LABEL[e.direction]}</StatusBadge>
            {S.isGraceActive(e.previousSecretExpiresAt) && <StatusBadge tone="warn">密钥轮换中</StatusBadge>}
          </>
        ),
        description: (e) => `更新于 ${formatDateTime(e.updatedAt)}`,
        footer: (e) => {
          const btns = [
            e.direction === 'inbound' && {
              label: '查看签名协议',
              onClick: () => {
                const el = insp.triggerRef.current;
                insp.close();
                p.onOpenDoc(el);
              },
            },
            p.canManage &&
              e.direction === 'outbound' && {
                label: '发送测试事件',
                Icon: I.Send,
                disabled: !e.enabled || testing(e.id),
                busy: testing(e.id),
                onClick: () => void runAction(() => testEndpoint.mutateAsync(e.id), '测试事件已入队投递'),
              },
            p.canManage &&
              !e.enabled && {
                label: '重新启用',
                Icon: I.CirclePlay,
                disabled: toggling(e.id),
                busy: toggling(e.id),
                onClick: () =>
                  void runAction(() => update.mutateAsync({ id: e.id, patch: { enabled: true } }), `已启用 ${e.name}`),
              },
            p.canManage && { label: '轮换密钥', Icon: I.KeyRound, onClick: () => p.onRotate(e) },
            p.canManage && { label: '删除端点', variant: 'destructive' as const, onClick: () => setDeleting(e) },
          ].filter((x): x is Exclude<typeof x, false> => Boolean(x));
          return btns.length ? (
            <div className="flex flex-wrap justify-end gap-2">
              {btns.map(({ label, Icon, variant, disabled, busy, onClick }) => (
                <Button
                  key={label}
                  variant={variant ?? 'outline'}
                  size="sm"
                  disabled={Boolean(disabled)}
                  aria-busy={busy}
                  onClick={onClick}
                >
                  {Icon && <Icon data-icon="inline-start" aria-hidden="true" />} {label}
                </Button>
              ))}
            </div>
          ) : undefined;
        },
        sections: (e) => {
          const isIn = e.direction === 'inbound';
          return [
            {
              title: '端点配置',
              rows: S.rowsOf([
                ['端点 ID', S.copyInline(e.id, '复制端点 ID'), true],
                ['方向', S.DIR_LABEL[e.direction]],
                isIn && ['目标专家', e.agentName ?? e.agentId ?? '—'],
                isIn && ['入站 URL', S.copyInline(S.inUrl(e.id), '复制入站 URL'), true],
                isIn && ['请求方法', 'POST', true],
                !isIn && ['目标 URL', e.url ? S.copyInline(e.url, '复制目标 URL') : '—', true],
                !isIn && [
                  'CLI 本地调试',
                  S.copyInline(
                    buildCliListenCommand(undefined, { forwardTo: e.url ?? undefined, events: e.events }),
                    '复制 CLI 监听命令',
                  ),
                  true,
                ],
                !isIn && [
                  '连续失败次数',
                  span(
                    e.consecutiveFailures > 0 ? 'text-danger tabular-nums' : 'tabular-nums',
                    `${e.consecutiveFailures} 次`,
                  ),
                ],
                e.disabledReason && ['自动停用原因', span('text-danger', e.disabledReason)],
                S.isGraceActive(e.previousSecretExpiresAt) && [
                  '密钥轮换宽限期',
                  span('text-warning', `旧密钥有效至 ${formatDateTime(e.previousSecretExpiresAt)}`),
                ],
                ['创建时间', formatDateTime(e.createdAt)],
                ['更新时间', formatDateTime(e.updatedAt)],
              ]),
            },
            {
              title: '订阅事件',
              content: isIn ? (
                <p className="text-xs leading-relaxed text-muted-foreground">
                  入站端点收到合法签名请求后自动触发绑定专家运行。
                </p>
              ) : e.events.length ? (
                monoList(e.events.map((ev) => [S.EVENT_LABEL[ev], ev]))
              ) : (
                <p className="text-xs text-muted-foreground">未订阅事件</p>
              ),
            },
            {
              title: '签名与请求头',
              rows: S.rowsOf([
                ['Agentport-Signature', 't=<unix_sec>,v1=<hex>（HMAC-SHA256(secret, t.rawBody)）', true],
                isIn && ['Idempotency-Key', '可选，如提供须与 body.eventId 一致'],
                isIn && ['Idempotency-Replayed', '命中幂等重放时响应头返回 true'],
                isIn && ['metadata', '可选键值对象，透传至 Run 与出站事件'],
                !isIn && ['Event 信封', 'id / object("event") / type / apiVersion / createdAt / data', true],
                !isIn && ['X-Agentport-Delivery', '投递记录 ID（幂等去重参考）', true],
              ]),
            },
            ...(!isIn
              ? [{ title: '投递记录', content: <WebhookDeliveriesSection endpoint={e} canManage={p.canManage} /> }]
              : []),
          ];
        },
      }}
      confirm={
        deleting && {
          open: true,
          title: '删除端点',
          description: `删除「${deleting.name}」后，该端点上的调用与推送立即停止。`,
          onClose: () => setDeleting(null),
          onConfirm: async () => {
            const id = deleting.id;
            await remove.mutateAsync(id);
            toastSuccess('端点已删除');
            if (insp.item?.id === id) insp.close();
          },
        }
      }
      menuItems={(e) =>
        p.canManage
          ? [
              e.direction === 'outbound' && {
                label: '发送测试事件',
                icon: I.Send,
                disabled: !e.enabled || testing(e.id),
                onSelect: () => void runAction(() => testEndpoint.mutateAsync(e.id), '测试事件已入队投递'),
              },
              {
                label: e.enabled ? '停用端点' : '启用端点',
                icon: e.enabled ? I.CirclePause : I.CirclePlay,
                disabled: toggling(e.id),
                onSelect: () =>
                  void runAction(
                    () => update.mutateAsync({ id: e.id, patch: { enabled: !e.enabled } }),
                    e.enabled ? `已停用 ${e.name}` : `已启用 ${e.name}`,
                  ),
              },
              { label: '轮换密钥', icon: I.KeyRound, onSelect: () => p.onRotate(e) },
              {
                label: '删除端点',
                icon: I.Trash2,
                danger: true,
                separatorBefore: true,
                onSelect: () => setDeleting(e),
              },
            ]
          : []
      }
    />
  );
}
