import type {
  AGENT_ROLES,
  AgentSummary,
  OpenUiAction,
  OutputFile,
  PublicRunQuestion,
} from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import {
  BarChart3,
  Bug,
  Check,
  Code,
  EllipsisVertical,
  FileText,
  GitBranch,
  Layers,
  type LucideIcon,
  MessageSquare,
  PanelLeftDashed,
  PanelRightDashed,
  Pencil,
  Search,
  Sparkles,
  Trash2,
  Wrench,
} from 'lucide-react';
import { type ReactNode, type RefObject, useCallback, useMemo, useRef } from 'react';
import { AgentAvatar } from '../../components/agent/agent-avatar.js';
import { AgentPicker } from '../../components/agent/agent-picker.js';
import { Composer } from '../../components/chat/chat-thread/composer.js';
import { MessagePane } from '../../components/chat/chat-thread/message-pane.js';
import {
  RunFooter,
  RunReconciliation,
  runStatusText,
} from '../../components/chat/chat-thread/run-widgets.js';
import type { OutputSelection } from '../../components/chat/conversation-outputs.js';
import { Page } from '../../components/page.js';
import { ErrorState } from '../../components/states.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu.js';
import { can } from '../../lib/access.js';
import { type ApprovalRequest, api } from '../../lib/api.js';
import { isActivePhase, type RunMetrics, useChatStore } from '../../lib/chat-store.js';
import {
  meQuery,
  type useConversation,
  useConversationOutputs,
  type useRunApprovals,
} from '../../lib/queries.js';
import { toast } from '../../lib/toast.js';
import type { useChatStream } from '../../lib/use-chat-stream.js';

type SuggestionRow = readonly [label: string, icon: LucideIcon, prompt: string];

const DEFAULT_SUGGESTIONS: readonly SuggestionRow[] = [
  ['梳理思路', MessageSquare, '帮我梳理一个想法，先通过提问了解我的目标，再整理出重点。'],
  ['制定计划', Check, '帮我把一个目标拆成可执行的步骤，先询问我需要完成什么。'],
  ['整理内容', Pencil, '帮我整理一段内容，先询问我需要整理的材料和期望的输出。'],
  ['分析问题', Wrench, '帮我分析一个问题，先了解背景、现象和已有尝试。'],
];

const FALLBACK_SUGGESTIONS: readonly SuggestionRow[] = [
  ['交代新任务', MessageSquare, '我有一个新任务交给你，先问清楚目标、输入材料和交付要求再动手。'],
  ['分析问题', Search, '帮我排查一个遇到的问题，先了解背景、现象和约束条件。'],
  ['产出方案', Layers, '帮我起草一份可行方案，先确认目标场景、边界和重点关注项。'],
  ['整理材料', FileText, '帮我把零散材料整理成清晰结论，先询问我有哪些内容和期望格式。'],
];

