import type { AGENT_ROLES, AgentSummary } from '@agentport/shared';
import {
  BarChart3,
  Bug,
  Check,
  Code,
  FileText,
  Layers,
  type LucideIcon,
  MessageSquare,
  Pencil,
  Search,
  Sparkles,
  Wrench,
} from 'lucide-react';
import { AgentAvatar } from '../../components/agent/agent-avatar.js';
import { Badge } from '../../components/ui/badge.js';

interface WelcomeSuggestion {
  readonly label: string;
  readonly icon: LucideIcon;
  readonly prompt: string;
}

type SuggestionRow = readonly [string, LucideIcon, string];

const toSuggestions = (rows: readonly SuggestionRow[]): readonly WelcomeSuggestion[] =>
  rows.map(([label, icon, prompt]) => ({ label, icon, prompt }));

const defaultSuggestions = toSuggestions([
  ['梳理思路', MessageSquare, '帮我梳理一个想法，先通过提问了解我的目标，再整理出重点。'],
  ['制定计划', Check, '帮我把一个目标拆成可执行的步骤，先询问我需要完成什么。'],
  ['整理内容', Pencil, '帮我整理一段内容，先询问我需要整理的材料和期望的输出。'],
  ['分析问题', Wrench, '帮我分析一个问题，先了解背景、现象和已有尝试。'],
]);

const fallbackSuggestions = toSuggestions([
  ['交代新任务', MessageSquare, '我有一个新任务交给你，先问清楚目标、输入材料和交付要求再动手。'],
  ['分析问题', Search, '帮我排查一个遇到的问题，先了解背景、现象和约束条件。'],
  ['产出方案', Layers, '帮我起草一份可行方案，先确认目标场景、边界和重点关注项。'],
  ['整理材料', FileText, '帮我把零散材料整理成清晰结论，先询问我有哪些内容和期望格式。'],
]);

