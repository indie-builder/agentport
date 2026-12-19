import type { AgentSummary, OutputFile } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import {
  Copy,
  Download,
  EllipsisVertical,
  GitBranch,
  LoaderCircle,
  MessageSquare,
  PanelLeftDashed,
  PanelRightDashed,
  Pencil,
  Plus,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { type RefObject, useRef } from 'react';

import { AgentPicker } from '../../components/agent/agent-picker.js';
import { IconBtn, listRowCls, SpinIcon } from '../../components/chat/chat-thread/parts.js';
import { RowActionsMenu, useRowActionsMenu } from '../../components/row-actions-menu.js';
import { EmptyState, ErrorState, LoadingState } from '../../components/states.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import * as DM from '../../components/ui/dropdown-menu.js';
import { defined } from '../../components/ui/part-class.js';
import { can } from '../../lib/access.js';
import { api } from '../../lib/api.js';
import { parseOpenUiStateBlocks } from '../../lib/chat-state.js';
import { type RunMetrics, useChatStore } from '../../lib/chat-store.js';
import { useTriggerFocus } from '../../lib/dialog-guard.js';
import { formatRelative } from '../../lib/format.js';
import * as Q from '../../lib/queries.js';
import { useBackgroundRunsStore } from '../../lib/user-events.js';
import type { OpenUiStateSaveInput } from '../../openui/renderer.js';

export type HistoryEntry = { id: string; title: string; updatedAt: string };
export type AgentSelectCtx = {
  agent: AgentSummary | null;
  agentId: string;
  options: { value: string; label: string; agent?: AgentSummary }[];
  truncated: boolean;
  onSwitch: (id: string | null) => void;
};

const HOVER_REVEAL =
  'absolute right-1 top-2.5 inline-flex [@media(hover:hover)_and_(pointer:fine)]:opacity-0 [@media(hover:hover)_and_(pointer:fine)]:transition-opacity [@media(hover:hover)_and_(pointer:fine)]:duration-150 ease-out-soft has-focus-visible:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100 has-data-open:opacity-100';

export async function saveOpenUiBlockState(input: OpenUiStateSaveInput) {
  const res = await api.saveOpenUiState(input.conversationId, input.messageId, {
    blockKey: input.blockKey,
    state: input.state,
  });
  const st = useChatStore.getState();
  if (st.conversationId === input.conversationId) {
    st.setItems((prev) => {
      let changed = false;
      const next = prev.map((item) => {
        if (item.kind !== 'text' || (item.messageId ?? item.id?.split(':')[0]) !== input.messageId) return item;
        changed = true;
        const blocks = parseOpenUiStateBlocks(item.uiState);
        return {
          ...item,
          uiState: {
            version: 1 as const,
            blocks: { ...blocks, [input.blockKey]: input.state },
          },
        };
      });
      return changed ? next : prev;
    });
  }
  return res;
}

export function buildHistoryMetrics(data: ReturnType<typeof Q.useConversation>['data']) {
  const map = new Map<string, RunMetrics>();
  for (const r of data?.runMetrics ?? []) {
    if (r.status === 'queued' || r.status === 'running') continue;
    map.set(r.runId, {
      runId: r.runId,
      status: r.status,
      ...defined({
        turns: r.turns ?? undefined,
        durationMs: r.durationMs ?? undefined,
        tokens: r.tokens ?? undefined,
        costUsd: r.costUsd ?? undefined,
        error: r.error ?? undefined,
        endedAt: r.endedAt ?? undefined,
      }),
    });
  }
  return map;
}

export function buildOutputMaps(items: OutputFile[] | undefined) {
  const byRun = new Map<string, OutputFile[]>();
  const byAnchor = new Map<string, OutputFile[]>();
  const add = (m: Map<string, OutputFile[]>, k: string, f: OutputFile) => m.set(k, [...(m.get(k) ?? []), f]);
  for (const f of items ?? []) {
    add(byRun, f.runId, f);
    for (const a of new Set([f.userMessageId, f.afterMessageId])) add(byAnchor, a, f);
  }
  for (const l of [...byRun.values(), ...byAnchor.values()]) l.sort((a, b) => a.path.localeCompare(b.path));
  return { byRun, byAnchor };
}

const AgentSelect = ({ ctx }: { ctx: AgentSelectCtx }) => (
  <AgentPicker
    agent={ctx.agent?.isDefault ? null : ctx.agent}
    agentId={ctx.agentId}
    agentOptions={ctx.options}
    truncated={ctx.truncated}
    onSwitchAgent={ctx.onSwitch}
    placeholder="通用助手"
    triggerAriaLabel={ctx.agent && !ctx.agent.isDefault ? `切换专家：${ctx.agent.name}` : '召唤专家'}
    disabled={ctx.options.length === 0}
  />
);

export function HistorySidebar(p: {
  agentCtx: AgentSelectCtx;
  conversations: ReturnType<typeof Q.useConversations>;
  pending: boolean;
  conversationId: string | null;
  branching: string | null;
  onOpen: (id: string) => void;
  onBranch: (id: string) => void;
  onOpenSearch: (trigger: HTMLElement) => void;
  onRename: (entry: HistoryEntry, trigger: HTMLElement) => void;
  onNew: () => void;
  onClose?: () => void;
}) {
  const trigger = useTriggerFocus();
  const menu = useRowActionsMenu<HistoryEntry>();
  const backgroundSlots = useBackgroundRunsStore((s) => s.slots);
  const q = p.conversations;
  const history = (q.data ?? []).map((c) => ({
    id: c.id,
    title: c.title || '未命名会话',
    updatedAt: c.updatedAt || c.createdAt,
  }));
  return (
    <>
      <div className="flex h-14 shrink-0 items-center gap-1 px-3 [&>:last-child[data-variant=ghost][data-size=icon]]:-mr-2">
        <div className="min-w-0 flex-1">
          <AgentSelect ctx={p.agentCtx} />
        </div>
        <IconBtn variant="ghost" label="新建会话" icon={<Plus />} onClick={p.onNew} />
        {p.onClose && (
          <IconBtn variant="ghost" label="关闭会话列表" icon={<X className="size-3" />} onClick={p.onClose} />
        )}
      </div>
      <div className="shrink-0 px-3">
        <Button variant="outline" onClick={(e) => p.onOpenSearch(e.currentTarget)} className="w-full justify-start">
          <span className="flex min-w-0 flex-1 items-center gap-2 font-normal text-muted-foreground group-hover/button:text-foreground">
            <Search aria-hidden="true" className="size-4" />
            <span className="min-w-0 flex-1 truncate text-left text-sm">搜索全部会话</span>
          </span>
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {p.pending && <LoadingState rows={4} />}
        {q.isError && <ErrorState error={q.error} onRetry={() => void q.refetch()} />}
        {history.length === 0 && !p.pending && !q.isError && (
          <EmptyState
            variant="idle"
            scale="panel"
            icon={<MessageSquare className="size-5" aria-hidden="true" />}
            title="还没有历史对话"
            description="发出第一条消息后，会话会自动保存在这里。"
          />
        )}
        <ul className="flex flex-col gap-0.5">
          {history.map((c) => {
            const slot = backgroundSlots[c.id];
            const isRunningSlot = slot !== undefined && (slot.status === 'queued' || slot.status === 'running');
            return (
              <li key={c.id} className="group relative">
                <ButtonPrimitive
                  type="button"
                  aria-current={c.id === p.conversationId ? 'true' : undefined}
                  onClick={() => p.onOpen(c.id)}
                  className={listRowCls(c.id === p.conversationId, 'flex-col items-start gap-0 px-2.5 py-2 pr-8')}
                >
                  <span className="block w-full truncate text-sm">{c.title}</span>
                  <span className="mt-0.5 flex w-full items-center gap-1.5 text-xs text-muted-foreground">
                    <span className="truncate">{formatRelative(c.updatedAt)}</span>
                    {slot?.pendingAction === 'approval' ? (
                      <StatusBadge tone="warn" className="ml-auto shrink-0">
                        待审批
                      </StatusBadge>
                    ) : slot?.pendingAction === 'question' ? (
                      <StatusBadge tone="brand" className="ml-auto shrink-0">
                        待回答
                      </StatusBadge>
                    ) : isRunningSlot ? (
                      <span className="ml-auto inline-flex shrink-0 items-center gap-1 text-2xs text-fg">
                        <span className="status-dot shrink-0" data-kind="running" aria-hidden="true" />
                        运行中
                      </span>
                    ) : null}
                  </span>
                </ButtonPrimitive>
                <span className={HOVER_REVEAL}>
                  <DM.DropdownMenuTrigger
                    controller={menu}
                    payload={c}
                    render={
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`操作「${c.title}」`}
                        disabled={p.branching !== null}
                        onFocus={trigger.track}
                        onPointerDown={trigger.track}
                        onClick={trigger.track}
                      >
                        <SpinIcon
                          busy={p.branching === c.id}
                          cls="size-3.5"
                          icon={<EllipsisVertical className="size-3.5" />}
                        />
                      </Button>
                    }
                  />
                </span>
              </li>
            );
          })}
        </ul>
        {q.hasNextPage && (
          <div className="flex justify-center px-2 pt-2">
            <Button
              variant="outline"
              size="sm"
              disabled={q.isFetchingNextPage}
              aria-busy={q.isFetchingNextPage}
              onClick={() => void q.fetchNextPage()}
            >
              {q.isFetchingNextPage ? '加载中…' : '加载更多'}
            </Button>
          </div>
        )}
      </div>
      <RowActionsMenu
        menu={menu}
        items={(c) => [
          { label: '重命名', icon: Pencil, onSelect: () => trigger.ref.current && p.onRename(c, trigger.ref.current) },
          {
            label: '分支',
            icon: p.branching === c.id ? LoaderCircle : GitBranch,
            disabled: p.branching !== null,
            onSelect: () => p.onBranch(c.id),
          },
        ]}
      />
    </>
  );
}

