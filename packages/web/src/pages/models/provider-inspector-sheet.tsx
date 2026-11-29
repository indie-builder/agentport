import type { ModelProvider } from '@agentport/shared';
import { CircleAlert, Trash2 } from 'lucide-react';
import { CopyButton } from '../../components/copy-button.js';
import { InspectorSheet } from '../../components/inspector-sheet.js';
import { MappedStatusBadge, type StatusMapEntry } from '../../components/list-scaffold.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import {
  formatCost,
  formatDateTime,
  formatDuration,
  formatPercent,
  formatRelative,
  formatTokens,
} from '../../lib/format.js';

export const HEALTH_STATUS_MAP: Record<
  ModelProvider['health']['state'],
  StatusMapEntry & { rank: number }
> = {
  healthy: { label: '正常', tone: 'success', rank: 0 },
  unknown: { label: '未检测', tone: 'default', rank: 1 },
  unhealthy: { label: '异常', tone: 'danger', rank: 2 },
};

export const ENABLED_STATUS_MAP: Record<'enabled' | 'disabled', StatusMapEntry> = {
  enabled: { label: '已启用', tone: 'success' },
  disabled: { label: '已停用', tone: 'default' },
};

export function providerCapabilityLabel(models: readonly string[]) {
  const hasEmbedding = models.some((m) => /embed/i.test(m));
  const hasChat = models.some((m) => !/embed/i.test(m));
  if (hasChat && hasEmbedding) return '对话 · 向量';
  return hasEmbedding ? '向量' : '对话';
}

export function baseHost(value: string) {
  return URL.canParse(value) ? new URL(value).host : value;
}

