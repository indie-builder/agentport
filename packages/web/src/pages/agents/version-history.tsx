import type { Agent, AgentDefinition } from '@agentport/shared';
import { ChevronRight, History, Play, RotateCcw } from 'lucide-react';
import { useState } from 'react';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '../../components/motion-collapsible.js';
import { EmptyState, ErrorState, LoadingState } from '../../components/states.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import type { AgentVersionSummary } from '../../lib/api.js';
import { cn } from '../../lib/cn.js';
import { formatDateTime } from '../../lib/format.js';
import {
  useAgentVersion,
  useAgentVersions,
  useRollbackAgent,
  useStartEvalRun,
} from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';

const DIFF_FIELDS: ReadonlyArray<readonly [keyof Agent, string]> = [
  ['name', '名称'],
  ['role', '角色'],
  ['description', '描述'],
  ['model', '模型'],
  ['systemPrompt', '系统提示词'],
  ['uiFormat', '回复格式'],
  ['serverIds', 'MCP Servers'],
  ['skillIds', '技能'],
  ['subAgentIds', '子智能体'],
  ['pluginBindings', '插件绑定'],
  ['allowedTools', '允许的工具'],
  ['disallowedTools', '禁用的工具'],
  ['permissionMode', '权限模式'],
  ['maxTurns', '最大轮次'],
  ['maxBudgetUsd', '预算上限'],
  ['monthlyBudgetUsd', '月度预算上限'],
  ['budgetAlertRatio', '预算告警阈值'],
  ['timeoutMs', '独立运行超时'],
  ['runtimeEnvironmentId', '运行环境'],
  ['effort', '推理强度'],
  ['enabled', '启用状态'],
];

const displayVal = (v: unknown): string =>
  v === undefined || v === null || v === ''
    ? '空'
    : Array.isArray(v)
      ? v.length === 0
        ? '空'
        : JSON.stringify(v, null, 2)
      : typeof v === 'boolean'
        ? v
          ? '启用'
          : '停用'
        : String(v);

const diffAgent = (cur: Agent, snap: Agent) =>
  DIFF_FIELDS.filter(([k]) => JSON.stringify(cur[k]) !== JSON.stringify(snap[k])).map(
    ([k, label]) => ({
      label,
      from: displayVal(cur[k]),
      to: displayVal(snap[k]),
    }),
  );

function definitionRows(def: AgentDefinition): Array<[string, string]> {
  const names = (xs: ReadonlyArray<{ name: string }>) =>
    xs.length === 0 ? '空' : xs.map((x) => x.name).join('、');
  const { hooks, memoryPolicy: mp, resources: r } = def;
  const bindings = [
    r.servers.length > 0 && `Servers：${names(r.servers)}`,
    r.skills.length > 0 && `技能：${names(r.skills)}`,
    r.plugins.length > 0 && `插件：${names(r.plugins)}`,
    r.subAgents.length > 0 && `子智能体：${names(r.subAgents)}`,
    r.runtimeEnvironment && `运行环境：${r.runtimeEnvironment.name}`,
  ].filter(Boolean);
  return [
    ['规则', `${def.rules.length} 条`],
    [
      '输出风格',
      `${def.outputStyles.length} 个${def.outputStyles.some((s) => s.isSelected) ? '（已选中）' : ''}`,
    ],
    ['工作流', `${def.workflows.length} 个`],
    ['Hooks', `${hooks.enabled ? '已启用' : '未启用'} · ${hooks.files.length} 个文件`],
    [
      '记忆策略',
      `${mp.enabled ? '启用' : '停用'} · ${mp.writeMode === 'proposal_only' ? '仅提案' : '模型自动写入'} · 主题上限 ${mp.topicLimit}`,
    ],
    ['资源绑定', bindings.length === 0 ? '未绑定资源' : bindings.join('；')],
  ];
}

