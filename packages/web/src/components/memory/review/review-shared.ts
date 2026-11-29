import type {
  ConversationSummary,
  CreateMemoryReviewInput,
  MemoryReview,
  MemoryReviewEvidenceKind,
  MemoryReviewTarget,
} from '@agentport/shared';
import {
  INDEX_FILE_NAME,
  memoryFileNameSchema,
  memoryReviewHasChanges,
  slugSchema,
} from '@agentport/shared';
import { z } from 'zod';
import type { AgentSummary } from '../../../lib/api.js';

export const INSTRUCTION_MAX_CHARS = 4000;
export const MAX_SOURCES = 10;
export const NEW_MEMORY_CHOICE = '__new__';
export const NEW_RULE_CHOICE = '__new__';

export type TargetKind = MemoryReviewTarget['kind'];
export type MemoryReviewView = 'pending' | 'generating' | 'aborted' | 'done';

export const reviewViewOptions = [
  { value: 'all', label: '全部' },
  { value: 'pending', label: '待审核' },
  { value: 'generating', label: '生成中' },
  { value: 'aborted', label: '已中断' },
  { value: 'done', label: '已处理' },
] as const;

export const allTargetKindOptions = [
  { value: 'personal', label: '个人记忆' },
  { value: 'agent_memory', label: '专家记忆' },
  { value: 'agent_rule', label: '专家规则' },
] as const;

export const REVIEW_CODE_CLASS =
  'min-w-0 [&_code>span]:min-w-0 [&_code>span>span]:min-w-0 [&_code>span>span]:whitespace-pre-wrap [&_code>span>span]:break-words [&_code>span>span]:[overflow-wrap:anywhere]';

export const evidenceKindLabel: Record<MemoryReviewEvidenceKind, string> = {
  user_fact: '用户事实',
  confirmed_decision: '已确认决定',
  assistant_suggestion: '助手建议',
};

export interface SelectedSource {
  conversationId: string;
  title: string;
  agentId: string;
}

export const createMemoryReviewFormSchema = z
  .object({
    modelAgentId: z.string().min(1, '选择执行专家。'),
    targetKind: z.enum(['personal', 'agent_memory', 'agent_rule']),
    targetAgentId: z.string(),
    ruleChoice: z.string(),
    newRuleSlug: z.string(),
    memoryChoice: z.string(),
    newMemoryName: z.string(),
    sourceExpertId: z.string(),
    sources: z
      .array(z.object({ conversationId: z.string(), title: z.string(), agentId: z.string() }))
      .min(1, '至少选择一段来源会话。')
      .max(MAX_SOURCES, `最多选择 ${MAX_SOURCES} 段来源会话。`),
    instruction: z
      .string()
      .max(INSTRUCTION_MAX_CHARS, `最多 ${INSTRUCTION_MAX_CHARS} 个字符，请精简后再提交。`),
  })
  .superRefine((values, ctx) => {
    if (values.targetKind !== 'personal' && !values.targetAgentId) {
      ctx.addIssue({ code: 'custom', path: ['targetAgentId'], message: '选择目标专家。' });
    }
    if (values.targetKind === 'agent_rule') {
      const slug =
        values.ruleChoice === NEW_RULE_CHOICE ? values.newRuleSlug.trim() : values.ruleChoice;
      const err = !slug ? '选择已有规则或填写新规则 slug。' : slugFormatErrorOf(slug);
      if (err) ctx.addIssue({ code: 'custom', path: ['newRuleSlug'], message: err });
    }
    if (values.targetKind === 'agent_memory') {
      const name =
        values.memoryChoice === NEW_MEMORY_CHOICE ? values.newMemoryName : values.memoryChoice;
      const err =
        values.memoryChoice === NEW_MEMORY_CHOICE && values.newMemoryName.trim() === ''
          ? '填写新主题文件名。'
          : memoryFormatErrorOf(name);
      if (err) ctx.addIssue({ code: 'custom', path: ['newMemoryName'], message: err });
    }
  });

export type CreateMemoryReviewFormValues = z.infer<typeof createMemoryReviewFormSchema>;

export function createInitialReviewState(
  agents: AgentSummary[],
  defaultAgentId: string | null,
  seed: MemoryReview | null,
): CreateMemoryReviewFormValues {
  const enabled = agents.filter((agent) => agent.enabled);
  const fallbackId = (enabled.find((agent) => agent.id === defaultAgentId) ?? enabled[0])?.id ?? '';
  if (seed === null) {
    return {
      modelAgentId: fallbackId,
      targetKind: 'personal',
      targetAgentId: fallbackId,
      ruleChoice: NEW_RULE_CHOICE,
      newRuleSlug: '',
      memoryChoice: INDEX_FILE_NAME,
      newMemoryName: '',
      sourceExpertId: fallbackId,
      sources: [],
      instruction: '',
    };
  }
  const target = seed.target;
  const agentId = target.kind === 'personal' ? fallbackId : target.agentId;
  return {
    modelAgentId: seed.modelAgentId,
    targetKind: target.kind,
    targetAgentId: agentId,
    ruleChoice: target.kind === 'agent_rule' ? target.slug : NEW_RULE_CHOICE,
    newRuleSlug: '',
    memoryChoice: target.kind === 'agent_memory' ? target.name : INDEX_FILE_NAME,
    newMemoryName: '',
    sourceExpertId: agentId,
    sources: seed.sources.map((s) => ({
      conversationId: s.conversationId,
      title: s.title,
      agentId,
    })),
    instruction: '',
  };
}

