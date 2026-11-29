import { useQuery } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { BookOpen, Plus } from 'lucide-react';
import { useRef, useState } from 'react';
import { CopyButton } from '../../components/copy-button.js';
import { InspectorSheet } from '../../components/inspector-sheet.js';
import { Page, PageHeader, PageTopbar } from '../../components/page.js';
import { Button } from '../../components/ui/button.js';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/tabs.js';
import type { ListView } from '../../components/view-toggle.js';
import { can } from '../../lib/access.js';
import { useDialogClose } from '../../lib/dialog-guard.js';
import { meQuery } from '../../lib/queries.js';
import { useOptimisticValue } from '../../lib/use-optimistic-value.js';
import { ApiTokensSection, type TokenStatusFilter } from './api-tokens-section.js';
import { DetailList, inboundWebhookUrl } from './shared.js';
import { ApiTokenDialog } from './token-dialog.js';
import { WebhookDialog } from './webhook-dialog.js';
import {
  type WebhookDirectionFilter,
  WebhookEndpointsSection,
  type WebhookStatusFilter,
} from './webhook-endpoints-section.js';

const TABS = [
  { value: 'tokens', label: 'API 令牌' },
  { value: 'webhooks', label: 'Webhook 端点' },
] as const;

const INBOUND_PAYLOAD_EXAMPLE = `{
  "eventId": "evt_20261128_001",
  "message": "请汇总今日巡检异常",
  "conversationId": "conv_optional"
}`;

type IntegrationsSearchPatch = {
  q?: string | undefined;
  tokenStatus?: TokenStatusFilter | undefined;
  webhookStatus?: WebhookStatusFilter | undefined;
  direction?: WebhookDirectionFilter | undefined;
  view?: ListView | undefined;
};

