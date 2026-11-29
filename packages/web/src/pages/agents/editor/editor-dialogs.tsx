import type { Agent, AgentDefinition } from '@agentport/shared';
import { Link } from '@tanstack/react-router';
import { ChevronRight, History, Play, RotateCcw } from 'lucide-react';
import { type RefObject, useState } from 'react';
import { ConfirmDialog } from '../../../components/confirm-dialog.js';
import { FormDialog, FormField } from '../../../components/form-fields.js';
import { InspectorSheet } from '../../../components/inspector-sheet.js';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '../../../components/motion-collapsible.js';
import { EmptyState, ErrorState, LoadingState } from '../../../components/states.js';
import { StatusBadge } from '../../../components/status-badge.js';
import { Button } from '../../../components/ui/button.js';
import { FieldError } from '../../../components/ui/field.js';
import { Input } from '../../../components/ui/input.js';
import { Textarea } from '../../../components/ui/textarea.js';
import { type AgentVersionSummary, errorMessage } from '../../../lib/api.js';
import { cn } from '../../../lib/cn.js';
import type { useFormBlocker } from '../../../lib/form.js';
import { formatDateTime } from '../../../lib/format.js';
import {
  useAgentVersion,
  useAgentVersions,
  type useOfflineAgent,
  type usePublishAgent,
  useRollbackAgent,
  useStartEvalRun,
  useTrialAgent,
} from '../../../lib/queries.js';
import { toastError, toastSuccess } from '../../../lib/toast.js';
import { DuplicateAgentDialog } from '../create-agent-dialog.js';

export type EditorModal =
  | 'reload'
  | 'cancel'
  | 'publish'
  | 'offline'
  | 'trial'
  | 'history'
  | 'duplicate'
  | null;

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

const displayValue = (v: unknown): string =>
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

const diffAgent = (current: Agent, snapshot: Agent) =>
  DIFF_FIELDS.filter(([k]) => JSON.stringify(current[k]) !== JSON.stringify(snapshot[k])).map(
    ([k, label]) => ({
      label,
      from: displayValue(current[k]),
      to: displayValue(snapshot[k]),
    }),
  );

function definitionRows(def: AgentDefinition): Array<[string, string]> {
  const names = (items: ReadonlyArray<{ name: string }>) =>
    items.length === 0 ? '空' : items.map((i) => i.name).join('、');
  const { hooks, memoryPolicy, resources } = def;
  const bindings = [
    resources.servers.length > 0 && `Servers：${names(resources.servers)}`,
    resources.skills.length > 0 && `技能：${names(resources.skills)}`,
    resources.plugins.length > 0 && `插件：${names(resources.plugins)}`,
    resources.subAgents.length > 0 && `子智能体：${names(resources.subAgents)}`,
    resources.runtimeEnvironment && `运行环境：${resources.runtimeEnvironment.name}`,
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
      `${memoryPolicy.enabled ? '启用' : '停用'} · ${memoryPolicy.writeMode === 'proposal_only' ? '仅提案' : '模型自动写入'} · 主题上限 ${memoryPolicy.topicLimit}`,
    ],
    ['资源绑定', bindings.length === 0 ? '未绑定资源' : bindings.join('；')],
  ];
}

const DEFINITION_NOTES = {
  legacy:
    '该版本记录于完整定义上线之前，回滚只能恢复基本字段与绑定；规则、输出风格、工作流、Hooks 与记忆策略不会随该版本恢复。',
  forbidden: '没有查看该版本完整定义的权限，只能按字段差异查看；回滚仍会按该版本的完整定义恢复。',
} as const;