const ROLE_SUGGESTIONS: Record<(typeof AGENT_ROLES)[number], readonly SuggestionRow[]> = {
  通用助手: DEFAULT_SUGGESTIONS,
  前端工程师: [
    ['搭建页面', Layers, '帮我搭建一个前端页面或交互组件，先确认场景、布局结构和交互要求。'],
    ['排查界面', Bug, '帮我排查前端渲染、状态或样式问题，先了解报错信息、复现步骤和预期表现。'],
    ['梳理状态', Code, '帮我设计组件拆分与状态流转，先确认数据来源、交互路径和边界情况。'],
    ['优化体验', Sparkles, '帮我检查并优化页面性能、无障碍或交互细节，先说明当前页面和关注重点。'],
  ],
  后端工程师: [
    ['设计接口', Code, '帮我设计后端接口或服务模块，先确认业务场景、入参出参和异常边界。'],
    ['排查故障', Bug, '帮我定位接口报错或服务异常，先了解日志现象、触发条件和相关代码。'],
    ['设计数据', Layers, '帮我设计数据模型与查询方案，先确认实体关系、读写场景和一致性要求。'],
    ['优化性能', Wrench, '帮我分析接口耗时或并发瓶颈，先了解现状指标、调用链路和约束条件。'],
  ],
  测试工程师: [
    ['编写用例', Check, '帮我梳理并编写测试用例，先确认需求范围、核心流程和异常场景。'],
    ['定位缺陷', Bug, '帮我分析并复现一个缺陷，先了解环境信息、操作步骤和实际与预期差异。'],
    ['设计回归', Layers, '帮我规划本次改动的回归测试范围，先确认变更模块和风险点。'],
    ['整理报告', FileText, '帮我整理测试结论与缺陷清单，先询问需要汇总的测试结果和关注维度。'],
  ],
  产品经理: [
    [
      '梳理需求',
      MessageSquare,
      '帮我梳理一个产品需求，先通过提问明确目标用户、使用场景和核心痛点。',
    ],
    ['撰写文档', FileText, '帮我起草产品需求说明或功能方案，先确认背景目标、范围和关键流程。'],
    ['拆解版本', Check, '帮我评估需求优先级并拆分阶段版本，先了解目标周期、资源和核心诉求。'],
    ['分析方案', Search, '帮我对比不同产品设计方案的利弊，先说明待决策的问题和约束条件。'],
  ],
  数据分析师: [
    ['分析指标', BarChart3, '帮我拆解业务指标波动原因，先了解指标口径、时间范围和异常现象。'],
    ['设计口径', Layers, '帮我定义分析指标与统计口径，先确认分析目标、数据源和业务规则。'],
    ['提取洞察', Search, '帮我从现有数据中提炼关键结论，先询问我手头的数据内容和想回答的问题。'],
    ['整理汇报', FileText, '帮我把分析结果整理成数据汇报结构，先确认受众对象和核心结论。'],
  ],
  'UI 设计师': [
    ['设计界面', Layers, '帮我构思界面布局与信息层级，先确认页面目标、主要内容和关键操作。'],
    ['走查体验', Search, '帮我做一次界面视觉与交互走查，先了解当前页面内容和发现的别扭之处。'],
    ['规范组件', Sparkles, '帮我梳理组件状态与样式规范，先确认组件用途、变体和交互场景。'],
    ['打磨文案', Pencil, '帮我优化界面标题、按钮、空态或错误提示文案，先告诉我想表达的场景。'],
  ],
  内容运营专员: [
    ['撰写文案', Pencil, '帮我撰写一篇推广或产品内容文案，先确认发布渠道、目标读者和核心卖点。'],
    ['策划选题', Sparkles, '帮我策划一组内容选题与传播方向，先了解当前阶段目标和受众特点。'],
    ['改写润色', FileText, '帮我改写或润色已有文稿，先询问原文内容、目标语气和发布场景。'],
    ['复盘数据', BarChart3, '帮我分析内容表现并提出优化建议，先了解过往数据表现和预期目标。'],
  ],
  'DevOps 工程师': [
    ['配置流水线', Wrench, '帮我设计或调整 CI/CD 构建发布流程，先确认代码栈、构建步骤和部署目标。'],
    ['排查构建', Bug, '帮我排查构建失败或部署流水线卡顿，先了解报错日志和最近变更。'],
    ['整理镜像', Layers, '帮我优化容器镜像构建与运行配置，先了解基础环境、体积或启动诉求。'],
    ['制定发布', Check, '帮我规划发布变更与回滚检查清单，先确认发布范围和环境依赖。'],
  ],
  运维工程师: [
    ['排查告警', Bug, '帮我定位线上告警或服务异常，先了解告警现象、影响范围和最近变更。'],
    ['分析日志', Search, '帮我分析系统日志与报错线索，先询问日志片段、时间点和上下文。'],
    ['规划容量', BarChart3, '帮我评估系统资源水位与扩容方案，先了解当前负载特征和瓶颈点。'],
    ['梳理预案', FileText, '帮我编写故障应急或日常巡检预案，先确认覆盖的服务和关键风险。'],
  ],
  项目管理员: [
    ['制定排期', Check, '帮我拆分项目里程碑与任务排期，先确认目标节点、参与角色和依赖关系。'],
    ['同步进展', FileText, '帮我整理项目周报或阶段进度同步，先询问当前进展、阻塞项和下周计划。'],
    ['识别风险', Search, '帮我梳理项目推进中的风险与卡点，先了解当前阶段目标和主要担忧。'],
    ['整理纪要', MessageSquare, '帮我把会议沟通内容整理成结论与待办，先询问原始记录和责任分工。'],
  ],
  群聊答疑专员: [
    [
      '拟定回复',
      MessageSquare,
      '帮我起草清晰礼貌的群聊答疑回复，先了解对方提问内容和我想传达的结论。',
    ],
    ['提炼问题', Search, '帮我从一段群聊记录中提炼真实诉求与待办，先询问相关对话内容。'],
    ['整理问答', FileText, '帮我把高频疑问整理成常见问答条目，先确认覆盖主题和适用读者。'],
    ['梳理公告', Pencil, '帮我撰写面向群成员的通知或说明，先确认发布目的、重点事项和时间节点。'],
  ],
  数字分身: [
    ['起草回复', MessageSquare, '帮我按我的表达习惯起草一段消息或邮件回复，先了解沟通对象和背景。'],
    ['整理想法', Pencil, '帮我把零碎想法整理成条理清晰的表达，先听我说说原始要点。'],
    ['梳理日程', Check, '帮我盘点当前待办并排定处理优先级，先询问今天需要处理哪些事。'],
    ['提炼纪要', FileText, '帮我汇总一段资料或沟通中的重点与后续动作，先确认输入内容和关注方向。'],
  ],
};