function DetailGrid({
  rows,
}: {
  rows: readonly { label: string; value: React.ReactNode; mono?: boolean }[];
}) {
  return (
    <dl className="grid grid-cols-[88px_minmax(0,1fr)] items-baseline gap-x-4 gap-y-2.5 text-xs">
      {rows.map((row) => (
        <div key={row.label} className="contents">
          <dt className="text-muted-foreground">{row.label}</dt>
          <dd className={row.mono ? 'min-w-0 font-mono tabular-nums text-fg' : 'min-w-0 text-fg'}>
            {row.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function ProviderInspectorSheet({
  provider,
  open,
  onOpenChange,
  onOpenChangeComplete,
  canManage,
  testing,
  toggling,
  finalFocus,
  onToggleEnabled,
  onTest,
  onEdit,
  onDelete,
}: {
  provider: ModelProvider | null;
  open: boolean;
  onOpenChange: (next: boolean) => void;
  onOpenChangeComplete: (next: boolean) => void;
  canManage: boolean;
  testing: boolean;
  toggling: boolean;
  finalFocus: () => HTMLElement | null;
  onToggleEnabled: (p: ModelProvider) => void;
  onTest: (p: ModelProvider) => void;
  onEdit: (p: ModelProvider) => void;
  onDelete: (p: ModelProvider) => void;
}) {
  const budgetRatio =
    provider && provider.monthlyBudgetUsd !== null && provider.monthlyBudgetUsd > 0
      ? provider.usage.costUsd / provider.monthlyBudgetUsd
      : null;

  return (
    <InspectorSheet
      open={open}
      onOpenChange={onOpenChange}
      onOpenChangeComplete={onOpenChangeComplete}
      size="md"
      title={provider?.name ?? '供应商详情'}
      eyebrow={
        provider ? (
          <MappedStatusBadge
            value={provider.enabled ? 'enabled' : 'disabled'}
            map={ENABLED_STATUS_MAP}
          />
        ) : null
      }
      {...(provider
        ? { description: `${baseHost(provider.baseUrl)} · 优先级 ${provider.priority}` }
        : {})}
      finalFocus={finalFocus}
      {...(provider && canManage
        ? {
            footer: (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Button variant="destructive" size="sm" onClick={() => onDelete(provider)}>
                  <Trash2 data-icon="inline-start" aria-hidden="true" />
                  删除
                </Button>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={toggling}
                    onClick={() => onToggleEnabled(provider)}
                  >
                    {provider.enabled ? '停用' : '启用'}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={testing}
                    onClick={() => onTest(provider)}
                  >
                    测试连通
                  </Button>
                  <Button size="sm" onClick={() => onEdit(provider)}>
                    编辑
                  </Button>
                </div>
              </div>
            ),
          }
        : {})}
    >
      {provider ? (
        <div className="flex min-w-0 flex-col gap-6">
          <section className="flex min-w-0 flex-col gap-3">
            <h2 className="text-sm font-medium text-fg">基本配置</h2>
            <DetailGrid
              rows={[
                {
                  label: '状态',
                  value: (
                    <MappedStatusBadge
                      value={provider.enabled ? 'enabled' : 'disabled'}
                      map={ENABLED_STATUS_MAP}
                    />
                  ),
                },
                { label: '优先级', value: provider.priority, mono: true },
                { label: '能力/类型', value: providerCapabilityLabel(provider.models) },
                { label: '协议', value: provider.protocol, mono: true },
                {
                  label: '端点地址',
                  value: (
                    <span className="flex min-w-0 items-start justify-between gap-2">
                      <span className="min-w-0 [overflow-wrap:anywhere] font-mono text-fg">
                        {provider.baseUrl}
                      </span>
                      <CopyButton
                        value={provider.baseUrl}
                        label="复制端点地址"
                        className="-my-1 -mr-1.5 shrink-0"
                      />
                    </span>
                  ),
                },
                { label: '凭证', value: provider.hasCredential ? '已配置' : '未配置' },
                {
                  label: '更新时间',
                  value: (
                    <>
                      {formatDateTime(provider.updatedAt)}
                      <span className="text-muted-foreground">
                        {' '}
                        · {formatRelative(provider.updatedAt)}
                      </span>
                    </>
                  ),
                },
              ]}
            />
          </section>

          <section className="flex min-w-0 flex-col gap-3 border-t border-line pt-5">
            <div className="flex items-baseline justify-between gap-2">
              <h2 className="text-sm font-medium text-fg">支持模型</h2>
              <span className="font-mono text-xs tabular-nums text-muted-foreground">
                共 {provider.models.length} 个
              </span>
            </div>
            {provider.models.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1.5">
                {provider.models.map((model) => (
                  <StatusBadge key={model} tone="mono">
                    {model}
                  </StatusBadge>
                ))}
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">未配置模型。</p>
            )}
          </section>

          <section className="flex min-w-0 flex-col gap-3 border-t border-line pt-5">
            <h2 className="text-sm font-medium text-fg">月预算与本月用量</h2>
            <DetailGrid
              rows={[
                { label: '本月费用', value: formatCost(provider.usage.costUsd), mono: true },
                {
                  label: '月预算',
                  value:
                    provider.monthlyBudgetUsd === null ? (
                      <span className="font-sans text-muted-foreground">未设预算</span>
                    ) : (
                      formatCost(provider.monthlyBudgetUsd)
                    ),
                  mono: true,
                },
                ...(budgetRatio !== null
                  ? [{ label: '预算使用率', value: formatPercent(budgetRatio), mono: true }]
                  : []),
                { label: '告警阈值', value: formatPercent(provider.alertRatio), mono: true },
                { label: '本月请求', value: provider.usage.requests, mono: true },
                {
                  label: '本月 Token',
                  value: `${formatTokens(provider.usage.inputTokens)} 输入 / ${formatTokens(provider.usage.outputTokens)} 输出`,
                  mono: true,
                },
              ]}
            />
          </section>

          <section className="flex min-w-0 flex-col gap-3 border-t border-line pt-5">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-medium text-fg">连通与诊断</h2>
              <MappedStatusBadge value={provider.health.state} map={HEALTH_STATUS_MAP} />
            </div>
            <DetailGrid
              rows={[
                { label: '最近检测', value: formatDateTime(provider.health.checkedAt), mono: true },
                { label: '检测延迟', value: formatDuration(provider.health.latencyMs), mono: true },
                {
                  label: '检测信息',
                  value: provider.health.message ?? (
                    <span className="text-muted-foreground">—</span>
                  ),
                },
                { label: '最近成功', value: formatDateTime(provider.lastSuccessAt), mono: true },
                { label: '最近错误时间', value: formatDateTime(provider.lastErrorAt), mono: true },
              ]}
            />
            {provider.lastError ? (
              <div
                role="alert"
                className="flex items-start gap-2.5 rounded-item border border-line bg-danger-soft p-3"
              >
                <CircleAlert className="mt-0.5 shrink-0 text-danger" aria-hidden="true" />
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-medium text-fg">最近错误</div>
                  <pre className="mt-1 whitespace-pre-wrap [overflow-wrap:anywhere] font-mono text-xs leading-5 text-muted-foreground">
                    {provider.lastError}
                  </pre>
                </div>
                <CopyButton value={provider.lastError} label="复制错误信息" />
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">暂无最近错误记录。</p>
            )}
          </section>
        </div>
      ) : null}
    </InspectorSheet>
  );
}