export function AgentEditorDialogs({
  agent,
  modal,
  setModal,
  pending,
  locked,
  dirty,
  childDirty,
  blockedTabSwitch,
  blocker,
  publish,
  offline,
  reloadError,
  setReloadError,
  onReload,
  onDiscardChanges,
  duplicateTriggerRef,
  canVersionsRestore,
  canPublish,
  canEvaluate,
  onLoadDraft,
  onRollingBackChange,
}: {
  agent: Agent;
  modal: EditorModal;
  setModal: (next: EditorModal) => void;
  pending: boolean;
  locked: boolean;
  dirty: boolean;
  childDirty: boolean;
  blockedTabSwitch: boolean;
  blocker: ReturnType<typeof useFormBlocker>;
  publish: ReturnType<typeof usePublishAgent>;
  offline: ReturnType<typeof useOfflineAgent>;
  reloadError: string | null;
  setReloadError: (err: string | null) => void;
  onReload: () => Promise<void>;
  onDiscardChanges: () => void;
  duplicateTriggerRef: RefObject<HTMLButtonElement | null>;
  canVersionsRestore: boolean;
  canPublish: boolean;
  canEvaluate: boolean;
  onLoadDraft: (next: Agent) => void;
  onRollingBackChange: (rollingBack: boolean) => void;
}) {
  const trial = useTrialAgent();
  const [publishNote, setPublishNote] = useState('');
  const [trialPrompt, setTrialPrompt] = useState('');
  const [trialResult, setTrialResult] = useState<{ runId: string; conversationId: string } | null>(
    null,
  );

  const simpleConfirm =
    modal === 'reload'
      ? {
          title: '放弃草稿并加载最新配置？',
          description: '当前未保存的更改会丢失。加载失败时会保留当前草稿。',
          confirmLabel: '放弃并加载',
          tone: 'danger' as const,
          disabled: pending,
          onClose: () => {
            if (!pending) {
              setModal(null);
              setReloadError(null);
            }
          },
          onConfirm: async () => {
            if (!pending) await onReload();
          },
          onError: (err: unknown) => setReloadError(errorMessage(err)),
          body: reloadError ? <FieldError>{reloadError}</FieldError> : null,
        }
      : modal === 'cancel'
        ? {
            title: '放弃未保存的修改？',
            description: '当前未保存的更改会丢失，配置将恢复到上次保存的状态。',
            confirmLabel: '放弃修改',
            tone: 'danger' as const,
            disabled: pending,
            onClose: () => !pending && setModal(null),
            onConfirm: async () => {
              if (!pending) onDiscardChanges();
            },
          }
        : modal === 'offline'
          ? {
              title: `下线专家「${agent.name}」`,
              description:
                '下线后线上不再接受新的对话、频道与定时任务；已发布版本会保留，再次发布即可恢复。',
              confirmLabel: '下线',
              tone: 'default' as const,
              disabled: offline.isPending,
              onClose: () => !offline.isPending && setModal(null),
              onConfirm: async () => {
                if (offline.isPending) return;
                const saved = await offline.mutateAsync(agent.id);
                if (saved.kind === 'detail') onLoadDraft(saved.agent);
                toastSuccess('专家已下线，再次发布即可恢复');
              },
            }
          : modal === 'publish'
            ? {
                title: `发布专家「${agent.name}」`,
                description: agent.hasDraft
                  ? '当前草稿会生成新的线上版本并启用该专家；已保存的配置会原样发布。'
                  : '当前配置会生成新的线上版本并启用该专家。',
                confirmLabel: '发布',
                tone: 'default' as const,
                disabled: publish.isPending,
                onClose: () => {
                  if (!publish.isPending) {
                    setModal(null);
                    setPublishNote('');
                  }
                },
                onConfirm: async () => {
                  if (publish.isPending) return;
                  const note = publishNote.trim();
                  const saved = await publish.mutateAsync({
                    id: agent.id,
                    ...(note ? { note } : {}),
                  });
                  if (saved.kind === 'detail') onLoadDraft(saved.agent);
                  toastSuccess(
                    saved.kind === 'detail' && saved.agent.publishedVersion
                      ? `已发布 v${saved.agent.publishedVersion}`
                      : '已发布',
                  );
                  setPublishNote('');
                },
                body: (
                  <FormField
                    label="发布说明（可选）"
                    htmlFor="agent-publish-note"
                    disabled={pending}
                    className="gap-1.5"
                  >
                    <Input
                      id="agent-publish-note"
                      disabled={pending}
                      value={publishNote}
                      maxLength={200}
                      onChange={(e) => setPublishNote(e.target.value)}
                      placeholder="例如：调整系统提示词、绑定新技能"
                    />
                  </FormField>
                ),
              }
            : null;

  return (
    <>
      {simpleConfirm ? (
        <ConfirmDialog
          open
          onClose={simpleConfirm.onClose}
          title={simpleConfirm.title}
          description={simpleConfirm.description}
          confirmLabel={simpleConfirm.confirmLabel}
          tone={simpleConfirm.tone}
          confirmDisabled={simpleConfirm.disabled}
          onConfirm={simpleConfirm.onConfirm}
          {...(simpleConfirm.onError ? { onError: simpleConfirm.onError } : {})}
        >
          {simpleConfirm.body}
        </ConfirmDialog>
      ) : null}

      <ConfirmDialog
        open={blocker.status === 'blocked'}
        onClose={() => blocker.reset?.()}
        title={
          blockedTabSwitch
            ? childDirty
              ? '放弃未保存的修改并切换？'
              : '当前操作尚未完成'
            : '放弃未保存的更改？'
        }
        description={
          blockedTabSwitch
            ? childDirty
              ? '当前记忆、规则或输出风格还有未保存的内容，切换任务后会丢失。配置草稿会保留。'
              : '当前请求还在进行，请等待完成后再切换任务。'
            : `「${agent.name}」还有未保存的修改，离开后会丢失。可以先取消、保存后再离开。`
        }
        confirmLabel={blockedTabSwitch && childDirty ? '放弃并切换' : '放弃并离开'}
        confirmDisabled={locked}
        onConfirm={async () => blocker.proceed()}
      />

      {modal === 'trial' ? (
        <FormDialog
          formId="agent-trial-form"
          title="试跑当前草稿"
          description="试跑使用当前草稿（不含未保存的表单修改），不影响线上；记忆改动只以提案记录。"
          isSubmitting={trial.isPending}
          onClose={() => {
            setModal(null);
            setTrialPrompt('');
            setTrialResult(null);
          }}
          onSubmit={() => {
            const prompt = trialPrompt.trim();
            if (!prompt || trial.isPending) return;
            trial.mutate(
              { id: agent.id, prompt },
              {
                onSuccess: (result) => {
                  setTrialResult(result);
                  toastSuccess('试跑已开始');
                },
                onError: toastError,
              },
            );
          }}
          footer={(controls) => (
            <div className="flex justify-end gap-2">
              <Button variant="outline" disabled={trial.isPending} onClick={controls.finish}>
                关闭
              </Button>
              <Button
                type="submit"
                form="agent-trial-form"
                disabled={trial.isPending || trialPrompt.trim() === ''}
                aria-busy={trial.isPending}
              >
                {trial.isPending ? '启动中…' : '开始试跑'}
              </Button>
            </div>
          )}
        >
          <FormField
            label="输入"
            htmlFor="agent-trial-prompt"
            disabled={pending || trial.isPending}
            className="gap-1.5"
          >
            <Textarea
              id="agent-trial-prompt"
              rows={5}
              value={trialPrompt}
              maxLength={20_000}
              disabled={pending || trial.isPending}
              onChange={(e) => setTrialPrompt(e.target.value)}
              placeholder="例如：用一段话介绍你能帮团队完成什么"
            />
          </FormField>
          {trialResult ? (
            <div className="flex flex-col gap-2 rounded-item bg-sunken px-3 py-2.5 text-sm">
              <p>试跑已开始，运行完成后可查看详细过程与产出。</p>
              <div className="flex flex-wrap gap-3">
                <Link
                  to="/runs/$runId"
                  params={{ runId: trialResult.runId }}
                  className="text-fg underline underline-offset-4"
                >
                  查看运行
                </Link>
                <Link
                  to="/chat"
                  search={{ conversation: trialResult.conversationId }}
                  className="text-fg underline underline-offset-4"
                >
                  打开会话
                </Link>
              </div>
            </div>
          ) : null}
        </FormDialog>
      ) : null}

      <InspectorSheet
        open={modal === 'history'}
        onOpenChange={(open) => setModal(open ? 'history' : null)}
        title="版本历史"
        description="每次保存生成一份快照。回滚会恢复完整定义、生成新版本并设为线上。"
        size="sm"
        closeDisabled={pending}
      >
        <VersionHistory
          agentId={agent.id}
          current={agent}
          active={modal === 'history'}
          saving={pending}
          dirty={dirty}
          canRestore={canVersionsRestore && canPublish}
          canEvaluate={canEvaluate}
          onPendingChange={onRollingBackChange}
          onRolledBack={(next) => {
            onLoadDraft(next);
            setModal(null);
          }}
        />
      </InspectorSheet>

      {modal === 'duplicate' ? (
        <DuplicateAgentDialog
          agent={agent}
          onClose={() => setModal(null)}
          getReturnFocus={() =>
            duplicateTriggerRef.current?.isConnected ? duplicateTriggerRef.current : null
          }
        />
      ) : null}
    </>
  );
}