export function VersionHistory({
  agentId,
  current,
  active,
  saving,
  dirty = false,
  canRestore = true,
  canEvaluate = false,
  onPendingChange,
  onRolledBack,
}: {
  agentId: string;
  current: Agent;
  active: boolean;
  saving: boolean;
  dirty?: boolean;
  canRestore?: boolean;
  canEvaluate?: boolean;
  onPendingChange?: (pending: boolean) => void;
  onRolledBack: (agent: Agent) => void;
}) {
  const versions = useAgentVersions(agentId, active);
  const rollback = useRollbackAgent();
  const regression = useStartEvalRun();
  const [pending, setPending] = useState<AgentVersionSummary | null>(null);
  const detail = useAgentVersion(agentId, pending?.version ?? 0, pending !== null);
  const disabled = saving || detail.isPending || detail.isError || !detail.data;
  const diff = pending && detail.data ? diffAgent(current, detail.data.snapshot) : null;
  const scope =
    detail.data?.definitionState === 'legacy'
      ? '该版本没有完整定义，回滚只恢复基本字段与绑定'
      : '回滚仍会按完整定义恢复规则、输出风格、工作流、Hooks、记忆策略与资源绑定';

  return (
    <div className="flex flex-col gap-3">
      {canEvaluate && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-3">
          <p className="max-w-[42ch] text-sm text-muted-foreground">
            用已保存的当前草稿跑一遍评估用例，确认结果后再发布。
          </p>
          <Button
            variant="outline"
            size="sm"
            disabled={regression.isPending || saving}
            aria-busy={regression.isPending}
            onClick={() =>
              regression.mutate(
                { agentId, target: 'draft' },
                {
                  onSuccess: () => toastSuccess('已用当前草稿发起回归评估，可在「评估」页查看'),
                  onError: toastError,
                },
              )
            }
          >
            <Play /> {regression.isPending ? '启动中…' : '发布前回归'}
          </Button>
        </div>
      )}
      {versions.isPending && <LoadingState rows={4} />}
      {versions.isError && (
        <ErrorState error={versions.error} onRetry={() => void versions.refetch()} />
      )}
      {versions.data?.length === 0 && (
        <EmptyState
          variant="idle"
          scale="panel"
          icon={<History className="size-5" aria-hidden="true" />}
          title="还没有配置快照"
          description="保存配置更改后会自动生成历史版本，支持对比与回滚。"
        />
      )}
      {versions.data && versions.data.length > 0 && (
        <ul className="divide-y divide-line border-y">
          {versions.data.map((item) => (
            <VersionRow
              key={item.id}
              agentId={agentId}
              item={item}
              current={current}
              rollbackDisabled={saving}
              canRestore={canRestore}
              onRollback={() => setPending(item)}
            />
          ))}
        </ul>
      )}
      <ConfirmDialog
        open={pending !== null}
        onClose={() => setPending(null)}
        title={`回滚到 v${pending?.version ?? ''}`}
        description={
          (dirty ? '当前未保存的更改会丢失。回滚失败时会保留当前草稿。' : '') +
          (detail.isError
            ? '无法读取该版本，请重试后再回滚。'
            : diff === null
              ? '正在读取该版本的差异…'
              : diff.length === 0
                ? `该版本与当前配置的基本字段一致；${scope}，并生成一个新版本设为线上。`
                : `将把 ${diff.length} 个字段改为该版本的值：${diff.map((e) => e.label).join('、')}。当前配置会被覆盖；${scope}，并生成一个新版本设为线上。`)
        }
        confirmLabel="回滚"
        confirmDisabled={disabled}
        onConfirm={async () => {
          if (!pending || disabled) return;
          onPendingChange?.(true);
          try {
            const res = await rollback.mutateAsync({ id: agentId, version: pending.version });
            if (res.kind === 'detail') onRolledBack(res.agent);
            toastSuccess(
              `已恢复并发布 v${(res.kind === 'detail' ? res.agent.publishedVersion : null) ?? pending.version}`,
            );
          } finally {
            onPendingChange?.(false);
          }
        }}
      >
        {detail.isError && (
          <ErrorState error={detail.error} onRetry={() => void detail.refetch()} />
        )}
      </ConfirmDialog>
    </div>
  );
}

