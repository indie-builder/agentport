import { useQuery } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import * as I from 'lucide-react';
import { useRef, useState } from 'react';

import { useInspector } from '../components/detail-inspector.js';
import {
  ApiTokenDialog,
  RotateSecretDialog,
  type RotateTarget,
  WebhookDialog,
} from '../components/integrations/dialogs.js';
import { EmbedChannelDialog } from '../components/integrations/embed-dialogs.js';
import { ImChannelDialog } from '../components/integrations/im-channel-dialogs.js';
import { SignatureDocSheet } from '../components/integrations/signature-doc-sheet.js';
import { Page, PageBody, PageHeader, PageTopbar } from '../components/page.js';
import { Button } from '../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../components/ui/dropdown-menu.js';
import * as Tabs from '../components/ui/tabs.js';
import { can } from '../lib/access.js';
import { copyTextToClipboard } from '../lib/chat-steering.js';
import { buildCliListenCommand, buildCliLoginCommand } from '../lib/cli-commands.js';
import * as q from '../lib/queries.js';
import { toastError, toastSuccess } from '../lib/toast.js';
import { useOptimisticValue } from '../lib/use-optimistic-value.js';
import { EmbedsTab } from './integrations/embeds-tab.js';
import { ImChannelsTab } from './integrations/im-channels-tab.js';
import { PlaygroundTab } from './integrations/playground-tab.js';
import type { SearchPatch, SharedTabProps } from './integrations/tab-shell.js';
import { TokensTab } from './integrations/tokens-tab.js';
import { WebhooksTab } from './integrations/webhooks-tab.js';

const TABS = [
  ['tokens', 'API 令牌'],
  ['webhooks', 'Webhook 端点'],
  ['embeds', '网站嵌入'],
  ['im', '外部 IM 机器人'],
  ['playground', 'API 调试'],
] as const;

type IntegrationTabId = (typeof TABS)[number][0];

