import {
  type AgentSummary,
  conversationRenameSchema,
  type OutputFile,
  openUiStateEnvelopeSchema,
} from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { createMenuController } from '@ui-sdk/react/menu';
import {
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
import { type RefObject, useRef, useState } from 'react';
import { AgentPicker } from '../../components/agent/agent-picker.js';
import { IconBtn, listRowCls } from '../../components/chat/chat-thread/parts.js';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { FormDialog, FormField } from '../../components/form-dialog.js';
import { EmptyState, ErrorState, LoadingState } from '../../components/states.js';
import { Button } from '../../components/ui/button.js';
import * as DM from '../../components/ui/dropdown-menu.js';
import { defined } from '../../components/ui/part-class.js';
import { can } from '../../lib/access.js';
import { api } from '../../lib/api.js';
import { type RunMetrics, useChatStore } from '../../lib/chat-store.js';
import type { useFormBlocker } from '../../lib/form.js';
import { formatRelative } from '../../lib/format.js';
import { meQuery, type useConversation } from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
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
        if (item.kind !== 'text' || (item.messageId ?? item.id?.split(':')[0]) !== input.messageId)
          return item;
        changed = true;
        const p = openUiStateEnvelopeSchema.safeParse(item.uiState);
        return {
          ...item,
          uiState: {
            version: 1 as const,
            blocks: { ...(p.success ? p.data.blocks : {}), [input.blockKey]: input.state },
          },
        };
      });
      return changed ? next : prev;
    });
  }
  return res;
}

export function buildHistoryMetrics(data: ReturnType<typeof useConversation>['data']) {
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
  const add = (m: Map<string, OutputFile[]>, k: string, f: OutputFile) => {
    const list = m.get(k);
    if (list) list.push(f);
    else m.set(k, [f]);
  };
  for (const f of items ?? []) {
    add(byRun, f.runId, f);
    for (const a of new Set([f.userMessageId, f.afterMessageId])) add(byAnchor, a, f);
  }
  for (const l of [...byRun.values(), ...byAnchor.values()]) {
    l.sort((a, b) => a.path.localeCompare(b.path));
  }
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
    triggerAriaLabel={
      ctx.agent && !ctx.agent.isDefault ? `切换专家：${ctx.agent.name}` : '召唤专家'
    }
    disabled={ctx.options.length === 0}
  />
);

export function ChatRenameDialog({
  entry,
  trigger,
  pending,
  onClose,
  onRename,
}: {
  entry: HistoryEntry;
  trigger: HTMLElement;
  pending: boolean;
  onClose: () => void;
  onRename: (id: string, title: string) => Promise<unknown>;
}) {
  return (
    <FormDialog
      onClose={onClose}
      title="重命名会话"
      schema={conversationRenameSchema}
      defaultValues={{ title: entry.title }}
      draft="这次修改的标题会丢失。"
      pending={pending}
      finalFocus={() => (trigger.isConnected ? trigger : null)}
      onSubmit={async ({ title }) => {
        await onRename(entry.id, title);
      }}
    >
      {(form, { pending: busy }) => (
        <FormField control={form.control} name="title" label="标题" required disabled={busy} />
      )}
    </FormDialog>
  );
}

export function ChatDeleteDialogs({
  target,
  conversationId,
  pending,
  blocker,
  composerRef,
  onClose,
  onDelete,
  onDeletedCurrent,
}: {
  target: { id: string; title: string; trigger: HTMLElement } | null;
  conversationId: string | null;
  pending: boolean;
  blocker: ReturnType<typeof useFormBlocker>;
  composerRef: RefObject<HTMLTextAreaElement | null>;
  onClose: () => void;
  onDelete: (id: string) => Promise<unknown>;
  onDeletedCurrent: (id: string) => void;
}) {
  return (
    <>
      {target && (
        <ConfirmDialog
          open
          onClose={onClose}
          title="删除会话？"
          description={`「${target.title}」及其消息、运行记录会被永久删除，无法恢复。`}
          confirmLabel="删除会话"
          onConfirm={async () => {
            await onDelete(target.id);
            if (target.id === conversationId) onDeletedCurrent(target.id);
            toastSuccess('会话已删除');
          }}
          finalFocus={() =>
            target.trigger.isConnected && !target.trigger.matches(':disabled')
              ? target.trigger
              : composerRef.current
          }
        />
      )}
      <ConfirmDialog
        open={blocker.status === 'blocked'}
        onClose={() => blocker.reset?.()}
        title="会话正在删除"
        description="正在删除会话，请等待请求完成。"
        confirmLabel="放弃并离开"
        confirmDisabled={pending}
        onConfirm={async () => blocker.proceed()}
      />
    </>
  );
}

