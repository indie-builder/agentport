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
import { SignatureDocSheet } from '../components/integrations/signature-doc-sheet.js';
import { Button, buttonVariants } from '../components/ui/button.js';
import * as Tabs from '../components/ui/tabs.js';
import { can } from '../lib/access.js';
import * as q from '../lib/queries.js';
import { useOptimisticValue } from '../lib/use-optimistic-value.js';
import type { SearchPatch, SharedTabProps } from './integrations/tab-shell.js';
import { TokensTab } from './integrations/tokens-tab.js';
import { WebhooksTab } from './integrations/webhooks-tab.js';

const TABS = [
  ['tokens', 'API 令牌'],
  ['webhooks', 'Webhook 端点'],
] as const;

export function IntegrationsPage() {
  const canManage = can(useQuery(q.meQuery).data, 'integrations.manage');
  const s = useSearch({ from: '/_shell/integrations' });
  const navigate = useNavigate({ from: '/integrations' });
  const tab = s.tab ?? 'tokens';
  const [optTab, commitTab] = useOptimisticValue(tab);
  const [creating, setCreating] = useState<'token' | 'webhook' | null>(null);
  const [rotating, setRotating] = useState<RotateTarget | null>(null);
  const doc = useInspector<true>();
  const patch = (next: SearchPatch) => navigate({ to: '/integrations', search: { ...s, ...next }, replace: true });
  const isTok = optTab === 'tokens';

  const tabsList = (
    <Tabs.TabsList variant="line" aria-label="集成分区">
      {TABS.map(([v, label]) => (
        <Tabs.TabsTrigger key={v} value={v}>
          {label}
        </Tabs.TabsTrigger>
      ))}
    </Tabs.TabsList>
  );
  const headerActions = (
    <>
      {isTok ? (
        <a href="/api/v1/docs" target="_blank" rel="noreferrer" className={buttonVariants({ variant: 'outline' })}>
          <I.ExternalLink data-icon="inline-start" aria-hidden="true" /> 开放 API 文档
        </a>
      ) : (
        <Button variant="outline" onClick={(e) => doc.open(true, e.currentTarget)}>
          <I.BookOpen data-icon="inline-start" aria-hidden="true" /> 签名协议
        </Button>
      )}
      {canManage && (
        <Button onClick={() => setCreating(isTok ? 'token' : 'webhook')}>
          <I.Plus data-icon="inline-start" aria-hidden="true" /> {isTok ? '新建令牌' : '新建 Webhook'}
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
    onCreate: () => setCreating(isTok ? 'token' : 'webhook'),
  };

  return (
    <Tabs.Tabs
      value={optTab}
      onValueChange={(next, d) => {
        if (next === optTab || !TABS.some(([v]) => v === next)) return d.cancel();
        const nt = next as (typeof TABS)[number][0];
        commitTab(nt, () =>
          navigate({ to: '/integrations', search: { tab: nt, ...(s.view ? { view: s.view } : {}) }, replace: true }),
        );
      }}
      className="h-full min-h-0 flex-1"
    >
      {isTok ? (
        <TokensTab
          {...shared}
          status={s.tokenStatus ?? 'all'}
          onRotate={(item) => setRotating({ kind: 'token', item })}
        />
      ) : (
        <WebhooksTab
          {...shared}
          direction={s.direction ?? 'all'}
          status={s.webhookStatus ?? 'all'}
          onOpenDoc={(el) => doc.open(true, el)}
          onRotate={(item) => setRotating({ kind: 'webhook', item })}
        />
      )}
      <SignatureDocSheet open={doc.item !== null} onClose={doc.close} triggerRef={doc.triggerRef} />
      {creating === 'token' && <ApiTokenDialog onClose={() => setCreating(null)} />}
      {creating === 'webhook' && <WebhookDialog onClose={() => setCreating(null)} />}
      {rotating && <RotateSecretDialog target={rotating} onClose={() => setRotating(null)} />}
    </Tabs.Tabs>
  );
}