function VersionRow({
  agentId,
  item,
  current,
  rollbackDisabled,
  canRestore,
  onRollback,
}: {
  agentId: string;
  item: AgentVersionSummary;
  current: Agent;
  rollbackDisabled: boolean;
  canRestore: boolean;
  onRollback: () => void;
}) {
  const [open, setOpen] = useState(false);
  const detail = useAgentVersion(agentId, item.version, open);
  const diff = detail.data ? diffAgent(current, detail.data.snapshot) : null;

  return (
    <li className="py-2.5">
      <Collapsible open={open} onOpenChange={setOpen}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="font-mono text-sm font-medium tabular-nums text-fg">
                v{item.version}
              </span>
              {item.version === current.publishedVersion && (
                <StatusBadge tone="success">线上</StatusBadge>
              )}
              {item.note && (
                <span className="truncate rounded-tag bg-chip px-1.5 py-0.5 text-2xs text-muted-foreground">
                  {item.note}
                </span>
              )}
            </div>
            <div className="mt-0.5 font-mono text-2xs tabular-nums text-muted-foreground">
              {formatDateTime(item.createdAt)}
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            <CollapsibleTrigger
              render={
                <Button variant="ghost" size="sm">
                  <ChevronRight
                    className={cn('transition-transform', open && 'rotate-90')}
                    aria-hidden="true"
                  />
                  {open ? '收起差异' : '查看差异'}
                </Button>
              }
            />
            {canRestore && (
              <Button variant="outline" size="sm" disabled={rollbackDisabled} onClick={onRollback}>
                <RotateCcw /> 回滚
              </Button>
            )}
          </div>
        </div>
        <CollapsibleContent animated>
          <div className="mt-2">
            {detail.isPending && <LoadingState rows={2} />}
            {detail.isError && (
              <ErrorState error={detail.error} onRetry={() => void detail.refetch()} />
            )}
            {diff?.length === 0 && (
              <p className="text-2xs text-muted-foreground">与当前配置一致。</p>
            )}
            {diff && diff.length > 0 && (
              <ul className="divide-y divide-line border-y">
                {diff.map((e) => (
                  <li
                    key={e.label}
                    className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-2 py-1.5 text-2xs"
                  >
                    <span className="text-muted-foreground">{e.label}</span>
                    <span className="whitespace-pre-wrap break-all text-fg">
                      <span className="text-muted-foreground">{e.from}</span>
                      <span className="mx-1 text-muted-foreground" aria-hidden="true">
                        →
                      </span>
                      <span>{e.to}</span>
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {detail.data?.definition && (
              <div className="mt-2 border-t pt-2">
                <p className="text-2xs font-medium text-muted-foreground">完整定义</p>
                <ul className="mt-1 flex flex-col gap-1 text-2xs">
                  {definitionRows(detail.data.definition).map(([label, value]) => (
                    <li key={label} className="flex gap-2">
                      <span className="w-[6.5rem] shrink-0 text-muted-foreground">{label}</span>
                      <span className="min-w-0 flex-1 break-all text-fg">{value}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {detail.data?.definitionState === 'legacy' && (
              <p className="mt-2 text-2xs text-muted-foreground">
                该版本记录于完整定义上线之前，回滚只能恢复基本字段与绑定；规则、输出风格、工作流、Hooks
                与记忆策略不会随该版本恢复。
              </p>
            )}
            {detail.data?.definitionState === 'forbidden' && (
              <p className="mt-2 text-2xs text-muted-foreground">
                没有查看该版本完整定义的权限，只能按字段差异查看；回滚仍会按该版本的完整定义恢复。
              </p>
            )}
          </div>
        </CollapsibleContent>
      </Collapsible>
    </li>
  );
}