export function HistorySidebar(p: {
  agentCtx: AgentSelectCtx;
  history: HistoryEntry[];
  pending: boolean;
  error: unknown;
  onRetry: () => void;
  conversationId: string | null;
  branching: string | null;
  onOpen: (id: string) => void;
  onBranch: (id: string) => void;
  onOpenSearch: (trigger: HTMLElement) => void;
  onRename: (entry: HistoryEntry, trigger: HTMLElement) => void;
  hasNextPage: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
  onNew: () => void;
  onClose?: () => void;
}) {
  const triggerRef = useRef<HTMLElement | null>(null);
  const [menu] = useState(() => createMenuController<HistoryEntry>());
  const mark = (el: HTMLElement) => {
    triggerRef.current = el;
  };
  return (
    <>
      <div className="flex h-14 shrink-0 items-center gap-1 px-3 [&>:last-child[data-variant=ghost][data-size=icon]]:-mr-2">
        <div className="min-w-0 flex-1">
          <AgentSelect ctx={p.agentCtx} />
        </div>
        <IconBtn variant="ghost" label="新建会话" icon={<Plus />} onClick={p.onNew} />
        {p.onClose && (
          <IconBtn
            variant="ghost"
            label="关闭会话列表"
            icon={<X className="size-3" />}
            onClick={p.onClose}
          />
        )}
      </div>
      <div className="shrink-0 px-3">
        <Button
          variant="outline"
          onClick={(e) => p.onOpenSearch(e.currentTarget)}
          className="w-full justify-start"
        >
          <span className="flex min-w-0 flex-1 items-center gap-2 font-normal text-muted-foreground group-hover/button:text-foreground">
            <Search aria-hidden="true" className="size-4" />
            <span className="min-w-0 flex-1 truncate text-left text-sm">搜索全部会话</span>
          </span>
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {p.pending && <LoadingState rows={4} />}
        {p.error ? <ErrorState error={p.error} onRetry={p.onRetry} /> : null}
        {p.history.length === 0 && !p.pending && !p.error && (
          <EmptyState
            variant="idle"
            scale="panel"
            icon={<MessageSquare className="size-5" aria-hidden="true" />}
            title="还没有历史对话"
            description="发出第一条消息后，会话会自动保存在这里。"
          />
        )}
        <ul className="flex flex-col gap-0.5">
          {p.history.map((c) => (
            <li key={c.id} className="group relative">
              <ButtonPrimitive
                type="button"
                aria-current={c.id === p.conversationId ? 'true' : undefined}
                onClick={() => p.onOpen(c.id)}
                className={listRowCls(
                  c.id === p.conversationId,
                  'flex-col items-start gap-0 px-2.5 py-2 pr-8',
                )}
              >
                <span className="block w-full truncate text-sm">{c.title}</span>
                <span className="mt-0.5 block text-xs text-muted-foreground">
                  {formatRelative(c.updatedAt)}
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
                      onFocus={(e) => mark(e.currentTarget)}
                      onPointerDown={(e) => mark(e.currentTarget)}
                      onClick={(e) => mark(e.currentTarget)}
                    >
                      {p.branching === c.id ? (
                        <LoaderCircle className="size-3.5 animate-spin" />
                      ) : (
                        <EllipsisVertical className="size-3.5" />
                      )}
                    </Button>
                  }
                />
              </span>
            </li>
          ))}
        </ul>
        {p.hasNextPage && (
          <div className="flex justify-center px-2 pt-2">
            <Button
              variant="outline"
              size="sm"
              disabled={p.loadingMore}
              aria-busy={p.loadingMore}
              onClick={p.onLoadMore}
            >
              {p.loadingMore ? '加载中…' : '加载更多'}
            </Button>
          </div>
        )}
      </div>
      <DM.DropdownMenu controller={menu}>
        <DM.DropdownMenuContent align="end" sideOffset={4} className="w-40">
          {(state) => {
            const c = state.payload as HistoryEntry | undefined;
            if (!c) return null;
            return (
              <DM.DropdownMenuGroup>
                <DM.DropdownMenuItem
                  onSelect={() => triggerRef.current && p.onRename(c, triggerRef.current)}
                >
                  <Pencil /> 重命名
                </DM.DropdownMenuItem>
                <DM.DropdownMenuItem
                  disabled={p.branching !== null}
                  onSelect={() => p.onBranch(c.id)}
                >
                  {p.branching === c.id ? <LoaderCircle className="animate-spin" /> : <GitBranch />}
                  分支
                </DM.DropdownMenuItem>
              </DM.DropdownMenuGroup>
            );
          }}
        </DM.DropdownMenuContent>
      </DM.DropdownMenu>
    </>
  );
}

export function ChatTopBar(p: {
  agentCtx: AgentSelectCtx;
  title: string;
  conversationId: string | null;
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
  onDelete: (trigger: HTMLElement) => void;
}) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const me = useQuery(meQuery);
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
        <h1
          title={p.title}
          className="min-w-0 truncate text-base font-medium tracking-heading text-fg"
        >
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
          <DM.DropdownMenuContent align="start" sideOffset={4} className="w-40">
            <DM.DropdownMenuGroup>
              {can(me.data, 'conversations.update') && (
                <DM.DropdownMenuItem
                  disabled={p.deleting}
                  onSelect={() => triggerRef.current && p.onRename(triggerRef.current)}
                >
                  <Pencil /> 重命名
                </DM.DropdownMenuItem>
              )}
              {can(me.data, 'conversations.create') && (
                <DM.DropdownMenuItem disabled={p.deleting} onSelect={p.onFork}>
                  <GitBranch /> 分支会话
                </DM.DropdownMenuItem>
              )}
              {can(me.data, 'conversations.delete') && (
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
        ref={p.workspaceToggleRef}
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
