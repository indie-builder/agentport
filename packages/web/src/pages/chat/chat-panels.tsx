import type { AgentSummary, OutputFile } from '@agentport/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import {
  Copy,
  Download,
  EllipsisVertical,
  GitBranch,
  KeyRound,
  ListChecks,
  LoaderCircle,
  MessageSquare,
  PanelLeftDashed,
  PanelRightDashed,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { type RefObject, useMemo, useRef, useState } from 'react';

import { AgentPicker } from '../../components/agent/agent-picker.js';
import { IconBtn, listRowCls, SpinIcon } from '../../components/chat/chat-thread/parts.js';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { RowActionsMenu, useRowActionsMenu } from '../../components/row-actions-menu.js';
import { EmptyState, ErrorState, LoadingState } from '../../components/states.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import { Checkbox } from '../../components/ui/checkbox.js';
import * as DM from '../../components/ui/dropdown-menu.js';
import { defined } from '../../components/ui/part-class.js';
import { can } from '../../lib/access.js';
import { api } from '../../lib/api.js';
import { parseOpenUiStateBlocks } from '../../lib/chat-state.js';
import { type RunMetrics, useChatStore } from '../../lib/chat-store.js';
import { useTriggerFocus } from '../../lib/dialog-guard.js';
import { formatRelative } from '../../lib/format.js';
import { rpc } from '../../lib/orpc.js';
import * as Q from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useBackgroundRunsStore } from '../../lib/user-events.js';
import type { OpenUiStateSaveInput } from '../../openui/renderer.js';

export type HistoryEntry = { id: string; title: string; updatedAt: string; pinnedAt?: string | null };
export type AgentSelectCtx = {
  agent: AgentSummary | null;
  agentId: string;
  options: { value: string; label: string; agent?: AgentSummary }[];
  truncated: boolean;
  onSwitch: (id: string | null) => void;
};

const HOVER_REVEAL =
  'absolute right-1 top-2.5 inline-flex items-center gap-0.5 [@media(hover:hover)_and_(pointer:fine)]:opacity-0 [@media(hover:hover)_and_(pointer:fine)]:transition-opacity [@media(hover:hover)_and_(pointer:fine)]:duration-150 ease-out-soft has-focus-visible:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100 has-data-open:opacity-100';

const MAX_BATCH_DELETE = 50;