const roleSuggestions: Record<(typeof AGENT_ROLES)[number], readonly WelcomeSuggestion[]> = {
  通用助手: defaultSuggestions,
  前端工程师: toSuggestions([
    ['搭建页面', Layers, '帮我搭建一个前端页面或交互组件，先确认场景、布局结构和交互要求。'],
    ['排查界面', Bug, '帮我排查前端渲染、状态或样式问题，先了解报错信息、复现步骤和预期表现。'],
    ['梳理状态', Code, '帮我设计组件拆分与状态流转，先确认数据来源、交互路径和边界情况。'],
    ['优化体验', Sparkles, '帮我检查并优化页面性能、无障碍或交互细节，先说明当前页面和关注重点。'],
  ]),
  后端工程师: toSuggestions([
    ['设计接口', Code, '帮我设计后端接口或服务模块，先确认业务场景、入参出参和异常边界。'],
    ['排查故障', Bug, '帮我定位接口报错或服务异常，先了解日志现象、触发条件和相关代码。'],
    ['设计数据', Layers, '帮我设计数据模型与查询方案，先确认实体关系、读写场景和一致性要求。'],
    ['优化性能', Wrench, '帮我分析接口耗时或并发瓶颈，先了解现状指标、调用链路和约束条件。'],
  ]),
  测试工程师: toSuggestions([
    ['编写用例', Check, '帮我梳理并编写测试用例，先确认需求范围、核心流程和异常场景。'],
    ['定位缺陷', Bug, '帮我分析并复现一个缺陷，先了解环境信息、操作步骤和实际与预期差异。'],
    ['设计回归', Layers, '帮我规划本次改动的回归测试范围，先确认变更模块和风险点。'],
    ['整理报告', FileText, '帮我整理测试结论与缺陷清单，先询问需要汇总的测试结果和关注维度。'],
  ]),
  产品经理: toSuggestions([
    [
      '梳理需求',
      MessageSquare,
      '帮我梳理一个产品需求，先通过提问明确目标用户、使用场景和核心痛点。',
    ],
    ['撰写文档', FileText, '帮我起草产品需求说明或功能方案，先确认背景目标、范围和关键流程。'],
    ['拆解版本', Check, '帮我评估需求优先级并拆分阶段版本，先了解目标周期、资源和核心诉求。'],
    ['分析方案', Search, '帮我对比不同产品设计方案的利弊，先说明待决策的问题和约束条件。'],
  ]),
  数据分析师: toSuggestions([
    ['分析指标', BarChart3, '帮我拆解业务指标波动原因，先了解指标口径、时间范围和异常现象。'],
    ['设计口径', Layers, '帮我定义分析指标与统计口径，先确认分析目标、数据源和业务规则。'],
    ['提取洞察', Search, '帮我从现有数据中提炼关键结论，先询问我手头的数据内容和想回答的问题。'],
    ['整理汇报', FileText, '帮我把分析结果整理成数据汇报结构，先确认受众对象和核心结论。'],
  ]),
  'UI 设计师': toSuggestions([
    ['设计界面', Layers, '帮我构思界面布局与信息层级，先确认页面目标、主要内容和关键操作。'],
    ['走查体验', Search, '帮我做一次界面视觉与交互走查，先了解当前页面内容和发现的别扭之处。'],
    ['规范组件', Sparkles, '帮我梳理组件状态与样式规范，先确认组件用途、变体和交互场景。'],
    ['打磨文案', Pencil, '帮我优化界面标题、按钮、空态或错误提示文案，先告诉我想表达的场景。'],
  ]),
  内容运营专员: toSuggestions([
    ['撰写文案', Pencil, '帮我撰写一篇推广或产品内容文案，先确认发布渠道、目标读者和核心卖点。'],
    ['策划选题', Sparkles, '帮我策划一组内容选题与传播方向，先了解当前阶段目标和受众特点。'],
    ['改写润色', FileText, '帮我改写或润色已有文稿，先询问原文内容、目标语气和发布场景。'],
    ['复盘数据', BarChart3, '帮我分析内容表现并提出优化建议，先了解过往数据表现和预期目标。'],
  ]),
  'DevOps 工程师': toSuggestions([
    ['配置流水线', Wrench, '帮我设计或调整 CI/CD 构建发布流程，先确认代码栈、构建步骤和部署目标。'],
    ['排查构建', Bug, '帮我排查构建失败或部署流水线卡顿，先了解报错日志和最近变更。'],
    ['整理镜像', Layers, '帮我优化容器镜像构建与运行配置，先了解基础环境、体积或启动诉求。'],
    ['制定发布', Check, '帮我规划发布变更与回滚检查清单，先确认发布范围和环境依赖。'],
  ]),
  运维工程师: toSuggestions([
    ['排查告警', Bug, '帮我定位线上告警或服务异常，先了解告警现象、影响范围和最近变更。'],
    ['分析日志', Search, '帮我分析系统日志与报错线索，先询问日志片段、时间点和上下文。'],
    ['规划容量', BarChart3, '帮我评估系统资源水位与扩容方案，先了解当前负载特征和瓶颈点。'],
    ['梳理预案', FileText, '帮我编写故障应急或日常巡检预案，先确认覆盖的服务和关键风险。'],
  ]),
  项目管理员: toSuggestions([
    ['制定排期', Check, '帮我拆分项目里程碑与任务排期，先确认目标节点、参与角色和依赖关系。'],
    ['同步进展', FileText, '帮我整理项目周报或阶段进度同步，先询问当前进展、阻塞项和下周计划。'],
    ['识别风险', Search, '帮我梳理项目推进中的风险与卡点，先了解当前阶段目标和主要担忧。'],
    ['整理纪要', MessageSquare, '帮我把会议沟通内容整理成结论与待办，先询问原始记录和责任分工。'],
  ]),
  群聊答疑专员: toSuggestions([
    [
      '拟定回复',
      MessageSquare,
      '帮我起草清晰礼貌的群聊答疑回复，先了解对方提问内容和我想传达的结论。',
    ],
    ['提炼问题', Search, '帮我从一段群聊记录中提炼真实诉求与待办，先询问相关对话内容。'],
    ['整理问答', FileText, '帮我把高频疑问整理成常见问答条目，先确认覆盖主题和适用读者。'],
    ['梳理公告', Pencil, '帮我撰写面向群成员的通知或说明，先确认发布目的、重点事项和时间节点。'],
  ]),
  数字分身: toSuggestions([
    ['起草回复', MessageSquare, '帮我按我的表达习惯起草一段消息或邮件回复，先了解沟通对象和背景。'],
    ['整理想法', Pencil, '帮我把零碎想法整理成条理清晰的表达，先听我说说原始要点。'],
    ['梳理日程', Check, '帮我盘点当前待办并排定处理优先级，先询问今天需要处理哪些事。'],
    ['提炼纪要', FileText, '帮我汇总一段资料或沟通中的重点与后续动作，先确认输入内容和关注方向。'],
  ]),
};

export function welcomeSuggestionsFor(agent: AgentSummary | null): readonly WelcomeSuggestion[] {
  if (!agent || agent.isDefault) return defaultSuggestions;
  const role = agent.role?.trim();
  if (role && Object.hasOwn(roleSuggestions, role)) {
    return roleSuggestions[role as (typeof AGENT_ROLES)[number]];
  }
  return fallbackSuggestions;
}

export function WelcomeState({ agent }: { agent: AgentSummary | null }) {
  if (!agent || agent.isDefault) {
    return (
      <div className="flex w-full flex-col gap-6 py-10 sm:py-12">
        <div className="flex flex-wrap items-center gap-4 sm:gap-5">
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
        </div>
      </div>
    );
  }

  const role = agent.role?.trim();
  return (
    <div className="flex w-full flex-col gap-6 py-10 sm:py-12">
      <div className="flex flex-wrap items-center gap-4 sm:gap-5">
        <div className="flex shrink-0 rounded-full ring-1 ring-line">
          <AgentAvatar agent={agent} className="size-12" />
        </div>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h2 className="min-w-0 break-words text-2xl font-medium tracking-display text-fg">
              {agent.name}
            </h2>
            {role && role !== agent.name.trim() ? <Badge variant="secondary">{role}</Badge> : null}
          </div>
          <p className="min-w-0 max-w-[65ch] break-words line-clamp-2 text-sm text-muted-foreground">
            {agent.description.trim() || '今天想交给我什么任务？'}
          </p>
        </div>
      </div>
    </div>
  );
}