export function IntegrationsPage() {
  const me = useQuery(meQuery);
  const canManage = can(me.data, 'integrations.manage');
  const search = useSearch({ from: '/_shell/integrations' });
  const navigate = useNavigate({ from: '/integrations' });
  const tab = search.tab ?? 'tokens';
  const [optimisticTab, commitTab] = useOptimisticValue(tab);
  const view = search.view ?? 'cards';
  const [creating, setCreating] = useState<'token' | 'webhook' | null>(null);
  const [inboundDocOpen, setInboundDocOpen] = useState(false);
  const inboundDocTriggerRef = useRef<HTMLElement | null>(null);

  const updateSearch = (patch: IntegrationsSearchPatch) => {
    void navigate({ to: '/integrations', search: { ...search, ...patch }, replace: true });
  };

  return (
    <Page>
      <Tabs
        value={optimisticTab}
        onValueChange={(next, details) => {
          if (next === optimisticTab || !TABS.some((item) => item.value === next)) {
            details.cancel();
            return;
          }
          const nextTab = next as (typeof TABS)[number]['value'];
          commitTab(nextTab, () =>
            navigate({
              to: '/integrations',
              search: { tab: nextTab, ...(search.view === undefined ? {} : { view: search.view }) },
              replace: true,
            }),
          );
        }}
        className="min-h-0 flex-1 gap-4"
      >
        <PageTopbar>
          <PageHeader
            title="集成"
            actions={
              optimisticTab === 'tokens' ? (
                canManage ? (
                  <Button onClick={() => setCreating('token')}>
                    <Plus data-icon="inline-start" aria-hidden="true" /> 新建令牌
                  </Button>
                ) : null
              ) : (
                <>
                  <Button
                    variant="outline"
                    onClick={(e) => {
                      inboundDocTriggerRef.current = e.currentTarget;
                      setInboundDocOpen(true);
                    }}
                  >
                    <BookOpen data-icon="inline-start" aria-hidden="true" /> 入站签名说明
                  </Button>
                  {canManage ? (
                    <Button onClick={() => setCreating('webhook')}>
                      <Plus data-icon="inline-start" aria-hidden="true" /> 新建 Webhook
                    </Button>
                  ) : null}
                </>
              )
            }
          />
          <TabsList variant="line" aria-label="集成分区">
            {TABS.map((item) => (
              <TabsTrigger key={item.value} value={item.value}>
                {item.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </PageTopbar>

        <TabsContent
          value="tokens"
          className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 data-hidden:hidden"
        >
          {optimisticTab === 'tokens' ? (
            <ApiTokensSection
              canManage={canManage}
              view={view}
              query={tab === 'tokens' ? (search.q ?? '') : ''}
              statusFilter={search.tokenStatus ?? 'all'}
              onUpdateSearch={updateSearch}
              onChangeView={(next) => updateSearch({ view: next })}
              onCreate={() => setCreating('token')}
            />
          ) : null}
        </TabsContent>

        <TabsContent
          value="webhooks"
          className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 data-hidden:hidden"
        >
          {optimisticTab === 'webhooks' ? (
            <WebhookEndpointsSection
              canManage={canManage}
              view={view}
              query={tab === 'webhooks' ? (search.q ?? '') : ''}
              directionFilter={search.direction ?? 'all'}
              statusFilter={search.webhookStatus ?? 'all'}
              onUpdateSearch={updateSearch}
              onChangeView={(next) => updateSearch({ view: next })}
              onCreate={() => setCreating('webhook')}
              onOpenInboundDoc={(trigger) => {
                if (trigger) inboundDocTriggerRef.current = trigger;
                setInboundDocOpen(true);
              }}
            />
          ) : null}
        </TabsContent>
      </Tabs>

      <InboundSignatureSheet
        open={inboundDocOpen}
        onClose={() => setInboundDocOpen(false)}
        finalFocus={() =>
          inboundDocTriggerRef.current?.isConnected ? inboundDocTriggerRef.current : null
        }
      />

      {creating === 'token' ? <ApiTokenDialog onClose={() => setCreating(null)} /> : null}
      {creating === 'webhook' ? <WebhookDialog onClose={() => setCreating(null)} /> : null}
    </Page>
  );
}

function InboundSignatureSheet({
  open,
  onClose,
  finalFocus,
}: {
  open: boolean;
  onClose: () => void;
  finalFocus: () => HTMLElement | null;
}) {
  const sheet = useDialogClose(onClose, open);
  const endpointTemplate = inboundWebhookUrl('<endpointId>');

  return (
    <InspectorSheet
      open={sheet.open}
      onOpenChange={(next) => {
        if (!next) sheet.close();
      }}
      onOpenChangeComplete={sheet.onOpenChangeComplete}
      size="md"
      title="入站签名协议"
      description="外部系统向入站 Webhook 端点发起触发请求时须遵循以下签名与幂等约定。"
      finalFocus={finalFocus}
    >
      <div className="flex flex-col gap-6">
        <section className="flex flex-col gap-3">
          <h2 className="text-sm font-medium text-fg">请求端点</h2>
          <div className="flex items-center justify-between gap-2 rounded-lg border border-code-line bg-code px-3 py-2">
            <code className="min-w-0 [overflow-wrap:anywhere] font-mono text-xs text-fg">
              POST {endpointTemplate}
            </code>
            <CopyButton value={endpointTemplate} label="复制入站端点模板" className="shrink-0" />
          </div>
        </section>
        <section className="flex flex-col gap-3 border-t border-line pt-5">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-medium text-fg">请求体 (JSON)</h2>
            <CopyButton value={INBOUND_PAYLOAD_EXAMPLE} label="复制请求体示例" showLabel />
          </div>
          <pre className="overflow-x-auto rounded-lg border border-code-line bg-code p-3 font-mono text-xs leading-relaxed text-fg">
            <code>{INBOUND_PAYLOAD_EXAMPLE}</code>
          </pre>
        </section>
        <section className="flex flex-col gap-3 border-t border-line pt-5">
          <h2 className="text-sm font-medium text-fg">签名头与幂等键</h2>
          <DetailList
            labelWidth="152px"
            rows={[
              {
                label: 'X-Agentport-Timestamp',
                value: '请求时间戳（秒或毫秒），超出 5 分钟时间窗口将被拒绝。',
                className: 'font-mono',
              },
              {
                label: 'X-Agentport-Signature',
                value: (
                  <span className="[overflow-wrap:anywhere]">
                    格式为 <code className="font-mono">sha256=&lt;hex&gt;</code>，签名为{' '}
                    <code className="font-mono">HMAC-SHA256(secret, timestamp.rawBody)</code>。
                  </span>
                ),
                className: 'font-mono',
              },
              {
                label: 'eventId',
                value: '请求体内的必填幂等键，重复事件不会重复触发运行。',
                className: 'font-mono',
              },
              {
                label: 'X-Idempotency-Key',
                value: (
                  <>
                    可选请求头；若携带，必须与请求体中的 <code className="font-mono">eventId</code>{' '}
                    相同。
                  </>
                ),
                className: 'font-mono',
              },
            ]}
          />
        </section>
        <section className="flex flex-col gap-2 border-t border-line pt-5">
          <h2 className="text-sm font-medium text-fg">校验注意事项</h2>
          <ul className="flex list-disc flex-col gap-1.5 pl-4 text-xs leading-relaxed text-muted-foreground">
            <li>使用原始请求体字节串（rawBody）参与签名，避免重新序列化 JSON 导致验签失败。</li>
            <li>签名密钥仅在创建端点时展示一次；需要轮换密钥时请新建端点并删除旧端点。</li>
          </ul>
        </section>
      </div>
    </InspectorSheet>
  );
}