function groupHistoryEntries(entries: readonly HistoryEntry[]): Array<{ label: string; items: HistoryEntry[] }> {
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfYesterday = startOfToday - 86_400_000;
  const startOfLast7Days = startOfToday - 7 * 86_400_000;

  const pinned: HistoryEntry[] = [];
  const today: HistoryEntry[] = [];
  const yesterday: HistoryEntry[] = [];
  const last7Days: HistoryEntry[] = [];
  const earlier: HistoryEntry[] = [];

  for (const item of entries) {
    if (item.pinnedAt != null) {
      pinned.push(item);
      continue;
    }
    const ts = Date.parse(item.updatedAt);
    if (!Number.isFinite(ts) || ts < startOfLast7Days) earlier.push(item);
    else if (ts >= startOfToday) today.push(item);
    else if (ts >= startOfYesterday) yesterday.push(item);
    else last7Days.push(item);
  }

  return [
    { label: '已置顶', items: pinned },
    { label: '今天', items: today },
    { label: '昨天', items: yesterday },
    { label: '近 7 天', items: last7Days },
    { label: '更早', items: earlier },
  ].filter((g) => g.items.length > 0);
}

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
  onConversationsDeleted?: (ids: string[]) => void;
  onNew: () => void;
  onClose?: () => void;
}) {
  const qc = useQueryClient();
  const me = useQuery(Q.meQuery);
  const canUpdate = can(me.data, 'conversations.update');
  const canDelete = can(me.data, 'conversations.delete');
  const trigger = useTriggerFocus();
  const menu = useRowActionsMenu<HistoryEntry>();
  const backgroundSlots = useBackgroundRunsStore((s) => s.slots);
  const [batchMode, setBatchMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [confirmBatchOpen, setConfirmBatchOpen] = useState(false);

  const pinMut = useMutation({
    mutationFn: ({ id, pinned }: { id: string; pinned: boolean }) =>
      rpc.chat.pinConversation({ params: { conversationId: id }, body: { pinned } }),
    onSuccess: (res, vars) => {
      void qc.invalidateQueries({ queryKey: Q.chatKeys.conversations() });
      void qc.invalidateQueries({ queryKey: Q.chatKeys.conversation(res.id) });
      toastSuccess(vars.pinned ? '已置顶会话' : '已取消置顶');
    },
    onError: toastError,
  });

  const batchDeleteMut = useMutation({
    mutationFn: (conversationIds: string[]) => rpc.chat.batchDeleteConversations({ body: { conversationIds } }),
    onSuccess: (res, ids) => {
      void qc.invalidateQueries({ queryKey: Q.chatKeys.conversations() });
      void qc.invalidateQueries({ queryKey: ['runs'] });
      void qc.invalidateQueries({ queryKey: Q.OVERVIEW_QUERY_KEY });
      setSelectedIds([]);
      setBatchMode(false);
      setConfirmBatchOpen(false);
      p.onConversationsDeleted?.(ids);
      toastSuccess(`已删除 ${res.deletedCount} 个会话`);
    },
    onError: toastError,
  });

  const q = p.conversations;
  const history = useMemo<HistoryEntry[]>(
    () =>
      (q.data ?? []).map((c) => ({
        id: c.id,
        title: c.title || '未命名会话',
        updatedAt: c.updatedAt || c.createdAt,
        pinnedAt: c.pinnedAt ?? null,
      })),
    [q.data],
  );
  const groups = useMemo(() => groupHistoryEntries(history), [history]);
  const visibleIds = useMemo(() => new Set(history.map((h) => h.id)), [history]);
  const activeSelectedIds = useMemo(() => selectedIds.filter((id) => visibleIds.has(id)), [selectedIds, visibleIds]);
  const selectedSet = useMemo(() => new Set(activeSelectedIds), [activeSelectedIds]);
  const selectableCount = Math.min(history.length, MAX_BATCH_DELETE);
  const allSelected = selectableCount > 0 && activeSelectedIds.length >= selectableCount;

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      if (prev.includes(id)) return prev.filter((x) => x !== id);
      if (prev.length >= MAX_BATCH_DELETE) {
        toastError(new Error(`单次最多批量删除 ${MAX_BATCH_DELETE} 个会话`));
        return prev;
      }
      return [...prev, id];
    });
  };

  const exitBatchMode = () => {
    setBatchMode(false);
    setSelectedIds([]);
  };

  const pinningId = pinMut.isPending ? (pinMut.variables?.id ?? null) : null;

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
      <div className="flex shrink-0 items-center gap-1.5 px-3">
        <Button
          variant="outline"
          onClick={(e) => p.onOpenSearch(e.currentTarget)}
          className="min-w-0 flex-1 justify-start"
        >
          <span className="flex min-w-0 flex-1 items-center gap-2 font-normal text-muted-foreground group-hover/button:text-foreground">
            <Search aria-hidden="true" className="size-4" />
            <span className="min-w-0 flex-1 truncate text-left text-sm">搜索全部会话</span>
          </span>
        </Button>
        {canDelete && history.length > 0 && (
          <IconBtn
            variant={batchMode ? 'secondary' : 'ghost'}
            size="icon"
            label={batchMode ? '退出批量管理' : '批量管理'}
            title={batchMode ? '退出批量管理' : '批量管理会话'}
            aria-pressed={batchMode}
            onClick={() => (batchMode ? exitBatchMode() : setBatchMode(true))}
            icon={<ListChecks />}
          />
        )}
      </div>
      {batchMode && canDelete && (
        <div className="mx-3 mt-2 flex shrink-0 items-center justify-between gap-2 rounded-item border border-line bg-sunken px-2.5 py-1.5">
          <label className="flex cursor-pointer items-center gap-2 text-xs text-fg select-none">
            <Checkbox
              checked={allSelected}
              disabled={batchDeleteMut.isPending || history.length === 0}
              onCheckedChange={(checked) => {
                if (checked) setSelectedIds(history.slice(0, MAX_BATCH_DELETE).map((h) => h.id));
                else setSelectedIds([]);
              }}
            />
            <span>已选 {activeSelectedIds.length} 项</span>
          </label>
          <div className="flex items-center gap-1">
            <Button
              type="button"
              variant="destructive"
              size="xs"
              disabled={activeSelectedIds.length === 0 || batchDeleteMut.isPending}
              onClick={() => setConfirmBatchOpen(true)}
            >
              删除所选 ({activeSelectedIds.length})
            </Button>
            <Button type="button" variant="ghost" size="xs" disabled={batchDeleteMut.isPending} onClick={exitBatchMode}>
              取消
            </Button>
          </div>
        </div>
      )}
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
        {groups.map((group) => (
          <section key={group.label} aria-label={group.label} className="mt-2 first:mt-1">
            <h2 className="px-2.5 py-1 text-2xs font-medium text-muted-foreground">{group.label}</h2>
            <ul className="flex flex-col gap-0.5">
              {group.items.map((c) => {
                const slot = backgroundSlots[c.id];
                const isRunningSlot = slot !== undefined && (slot.status === 'queued' || slot.status === 'running');
                const isPinned = c.pinnedAt != null;
                const isSelected = selectedSet.has(c.id);
                if (batchMode) {
                  return (
                    <li key={c.id} className="group relative">
                      <div className={listRowCls(isSelected, 'items-start gap-2.5 px-2.5 py-2')}>
                        <Checkbox
                          aria-label={`选择「${c.title}」`}
                          checked={isSelected}
                          disabled={batchDeleteMut.isPending}
                          onCheckedChange={() => toggleSelect(c.id)}
                          className="mt-0.5 shrink-0"
                        />
                        <button
                          type="button"
                          disabled={batchDeleteMut.isPending}
                          onClick={() => toggleSelect(c.id)}
                          className="flex min-w-0 flex-1 flex-col items-start text-left focus-visible:outline-none"
                        >
                          <span className="flex w-full items-center gap-1 text-sm">
                            {isPinned && <Pin className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />}
                            <span className="min-w-0 flex-1 truncate">{c.title}</span>
                          </span>
                          <span className="mt-0.5 truncate text-xs text-muted-foreground">
                            {formatRelative(c.updatedAt)}
                          </span>
                        </button>
                      </div>
                    </li>
                  );
                }
                return (
                  <li key={c.id} className="group relative">
                    <ButtonPrimitive
                      type="button"
                      aria-current={c.id === p.conversationId ? 'true' : undefined}
                      onClick={() => p.onOpen(c.id)}
                      className={listRowCls(
                        c.id === p.conversationId,
                        canUpdate
                          ? 'flex-col items-start gap-0 px-2.5 py-2 pr-14'
                          : 'flex-col items-start gap-0 px-2.5 py-2 pr-8',
                      )}
                    >
                      <span className="flex w-full items-center gap-1 text-sm">
                        {isPinned && <Pin className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />}
                        <span className="min-w-0 flex-1 truncate">{c.title}</span>
                      </span>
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
                      {canUpdate && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          aria-label={isPinned ? `取消置顶「${c.title}」` : `置顶「${c.title}」`}
                          title={isPinned ? '取消置顶' : '置顶会话'}
                          disabled={pinMut.isPending}
                          aria-busy={pinningId === c.id}
                          onClick={() => pinMut.mutate({ id: c.id, pinned: !isPinned })}
                        >
                          <SpinIcon
                            busy={pinningId === c.id}
                            cls="size-3.5"
                            icon={isPinned ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}
                          />
                        </Button>
                      )}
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
          </section>
        ))}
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
        items={(c) => {
          const isPinned = c.pinnedAt != null;
          return [
            ...(canUpdate
              ? [
                  {
                    label: isPinned ? '取消置顶' : '置顶',
                    icon: isPinned ? PinOff : Pin,
                    disabled: pinMut.isPending,
                    onSelect: () => pinMut.mutate({ id: c.id, pinned: !isPinned }),
                  },
                ]
              : []),
            {
              label: '重命名',
              icon: Pencil,
              onSelect: () => trigger.ref.current && p.onRename(c, trigger.ref.current),
            },
            {
              label: '分支',
              icon: p.branching === c.id ? LoaderCircle : GitBranch,
              disabled: p.branching !== null,
              onSelect: () => p.onBranch(c.id),
            },
          ];
        }}
      />
      <ConfirmDialog
        open={confirmBatchOpen}
        onClose={() => !batchDeleteMut.isPending && setConfirmBatchOpen(false)}
        title={`批量删除 ${activeSelectedIds.length} 个会话？`}
        description="所选会话及其消息、运行记录将被永久删除，无法恢复。"
        confirmLabel={`删除所选 (${activeSelectedIds.length})`}
        confirmDisabled={batchDeleteMut.isPending || activeSelectedIds.length === 0}
        onConfirm={async () => {
          if (activeSelectedIds.length > 0) await batchDeleteMut.mutateAsync(activeSelectedIds);
        }}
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
  onOpenSecrets: (trigger: HTMLElement) => void;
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
        type="button"
        variant="muted"
        size="none"
        aria-label="会话密钥"
        title={p.conversationId ? '会话密钥（临时 MCP 请求头）' : '先发送消息，保存会话后可配置会话密钥'}
        disabled={!p.conversationId}
        onClick={(e) => p.onOpenSecrets(e.currentTarget)}
        className="shrink-0"
      >
        <span className="inline-flex size-8 items-center justify-center gap-1.5 lg:w-auto lg:px-2">
          <KeyRound />
          <span className="hidden text-sm lg:inline">会话密钥</span>
        </span>
      </Button>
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
