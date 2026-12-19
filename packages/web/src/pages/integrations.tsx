import { useQuery } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import * as I from 'lucide-react';
import { useState } from 'react';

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
import { Button, buttonVariants } from '../components/ui/button.js';
import * as Tabs from '../components/ui/tabs.js';
import { can } from '../lib/access.js';
import * as q from '../lib/queries.js';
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
  const patch = (next: SearchPatch) => navigate({ to: '/integrations', search: { ...s, ...next }, replace: true });

  const tabsList = (
    <Tabs.TabsList variant="line" aria-label="集成分区">
      {TABS.map(([v, label]) => (
        <Tabs.TabsTrigger key={v} value={v}>
          {label}
        </Tabs.TabsTrigger>
      ))}
    </Tabs.TabsList>
  );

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
      {optTab === 'webhooks' ? (
        <Button variant="outline" onClick={(e) => doc.open(true, e.currentTarget)}>
          <I.BookOpen data-icon="inline-start" aria-hidden="true" /> 签名协议
        </Button>
      ) : (
        <a href="/api/v1/docs" target="_blank" rel="noreferrer" className={buttonVariants({ variant: 'outline' })}>
          <I.ExternalLink data-icon="inline-start" aria-hidden="true" /> 开放 API 文档
        </a>
      )}
      {canManage && createKind && (
        <Button onClick={() => setCreating(createKind)}>
          <I.Plus data-icon="inline-start" aria-hidden="true" /> {createLabel}
        </Button>
      )}
    </>
  );

  const shared: SharedTabProps = {
    canManage,
    view: s.view ?? 'cards',
    query: tab === optTab ? (s.q ?? '') : '',
    patch,
    headerActions,
    tabsList,
    onCreate: () => createKind && setCreating(createKind),
  };

  return (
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
      className="h-full min-h-0 flex-1"
    >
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
        <PlaygroundTab tabsList={tabsList} headerActions={headerActions} initialAgentId={s.agent} />
      )}
      <SignatureDocSheet open={doc.item !== null} onClose={doc.close} triggerRef={doc.triggerRef} />
      {creating === 'token' && <ApiTokenDialog onClose={() => setCreating(null)} />}
      {creating === 'webhook' && <WebhookDialog onClose={() => setCreating(null)} />}
      {creating === 'embed' && <EmbedChannelDialog defaultAgentId={s.agent} onClose={() => setCreating(null)} />}
      {creating === 'im' && <ImChannelDialog defaultAgentId={s.agent} onClose={() => setCreating(null)} />}
      {rotating && <RotateSecretDialog target={rotating} onClose={() => setRotating(null)} />}
    </Tabs.Tabs>
  );
}