export function buildReviewTarget(data: CreateMemoryReviewFormValues): MemoryReviewTarget {
  if (data.targetKind === 'personal') return { kind: 'personal' };
  if (data.targetKind === 'agent_memory') {
    const name =
      data.memoryChoice === NEW_MEMORY_CHOICE
        ? memoryFileNameOf(data.newMemoryName)
        : data.memoryChoice;
    return { kind: 'agent_memory', agentId: data.targetAgentId, name };
  }
  const slug = data.ruleChoice === NEW_RULE_CHOICE ? data.newRuleSlug.trim() : data.ruleChoice;
  return { kind: 'agent_rule', agentId: data.targetAgentId, slug };
}

export function buildCreateReviewInput(
  data: CreateMemoryReviewFormValues,
): CreateMemoryReviewInput {
  return {
    modelAgentId: data.modelAgentId,
    target: buildReviewTarget(data),
    sources: data.sources.map((s) => ({ conversationId: s.conversationId })),
    instruction: data.instruction,
  };
}

export function targetDisplay(
  target: MemoryReviewTarget,
  agents: AgentSummary[] | undefined,
): { label: string; detail: string | null; shared: boolean } {
  if (target.kind === 'personal') return { label: '个人记忆', detail: null, shared: false };
  const agentName = agents?.find((agent) => agent.id === target.agentId)?.name ?? target.agentId;
  if (target.kind === 'agent_memory') {
    return { label: '专家记忆', detail: `${agentName} / ${target.name}`, shared: true };
  }
  return { label: '专家规则', detail: `${agentName} / ${target.slug}`, shared: true };
}

function memoryFileNameOf(value: string): string {
  const trimmed = value.trim();
  return trimmed.endsWith('.md') ? trimmed : `${trimmed}.md`;
}

function memoryFormatErrorOf(value: string): string | null {
  if (value.trim() === '') return null;
  const parsed = memoryFileNameSchema.safeParse(memoryFileNameOf(value));
  return parsed.success ? null : (parsed.error.issues[0]?.message ?? '记忆文件名格式不正确');
}

function slugFormatErrorOf(value: string): string | null {
  if (value === '') return null;
  const parsed = slugSchema.safeParse(value);
  return parsed.success ? null : `规则 slug ${parsed.error.issues[0]?.message ?? '格式不正确'}。`;
}

export function reviewHasChanges(review: MemoryReview): boolean {
  return (
    review.proposal !== null &&
    memoryReviewHasChanges(review.target, review.before, review.proposal)
  );
}

export function reviewViewOf(review: MemoryReview): MemoryReviewView {
  if (review.status === 'queued' || review.status === 'running') return 'generating';
  if (review.status !== 'succeeded') return 'aborted';
  if (review.decision === 'pending' && reviewHasChanges(review)) return 'pending';
  return 'done';
}

export const reviewViewPriority: Record<MemoryReviewView, number> = {
  pending: 0,
  generating: 1,
  aborted: 2,
  done: 3,
};

export function formatTimeout(ms: number): string {
  return ms % 60_000 === 0 ? `${ms / 60_000} 分钟` : `${Math.round(ms / 1000)} 秒`;
}

export function decisionDisplay(
  review: MemoryReview,
  rolledBack: boolean,
): { label: string; tone: 'default' | 'success' | 'warn' | 'outline' } | null {
  if (review.status !== 'succeeded') return null;
  if (review.decision === 'pending') {
    return reviewHasChanges(review)
      ? { label: '待采用', tone: 'warn' }
      : { label: '无需变更', tone: 'default' };
  }
  if (review.decision === 'rejected') return { label: '已拒绝', tone: 'default' };
  return rolledBack ? { label: '已回滚', tone: 'outline' } : { label: '已采用', tone: 'success' };
}

function withFallbackOption(
  opts: { value: string; label: string }[],
  current: string,
): { value: string; label: string }[] {
  return opts.some((o) => o.value === current)
    ? opts
    : [{ value: current, label: current }, ...opts];
}

export function nextToggledSources(
  current: SelectedSource[],
  conversation: ConversationSummary,
): { next: SelectedSource[] } | { error: string } {
  if (current.some((s) => s.conversationId === conversation.id)) {
    return { next: current.filter((s) => s.conversationId !== conversation.id) };
  }
  if (current.length >= MAX_SOURCES) {
    return { error: `最多选择 ${MAX_SOURCES} 段来源会话。` };
  }
  return {
    next: [
      ...current,
      { conversationId: conversation.id, title: conversation.title, agentId: conversation.agentId },
    ],
  };
}

export function getTargetSubOptions(
  isRule: boolean,
  ruleSlugs: readonly string[],
  memoryNames: readonly string[],
  currentChoice: string,
) {
  const opts = isRule
    ? [
        ...ruleSlugs.map((s) => ({ value: s, label: s })),
        { value: NEW_RULE_CHOICE, label: '新规则…' },
      ]
    : [INDEX_FILE_NAME, ...memoryNames.filter((n) => n !== INDEX_FILE_NAME)]
        .map((n) => ({ value: n, label: n }))
        .concat({ value: NEW_MEMORY_CHOICE, label: '新主题…' });
  return withFallbackOption(opts, currentChoice);
}

export function getTargetSubError(
  v: CreateMemoryReviewFormValues,
  ruleMsg?: string,
  memoryMsg?: string,
): string | undefined {
  if (v.targetKind === 'agent_rule') {
    return (
      (v.ruleChoice === NEW_RULE_CHOICE ? slugFormatErrorOf(v.newRuleSlug.trim()) : null) ?? ruleMsg
    );
  }
  return (
    (v.memoryChoice === NEW_MEMORY_CHOICE ? memoryFormatErrorOf(v.newMemoryName) : null) ??
    memoryMsg
  );
}