export function ChatTopBar({
  workspaceToggleRef,
  ...p
}: {
  agentCtx: AgentSelectCtx;
  title: string;
  conversationId: string | null;
  dataDomainRestricted?: boolean;
  exportingMarkdown?: boolean;
  deleting: boolean;
  showAgentPicker: boolean;
  historyVisible: boolean;
  onToggleHistory: () => void;
  onOpenSearch: (trigger: HTMLElement) => void;
  workspaceOpen: boolean;
  onToggleWorkspace: () => void;
  workspaceToggleRef: RefObject<HTMLButtonElement | null>;
  onRename: (trigger: HTMLElement) => void;
  onFork: () => void;
  onCopyMarkdown?: () => void;
  onExportMarkdown?: () => void;
  onDelete: (trigger: HTMLElement) => void;
}) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const me = useQuery(Q.meQuery);
  const canUpdate = can(me.data, 'conversations.update');
  const canCreate = can(me.data, 'conversations.create');
  const canDelete = can(me.data, 'conversations.delete');

  return (
    <div className="flex h-14 shrink-0 items-center gap-2 px-6">
      <IconBtn
        variant="muted"
        label={p.historyVisible ? '隐藏会话历史' : '显示会话历史'}
        aria-expanded={p.historyVisible}
        aria-controls="chat-history"
        onClick={p.onToggleHistory}
        className="shrink-0"
        icon={<PanelLeftDashed />}
      />
      {!p.historyVisible && (
        <IconBtn
          variant="muted"
          label="搜索会话"
          onClick={(e) => p.onOpenSearch(e.currentTarget)}
          className="shrink-0"
          icon={<Search />}
        />
      )}
      {p.showAgentPicker && (
        <div className="min-w-0 shrink basis-44">
          <AgentSelect ctx={p.agentCtx} />
        </div>
      )}
      <div className="flex min-w-0 flex-1 items-center gap-1">
        <h1 title={p.title} className="min-w-0 truncate text-base font-medium tracking-heading text-fg">
          {p.title}
        </h1>
        <DM.DropdownMenu>
          <DM.DropdownMenuTrigger
            render={
              <IconBtn
                ref={triggerRef}
                variant="muted"
                label="会话操作"
                title={p.conversationId ? '会话操作' : '先发送消息，保存会话后可操作'}
                disabled={!p.conversationId || p.deleting}
                className="shrink-0"
                icon={<EllipsisVertical className="size-4" />}
              />
            }
          />
          <DM.DropdownMenuContent align="start" sideOffset={4} className="w-44">
            <DM.DropdownMenuGroup>
              {canUpdate && (
                <DM.DropdownMenuItem
                  disabled={p.deleting}
                  onSelect={() => triggerRef.current && p.onRename(triggerRef.current)}
                >
                  <Pencil /> 重命名
                </DM.DropdownMenuItem>
              )}
              {canCreate && (
                <DM.DropdownMenuItem disabled={p.deleting} onSelect={p.onFork}>
                  <GitBranch /> 分支会话
                </DM.DropdownMenuItem>
              )}
              {p.onCopyMarkdown && (
                <DM.DropdownMenuItem
                  disabled={p.deleting || Boolean(p.exportingMarkdown) || Boolean(p.dataDomainRestricted)}
                  title={p.dataDomainRestricted ? '包含受限数据域内容，禁止复制或导出' : undefined}
                  onSelect={p.onCopyMarkdown}
                >
                  <Copy /> 复制 Markdown
                </DM.DropdownMenuItem>
              )}
              {p.onExportMarkdown && (
                <DM.DropdownMenuItem
                  disabled={p.deleting || Boolean(p.exportingMarkdown) || Boolean(p.dataDomainRestricted)}
                  title={p.dataDomainRestricted ? '包含受限数据域内容，禁止复制或导出' : undefined}
                  onSelect={p.onExportMarkdown}
                >
                  <Download /> 导出 Markdown
                </DM.DropdownMenuItem>
              )}
              {canDelete && (
                <DM.DropdownMenuItem
                  variant="destructive"
                  disabled={p.deleting}
                  onSelect={() => triggerRef.current && p.onDelete(triggerRef.current)}
                >
                  <Trash2 /> 删除会话
                </DM.DropdownMenuItem>
              )}
            </DM.DropdownMenuGroup>
          </DM.DropdownMenuContent>
        </DM.DropdownMenu>
      </div>
      <Button
        ref={workspaceToggleRef}
        variant="muted"
        size="none"
        aria-label={p.workspaceOpen ? '隐藏会话成果' : '打开会话成果'}
        title={p.workspaceOpen ? '隐藏会话成果' : '打开会话成果'}
        aria-expanded={p.workspaceOpen}
        aria-controls="chat-workspace"
        onClick={p.onToggleWorkspace}
        className="shrink-0"
      >
        <span className="inline-flex size-8 items-center justify-center gap-1.5 lg:w-auto lg:px-2">
          <PanelRightDashed />
          <span className="hidden text-sm lg:inline">会话成果</span>
        </span>
      </Button>
    </div>
  );
}