function welcomeSuggestionsFor(agent: AgentSummary | null): readonly SuggestionRow[] {
  if (!agent || agent.isDefault) return DEFAULT_SUGGESTIONS;
  const role = agent.role?.trim();
  return role && Object.hasOwn(ROLE_SUGGESTIONS, role)
    ? ROLE_SUGGESTIONS[role as (typeof AGENT_ROLES)[number]]
    : FALLBACK_SUGGESTIONS;
}

function WelcomeState({ agent }: { agent: AgentSummary | null }) {
  const role = agent?.role?.trim();
  return (
    <div className="flex w-full flex-col gap-6 py-10 sm:py-12">
      <div className="flex flex-wrap items-center gap-4 sm:gap-5">
        {!agent || agent.isDefault ? (
          <>
            <img
              src="/brand/pace-chat-woodworker.svg"
              alt=""
              aria-hidden="true"
              width={916}
              height={637}
              className="h-auto w-24 shrink-0 object-contain"
            />
            <h2 className="min-w-0 flex-1 text-2xl font-medium tracking-display text-fg">
              今天想完成什么？
            </h2>
          </>
        ) : (
          <>
            <div className="flex shrink-0 rounded-full ring-1 ring-line">
              <AgentAvatar agent={agent} className="size-12" />
            </div>
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <h2 className="min-w-0 break-words text-2xl font-medium tracking-display text-fg">
                  {agent.name}
                </h2>
                {role && role !== agent.name.trim() ? (
                  <Badge variant="secondary">{role}</Badge>
                ) : null}
              </div>
              <p className="min-w-0 max-w-[65ch] break-words line-clamp-2 text-sm text-muted-foreground">
                {agent.description.trim() || '今天想交给我什么任务？'}
              </p>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

export function ChatTopBar({
  title,
  conversationId,
  deleting,
  agent,
  agentId,
  agentOptions,
  agentsTruncated,
  showAgentPicker,
  onSwitchAgent,
  historyVisible,
  historyPanelId,
  onToggleHistory,
  onOpenSearch,
  workspaceOpen,
  workspacePanelId,
  onToggleWorkspace,
  workspaceToggleRef,
  onRename,
  onFork,
  onDelete,
}: {
  title: string;
  conversationId: string | null;
  deleting: boolean;
  agent: AgentSummary | null;
  agentId?: string | null;
  agentOptions: Array<{ value: string; label: string; agent?: AgentSummary }>;
  agentsTruncated: boolean;
  showAgentPicker: boolean;
  onSwitchAgent: (id: string | null) => void;
  historyVisible: boolean;
  historyPanelId: string;
  onToggleHistory: () => void;
  onOpenSearch: (trigger: HTMLElement) => void;
  workspaceOpen: boolean;
  workspacePanelId: string;
  onToggleWorkspace: () => void;
  workspaceToggleRef: RefObject<HTMLButtonElement | null>;
  onRename: (trigger: HTMLElement) => void;
  onFork: () => void;
  onDelete: (trigger: HTMLElement) => void;
}) {
  const headerTriggerRef = useRef<HTMLButtonElement>(null);
  const me = useQuery(meQuery);
  const historyLabel = historyVisible ? '隐藏会话历史' : '显示会话历史';
  const workspaceLabel = workspaceOpen ? '隐藏会话成果' : '打开会话成果';

  return (
    <div className="flex h-14 shrink-0 items-center gap-2 px-6">
      <Button
        variant="muted"
        size="icon"
        aria-label={historyLabel}
        title={historyLabel}
        aria-expanded={historyVisible}
        aria-controls={historyPanelId}
        onClick={onToggleHistory}
        className="shrink-0"
      >
        <PanelLeftDashed />
      </Button>
      {historyVisible ? null : (
        <Button
          variant="muted"
          size="icon"
          aria-label="搜索会话"
          title="搜索会话"
          onClick={(e) => onOpenSearch(e.currentTarget)}
          className="shrink-0"
        >
          <Search />
        </Button>
      )}
      {showAgentPicker ? (
        <div className="min-w-0 shrink basis-44">
          <AgentPicker
            agent={agent?.isDefault ? null : agent}
            agentId={agentId ?? agent?.id ?? null}
            agentOptions={agentOptions}
            truncated={agentsTruncated}
            onSwitchAgent={onSwitchAgent}
            placeholder="通用助手"
            triggerAriaLabel={agent && !agent.isDefault ? `切换专家：${agent.name}` : '召唤专家'}
            disabled={agentOptions.length === 0}
          />
        </div>
      ) : null}
      <div className="flex min-w-0 flex-1 items-center gap-1">
        <h1
          title={title}
          className="min-w-0 truncate text-base font-medium tracking-heading text-fg"
        >
          {title}
        </h1>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                ref={headerTriggerRef}
                variant="muted"
                size="icon"
                aria-label="会话操作"
                title={conversationId ? '会话操作' : '先发送消息，保存会话后可操作'}
                disabled={!conversationId || deleting}
                className="shrink-0"
              >
                <EllipsisVertical className="size-4" />
              </Button>
            }
          />
          <DropdownMenuContent align="start" sideOffset={4} className="w-40">
            <DropdownMenuGroup>
              {can(me.data, 'conversations.update') ? (
                <DropdownMenuItem
                  disabled={deleting}
                  onSelect={() => headerTriggerRef.current && onRename(headerTriggerRef.current)}
                >
                  <Pencil /> 重命名
                </DropdownMenuItem>
              ) : null}
              {can(me.data, 'conversations.create') ? (
                <DropdownMenuItem disabled={deleting} onSelect={onFork}>
                  <GitBranch /> 分支会话
                </DropdownMenuItem>
              ) : null}
              {can(me.data, 'conversations.delete') ? (
                <DropdownMenuItem
                  variant="destructive"
                  disabled={deleting}
                  onSelect={() => headerTriggerRef.current && onDelete(headerTriggerRef.current)}
                >
                  <Trash2 /> 删除会话
                </DropdownMenuItem>
              ) : null}
            </DropdownMenuGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <Button
        ref={workspaceToggleRef}
        variant="muted"
        size="none"
        aria-label={workspaceLabel}
        title={workspaceLabel}
        aria-expanded={workspaceOpen}
        aria-controls={workspacePanelId}
        onClick={onToggleWorkspace}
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

export interface ChatColumnProps {
  header: ReactNode;
  agent: AgentSummary | null;
  agentId: string | null;
  conversationId: string | null;
  detail: ReturnType<typeof useConversation>;
  agentsError: unknown | null;
  onRetryAgents: () => void;
  historyReady: boolean;
  runApprovals: ReturnType<typeof useRunApprovals>;
  onRetryStream: () => void;
  reconcileRun: ReturnType<typeof useChatStream>['reconcileRun'];
  approving: string | null;
  denying: string | null;
  cancelling: boolean;
  approvalItems: ApprovalRequest[];
  questionsByToolUseId: ReadonlyMap<string, PublicRunQuestion>;
  questionsError: unknown | null;
  onRetryQuestions: () => void;
  liveRunId: string | null;
  onApprove: (item: ApprovalRequest) => void;
  onDeny: (item: ApprovalRequest) => void;
  onCancel: () => void;
  onBranchMessage: (conversationId: string, messageId: string) => void;
  onSelectOutput: (selection: OutputSelection) => void;
  branchingMessageId: string | null;
  onRegenerate: () => void;
  regenerating: boolean;
  onLoadOlder: () => void;
  hasOlder: boolean;
  loadingOlder: boolean;
  showWelcome: boolean;
  send: ReturnType<typeof useChatStream>['send'];
  composerRef: RefObject<HTMLTextAreaElement | null>;
}

export function ChatColumn(p: ChatColumnProps) {
  const items = useChatStore((s) => s.items);
  const phase = useChatStore((s) => s.phase);
  const lastRun = useChatStore((s) => s.lastRun);
  const lastRunId = useChatStore((s) => s.lastRunId);
  const setInput = useChatStore((s) => s.setInput);

  const sendRef = useRef(p.send);
  sendRef.current = p.send;
  const phaseKindRef = useRef(phase.kind);
  phaseKindRef.current = phase.kind;
  const openUiAction = useCallback((action: OpenUiAction) => {
    if (phaseKindRef.current !== 'idle') {
      toast.info('当前回复正在生成，请完成后再操作');
      return;
    }
    void sendRef.current(action.message, action);
  }, []);

  const openUiSnapshot = useMemo(
    () => ({
      ...(p.conversationId === null ? {} : { conversationId: p.conversationId }),
      onToolCall: (i: {
        conversationId: string;
        toolName: string;
        args: Record<string, unknown>;
        messageId: string;
        blockKey: string;
      }) =>
        api.callOpenUiTool(i.conversationId, i.toolName, {
          args: i.args,
          messageId: i.messageId,
          blockKey: i.blockKey,
        }),
      onSaveState: (i: {
        conversationId: string;
        messageId: string;
        blockKey: string;
        state: Record<string, unknown>;
      }) =>
        api.saveOpenUiState(i.conversationId, i.messageId, {
          blockKey: i.blockKey,
          state: i.state,
        }),
      onApprove: (i: { conversationId: string; approvalId: string }) =>
        api.approveOpenUiTool(i.conversationId, i.approvalId),
    }),
    [p.conversationId],
  );

  const pendingApprovals = useMemo(
    () => p.approvalItems.filter((item) => item.approvedAt === null && item.deniedAt === null),
    [p.approvalItems],
  );
  const approvals = useMemo(
    () => ({ pending: p.approving, denying: p.denying, onApprove: p.onApprove, onDeny: p.onDeny }),
    [p.approving, p.denying, p.onApprove, p.onDeny],
  );
  const historyMetrics = useMemo(() => {
    const map = new Map<string, RunMetrics>();
    for (const run of p.detail.data?.runMetrics ?? []) {
      if (run.status === 'queued' || run.status === 'running') continue;
      map.set(run.runId, {
        runId: run.runId,
        status: run.status,
        ...(run.turns === null ? {} : { turns: run.turns }),
        ...(run.durationMs === null ? {} : { durationMs: run.durationMs }),
        ...(run.tokens === null ? {} : { tokens: run.tokens }),
        ...(run.costUsd === null ? {} : { costUsd: run.costUsd }),
        ...(run.error === null ? {} : { error: run.error }),
        ...(run.endedAt === null ? {} : { endedAt: run.endedAt }),
      });
    }
    return map;
  }, [p.detail.data]);

  const outputs = useConversationOutputs(p.conversationId);
  const { outputsByRun, outputsByAnchor } = useMemo(() => {
    const byRun = new Map<string, OutputFile[]>();
    const byAnchor = new Map<string, OutputFile[]>();
    for (const file of outputs.data?.items ?? []) {
      const runList = byRun.get(file.runId);
      if (runList) runList.push(file);
      else byRun.set(file.runId, [file]);
      for (const anchor of new Set([file.userMessageId, file.afterMessageId])) {
        const list = byAnchor.get(anchor);
        if (list) list.push(file);
        else byAnchor.set(anchor, [file]);
      }
    }
    for (const files of byRun.values()) files.sort((a, b) => a.path.localeCompare(b.path));
    for (const files of byAnchor.values()) files.sort((a, b) => a.path.localeCompare(b.path));
    return { outputsByRun: byRun, outputsByAnchor: byAnchor };
  }, [outputs.data]);

  const canWelcome = p.showWelcome && (p.agentId === null || p.agent !== null);

  return (
    <Page className="h-full min-h-0 flex-1 gap-0 overflow-hidden bg-surface">
      <div className="flex min-h-0 flex-1 flex-col">
        {p.header}
        <MessagePane
          items={items}
          loading={p.detail.isPending && p.conversationId !== null && phase.kind === 'idle'}
          error={p.detail.isError ? p.detail.error : null}
          onRetry={() => void p.detail.refetch()}
          hasOlder={p.hasOlder}
          loadingOlder={p.loadingOlder}
          onLoadOlder={p.onLoadOlder}
          olderDisabled={p.detail.isFetching || phase.kind !== 'idle'}
          approvals={approvals}
          approvalItems={pendingApprovals}
          questionsByToolUseId={p.questionsByToolUseId}
          liveRunId={p.liveRunId}
          lastRun={lastRun}
          historyMetrics={historyMetrics}
          runFooter={
            phase.kind !== 'idle' ? (
              <RunFooter phase={phase} items={items} onRetry={p.onRetryStream} />
            ) : null
          }
          currentRunId={isActivePhase(phase) ? phase.runId : lastRunId}
          runOutputs={{
            byRun: outputsByRun,
            byAnchor: outputsByAnchor,
            hasNextPage: outputs.hasNextPage,
            loadingMore: outputs.isFetchingNextPage,
            onLoadMore: () => void outputs.fetchNextPage(),
          }}
          onSelectOutput={p.onSelectOutput}
          onBranchMessage={(messageId) => {
            if (p.conversationId) p.onBranchMessage(p.conversationId, messageId);
          }}
          branchingMessageId={p.branchingMessageId}
          onRegenerate={p.onRegenerate}
          regenerating={p.regenerating}
          running={phase.kind !== 'idle'}
          openUi={p.agent?.uiFormat === 'openui'}
          streaming={phase.kind !== 'idle'}
          onAction={openUiAction}
          openUiSnapshot={openUiSnapshot}
          welcome={canWelcome ? <WelcomeState agent={p.agent} /> : null}
        />
        <div aria-live="polite" role="status" className="sr-only">
          {phase.kind !== 'idle' ? runStatusText(phase, items) : ''}
        </div>
        {isActivePhase(phase) ? (
          <RunReconciliation phase={phase} reconcileRun={p.reconcileRun} />
        ) : null}
        {p.agentsError ? (
          <ErrorState
            error={p.agentsError}
            onRetry={p.onRetryAgents}
            title="专家列表刷新失败，保留当前会话"
          />
        ) : null}
        {p.runApprovals.isError ? (
          <ErrorState error={p.runApprovals.error} onRetry={() => void p.runApprovals.refetch()} />
        ) : null}
        {p.questionsError ? (
          <ErrorState
            title="提问状态没有加载出来"
            error={p.questionsError}
            onRetry={p.onRetryQuestions}
          />
        ) : null}
        {canWelcome ? (
          <div className="mx-auto flex w-full max-w-220 shrink-0 flex-wrap gap-2 px-6 pb-2">
            {welcomeSuggestionsFor(p.agent).map(([label, Icon, prompt]) => (
              <Button
                key={label}
                variant="outline"
                size="sm"
                type="button"
                onClick={() => {
                  setInput(prompt);
                  p.composerRef.current?.focus();
                }}
              >
                <Icon data-icon="inline-start" />
                {label}
              </Button>
            ))}
          </div>
        ) : null}
        <Composer
          agent={p.agent}
          enabled={p.agentId === null || p.agent !== null}
          send={p.send}
          textareaRef={p.composerRef}
          welcome={p.showWelcome}
          historyReady={p.historyReady}
          cancelling={p.cancelling}
          onCancel={p.onCancel}
        />
      </div>
    </Page>
  );
}