function VersionHistory({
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
  const pendingDetail = useAgentVersion(agentId, pending?.version ?? 0, pending !== null);
  const rollbackDisabled =
    saving || pendingDetail.isPending || pendingDetail.isError || !pendingDetail.data;
  const pendingDiff =
    pending !== null && pendingDetail.data ? diffAgent(current, pendingDetail.data.snapshot) : null;
  const restoreScope =
    pendingDetail.data?.definitionState === 'legacy'
      ? '该版本没有完整定义，回滚只恢复基本字段与绑定'
      : '回滚仍会按完整定义恢复规则、输出风格、工作流、Hooks、记忆策略与资源绑定';

  return (
    <div className="flex flex-col gap-3">
      {canEvaluate ? (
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
      ) : null}
      {versions.isPending ? <LoadingState rows={4} /> : null}
      {versions.isError ? (
        <ErrorState error={versions.error} onRetry={() => void versions.refetch()} />
      ) : null}
      {versions.data?.length === 0 ? (
        <EmptyState
          variant="idle"
          scale="panel"
          icon={<History className="size-5" aria-hidden="true" />}
          title="还没有配置快照"
          description="保存配置更改后会自动生成历史版本，支持对比与回滚。"
        />
      ) : null}
      {versions.data && versions.data.length > 0 ? (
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
      ) : null}

      <ConfirmDialog
        open={pending !== null}
        onClose={() => setPending(null)}
        title={`回滚到 v${pending?.version ?? ''}`}
        description={
          (dirty ? '当前未保存的更改会丢失。回滚失败时会保留当前草稿。' : '') +
          (pendingDetail.isError
            ? '无法读取该版本，请重试后再回滚。'
            : pendingDiff === null
              ? '正在读取该版本的差异…'
              : pendingDiff.length === 0
                ? `该版本与当前配置的基本字段一致；${restoreScope}，并生成一个新版本设为线上。`
                : `将把 ${pendingDiff.length} 个字段改为该版本的值：${pendingDiff.map((e) => e.label).join('、')}。当前配置会被覆盖；${restoreScope}，并生成一个新版本设为线上。`)
        }
        confirmLabel="回滚"
        confirmDisabled={rollbackDisabled}
        onConfirm={async () => {
          if (!pending || rollbackDisabled) return;
          onPendingChange?.(true);
          try {
            const result = await rollback.mutateAsync({ id: agentId, version: pending.version });
            if (result.kind === 'detail') onRolledBack(result.agent);
            toastSuccess(
              `已恢复并发布 v${(result.kind === 'detail' ? result.agent.publishedVersion : null) ?? pending.version}`,
            );
          } finally {
            onPendingChange?.(false);
          }
        }}
      >
        {pendingDetail.isError ? (
          <ErrorState error={pendingDetail.error} onRetry={() => void pendingDetail.refetch()} />
        ) : null}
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
  const noteState = detail.data?.definitionState;

  return (
    <li className="py-2.5">
      <Collapsible open={open} onOpenChange={setOpen}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="font-mono text-sm font-medium tabular-nums text-fg">
                v{item.version}
              </span>
              {item.version === current.publishedVersion ? (
                <StatusBadge tone="success">线上</StatusBadge>
              ) : null}
              {item.note ? (
                <span className="truncate rounded-tag bg-chip px-1.5 py-0.5 text-2xs text-muted-foreground">
                  {item.note}
                </span>
              ) : null}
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
            {canRestore ? (
              <Button variant="outline" size="sm" disabled={rollbackDisabled} onClick={onRollback}>
                <RotateCcw /> 回滚
              </Button>
            ) : null}
          </div>
        </div>
        <CollapsibleContent animated>
          <div className="mt-2">
            {detail.isPending ? <LoadingState rows={2} /> : null}
            {detail.isError ? (
              <ErrorState error={detail.error} onRetry={() => void detail.refetch()} />
            ) : null}
            {diff?.length === 0 ? (
              <p className="text-2xs text-muted-foreground">与当前配置一致。</p>
            ) : null}
            {diff && diff.length > 0 ? (
              <ul className="divide-y divide-line border-y">
                {diff.map((entry) => (
                  <li
                    key={entry.label}
                    className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-2 py-1.5 text-2xs"
                  >
                    <span className="text-muted-foreground">{entry.label}</span>
                    <span className="whitespace-pre-wrap break-all text-fg">
                      <span className="text-muted-foreground">{entry.from}</span>
                      <span className="mx-1 text-muted-foreground" aria-hidden="true">
                        →
                      </span>
                      <span>{entry.to}</span>
                    </span>
                  </li>
                ))}
              </ul>
            ) : null}
            {detail.data?.definition ? (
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
            ) : null}
            {noteState === 'legacy' || noteState === 'forbidden' ? (
              <p className="mt-2 text-2xs text-muted-foreground">{DEFINITION_NOTES[noteState]}</p>
            ) : null}
          </div>
        </CollapsibleContent>
      </Collapsible>
    </li>
  );
}