export function IntegrationsPage() {
  const canManage = can(useQuery(q.meQuery).data, 'integrations.manage');
  const s = useSearch({ from: '/_shell/integrations' });
  const navigate = useNavigate({ from: '/integrations' });
  const tab: IntegrationTabId = s.tab ?? 'tokens';
  const [optTab, commitTab] = useOptimisticValue<IntegrationTabId>(tab);
  const [creating, setCreating] = useState<'token' | 'webhook' | 'embed' | 'im' | null>(null);
  const [rotating, setRotating] = useState<RotateTarget | null>(null);
  const doc = useInspector<true>();
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const patch = (next: SearchPatch) => navigate({ to: '/integrations', search: { ...s, ...next }, replace: true });

  const copyCli = async (cmd: string, label: string) => {
    const ok = await copyTextToClipboard(cmd);
    if (ok) toastSuccess(label);
    else toastError(new Error('无法复制，请选择内容后手动复制。'));
  };

  const createKind =
    optTab === 'tokens'
      ? 'token'
      : optTab === 'webhooks'
        ? 'webhook'
        : optTab === 'embeds'
          ? 'embed'
          : optTab === 'im'
            ? 'im'
            : null;
  const createLabel =
    optTab === 'tokens'
      ? '新建令牌'
      : optTab === 'webhooks'
        ? '新建 Webhook'
        : optTab === 'embeds'
          ? '新建网站嵌入'
          : '新建 IM 机器人';

  const headerActions = (
    <>
      {canManage && createKind && (
        <Button onClick={() => setCreating(createKind)}>
          <I.Plus data-icon="inline-start" aria-hidden="true" /> {createLabel}
        </Button>
      )}
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button ref={moreBtnRef} variant="ghost" size="icon-sm" aria-label="更多操作">
              <I.EllipsisVertical aria-hidden="true" />
            </Button>
          }
        />
        <DropdownMenuContent align="end">
          {optTab === 'tokens' && (
            <DropdownMenuItem onSelect={() => void copyCli(buildCliLoginCommand(), '已复制 CLI 登录命令')}>
              <I.Terminal aria-hidden="true" />
              复制 CLI 命令
            </DropdownMenuItem>
          )}
          {optTab === 'webhooks' && (
            <>
              <DropdownMenuItem onSelect={() => void copyCli(buildCliListenCommand(), '已复制 CLI 监听命令')}>
                <I.Terminal aria-hidden="true" />
                复制 CLI 命令
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => doc.open(true, moreBtnRef.current)}>
                <I.BookOpen aria-hidden="true" />
                签名协议
              </DropdownMenuItem>
            </>
          )}
          <DropdownMenuItem
            render={<a href="/api/v1/docs" target="_blank" rel="noreferrer" aria-label="开放 API 文档" />}
          >
            <I.ExternalLink aria-hidden="true" />
            开放 API 文档
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );

  const shared: SharedTabProps = {
    canManage,
    view: s.view ?? 'cards',
    query: tab === optTab ? (s.q ?? '') : '',
    patch,
    onCreate: () => createKind && setCreating(createKind),
  };

  return (
    <Page>
      <Tabs.Tabs
        value={optTab}
        onValueChange={(next, d) => {
          if (next === optTab || !TABS.some(([v]) => v === next)) return d.cancel();
          const nt = next as IntegrationTabId;
          commitTab(nt, () =>
            navigate({
              to: '/integrations',
              search: {
                tab: nt,
                ...(s.view ? { view: s.view } : {}),
                ...(s.agent && (nt === 'embeds' || nt === 'im' || nt === 'playground') ? { agent: s.agent } : {}),
              },
              replace: true,
            }),
          );
        }}
        className="min-h-0 flex-1 gap-4"
      >
        <PageTopbar>
          <PageHeader title="集成" actions={headerActions} />
          <Tabs.TabsList variant="line" bordered aria-label="集成分区">
            {TABS.map(([v, label]) => (
              <Tabs.TabsTrigger key={v} value={v}>
                {label}
              </Tabs.TabsTrigger>
            ))}
          </Tabs.TabsList>
        </PageTopbar>

        <PageBody className="gap-4">
          <Tabs.TabsContent value={optTab} className="flex min-w-0 flex-col gap-4">
            {optTab === 'tokens' ? (
              <TokensTab
                {...shared}
                status={s.tokenStatus ?? 'all'}
                onRotate={(item) => setRotating({ kind: 'token', item })}
              />
            ) : optTab === 'webhooks' ? (
              <WebhooksTab
                {...shared}
                direction={s.direction ?? 'all'}
                status={s.webhookStatus ?? 'all'}
                onOpenDoc={(el) => doc.open(true, el)}
                onRotate={(item) => setRotating({ kind: 'webhook', item })}
              />
            ) : optTab === 'embeds' ? (
              <EmbedsTab {...shared} filterAgentId={s.agent} />
            ) : optTab === 'im' ? (
              <ImChannelsTab {...shared} filterAgentId={s.agent} platform={s.imPlatform ?? 'all'} />
            ) : (
              <PlaygroundTab initialAgentId={s.agent} />
            )}
          </Tabs.TabsContent>
        </PageBody>
      </Tabs.Tabs>
      <SignatureDocSheet open={doc.item !== null} onClose={doc.close} triggerRef={doc.triggerRef} />
      {creating === 'token' && <ApiTokenDialog onClose={() => setCreating(null)} />}
      {creating === 'webhook' && <WebhookDialog onClose={() => setCreating(null)} />}
      {creating === 'embed' && <EmbedChannelDialog defaultAgentId={s.agent} onClose={() => setCreating(null)} />}
      {creating === 'im' && <ImChannelDialog defaultAgentId={s.agent} onClose={() => setCreating(null)} />}
      {rotating && <RotateSecretDialog target={rotating} onClose={() => setRotating(null)} />}
    </Page>
  );
}
