import { runStatusSchema, slugSchema } from './base.js';
import { arr, cursorQuerySchema, du, E, type Inf, lit, obj, s, T, TS, utf8Bytes } from './z.js';

export const memoryFileNamePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}\.md$/;
export const MEMORY_FILE_NAME_INVALID_MESSAGE = '记忆文件名非法：只允许 <name>.md';
export const MEMORY_REVIEW_NOT_FOUND_MESSAGE = '记忆审核不存在，可能已被清理';
export const MEMORY_REVIEW_REJECTED_MESSAGE = '该审核已被拒绝，不能采纳';
export const MEMORY_VERSION_NOT_FOUND_MESSAGE = '记忆版本不存在，可能已被清理';
export const PERSONAL_MEMORY_STALE_MESSAGE = '个人记忆已被其他编辑更新，请刷新后重试';
export const MEMORY_ROLLBACK_STALE_MESSAGE = '目标内容已变化，无法回滚';
export const memoryFileNameSchema = s.regex(
  memoryFileNamePattern,
  MEMORY_FILE_NAME_INVALID_MESSAGE,
);
export const AGENT_MEMORY_MAX_LINES = 200;
export const AGENT_MEMORY_MAX_BYTES = 25 * 1024;
export const MEMORY_FILE_MAX_BYTES = 200_000;
export const MEMORY_FILE_TOO_LARGE_MESSAGE = `记忆文件不能超过 ${MEMORY_FILE_MAX_BYTES} 字节`;
export const MEMORY_TOPIC_STALE_DAYS = 60;
export const PERSONAL_MEMORY_MAX_CHARS = 9000;
export const PERSONAL_MEMORY_MAX_BYTES = 36 * 1024;
export const PERSONAL_MEMORY_FILENAME = 'CLAUDE.md';
export const INDEX_FILE_NAME = 'MEMORY.md';

export const memoryPolicySchema = TS(
  'enabled:b1,injectPersonalMemory:b1,injectRules:b1,writeMode:e=native_auto:native_auto|proposal_only,topicLimit:id:3..48=20',
);
export type MemoryPolicy = Inf<typeof memoryPolicySchema>;
export const DEFAULT_MEMORY_POLICY: MemoryPolicy = memoryPolicySchema.parse({});
export const memoryWritable = (p: MemoryPolicy): boolean =>
  p.enabled && p.writeMode === 'native_auto';
export const resolveMemoryPolicy = (value: unknown): MemoryPolicy => {
  const parsed = memoryPolicySchema.safeParse(value ?? {});
  return parsed.success ? parsed.data : { ...DEFAULT_MEMORY_POLICY };
};

export const memoryReviewTargetSchema = du('kind', [
  TS('kind:l:personal'),
  TS('kind:l:agent_memory,agentId:ne', { name: memoryFileNameSchema }),
  TS('kind:l:agent_rule,agentId:ne', { slug: slugSchema }),
]);
export type MemoryReviewTarget = Inf<typeof memoryReviewTargetSchema>;
export const memoryContentSnapshotSchema = TS('content:sn,globs:sn', {
  index: TS('content:sn').nullable(),
});
export type MemoryContentSnapshot = Inf<typeof memoryContentSnapshotSchema>;
const memoryReviewSourceSchema = TS('conversationId:ne,fromMessageId:neo,throughMessageId:neo');
export type MemoryReviewSource = Inf<typeof memoryReviewSourceSchema>;
export const createMemoryReviewInputSchema = TS('modelAgentId:ne,instruction:d:4000', {
  target: memoryReviewTargetSchema,
  sources: arr(memoryReviewSourceSchema).min(1).max(10),
});
export type CreateMemoryReviewInput = Inf<typeof createMemoryReviewInputSchema>;
const evidenceKindSchema = E('user_fact,confirmed_decision,assistant_suggestion');
export type MemoryReviewEvidenceKind = Inf<typeof evidenceKindSchema>;
const evidenceSchema = TS(
  'messageId:ne,quote:ne,kind:e:user_fact|confirmed_decision|assistant_suggestion',
);
export type MemoryReviewEvidence = Inf<typeof evidenceSchema>;
export const memoryReviewProposalSchema = TS('summary:ne,proposedContent:sn', {
  evidence: arr(evidenceSchema),
});
export type MemoryReviewProposal = Inf<typeof memoryReviewProposalSchema>;

export const escapeRegExp = (v: string): string => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const memoryIndexLinksFile = (indexContent: string, name: string): boolean =>
  new RegExp(
    `(?<!!)\\[[^\\]\\n]*\\]\\(\\s*(?:\\./)?${escapeRegExp(name)}(?:\\s+(?:"[^"\\n]*"|'[^'\\n]*'|\\([^)\\n]*\\)))?\\s*\\)`,
  ).test(indexContent);
export function memoryIndexContentAfter(
  name: string,
  content: string | null,
  indexContent: string | null,
): string | null {
  if (
    content === null ||
    name === INDEX_FILE_NAME ||
    memoryIndexLinksFile(indexContent ?? '', name)
  )
    return indexContent;
  const idx = indexContent ?? '';
  return `${idx}${idx === '' || idx.endsWith('\n') ? '' : '\n'}- [${name}](${name})\n`;
}
export function memoryReviewAfter(
  target: MemoryReviewTarget,
  before: MemoryContentSnapshot,
  proposedContent: string | null,
): MemoryContentSnapshot {
  if (proposedContent === null) return before;
  return {
    content: proposedContent,
    globs: before.globs,
    index:
      target.kind === 'agent_memory' && target.name !== INDEX_FILE_NAME
        ? {
            content: memoryIndexContentAfter(
              target.name,
              proposedContent,
              before.index?.content ?? null,
            ),
          }
        : before.index,
  };
}
export function memoryReviewHasChanges(
  target: MemoryReviewTarget,
  before: MemoryContentSnapshot,
  proposal: MemoryReviewProposal,
): boolean {
  if (proposal.proposedContent === null) return false;
  const after = memoryReviewAfter(target, before, proposal.proposedContent);
  return (
    after.content !== before.content ||
    after.globs !== before.globs ||
    (before.index === null || after.index === null
      ? before.index !== after.index
      : before.index.content !== after.index.content)
  );
}
export const countMemoryLines = (c: string): number =>
  c === '' ? 0 : (c.endsWith('\n') ? c.slice(0, -1) : c).split('\n').length;
export function validateMemoryContent(name: string, content: string): string | null {
  const bytes = utf8Bytes(content);
  if (bytes > MEMORY_FILE_MAX_BYTES)
    return `记忆文件不能超过 ${MEMORY_FILE_MAX_BYTES} 字节（UTF-8）`;
  if (name !== INDEX_FILE_NAME) return null;
  if (bytes > AGENT_MEMORY_MAX_BYTES)
    return `MEMORY.md 不能超过 ${AGENT_MEMORY_MAX_BYTES} 字节（UTF-8）；请把详细内容移到主题文件`;
  return countMemoryLines(content) > AGENT_MEMORY_MAX_LINES
    ? `MEMORY.md 不能超过 ${AGENT_MEMORY_MAX_LINES} 行；请把详细内容移到主题文件`
    : null;
}

export const memoryReviewDecisionValueSchema = E('pending,applied,rejected');
export type MemoryReviewDecision = Inf<typeof memoryReviewDecisionValueSchema>;
export const memoryChangeStateSchema = lit('applied');
export const memoryReviewSchema = T(
  'runId,modelAgentId,createdAt,appliedChangeId:sn,costUsd:sn,error:sn,decision:e:pending|applied|rejected',
  {
    target: memoryReviewTargetSchema,
    status: runStatusSchema,
    sources: arr(T('conversationId,title,messageCount:ni')),
    before: memoryContentSnapshotSchema,
    proposal: memoryReviewProposalSchema.nullable(),
  },
);
export type MemoryReview = Inf<typeof memoryReviewSchema>;
export const personalMemorySchema = T('content,revision:ni,updatedAt:sn');
export type PersonalMemory = Inf<typeof personalMemorySchema>;
export const writePersonalMemoryInputSchema = TS('content,expectedRevision:ni');
export type WritePersonalMemoryInput = Inf<typeof writePersonalMemoryInputSchema>;
export const memoryChangeSchema = T(
  'id,createdAt,sourceReviewRunId:sn,reversesChangeId:sn,state:l:applied',
  {
    target: memoryReviewTargetSchema,
    before: memoryContentSnapshotSchema,
    after: memoryContentSnapshotSchema,
  },
);
export type MemoryChange = Inf<typeof memoryChangeSchema>;

const memoryHealthSchema = TS('code,title,detail,level:e:ok|warn|danger');
export type MemoryHealth = Inf<typeof memoryHealthSchema>;
export const agentMemoryOverviewSchema = TS('changesTotal:i', {
  policy: memoryPolicySchema,
  index: TS('present:b,lines:i,bytes:i,maxLines:i,maxBytes:i'),
  topics: TS('count:i,bytes:i,unlinked:sa,stale:sa'),
  rules: TS('count:i,bytes:i'),
  personal: TS('chars:i,maxChars:i'),
  unaccounted: TS('count:i,names:sa'),
  health: arr(memoryHealthSchema),
  recentChanges: arr(TS('name,createdAt,summary')),
});
export type AgentMemoryOverview = Inf<typeof agentMemoryOverviewSchema>;
export const agentMemoryAssemblySchema = TS('notes:sa', {
  blocks: arr(
    TS(
      'name,path,chars:i,lines:in,reason:sn,globs:sn,kind:e:personal|index|rule|topic,trigger:e:every-run|on-demand|skipped',
    ),
  ),
  totals: TS('personalChars:i,indexBytes:i,rulesBytes:i,topicBytes:i'),
});
export type AgentMemoryAssembly = Inf<typeof agentMemoryAssemblySchema>;

const searchItemSchema = T(
  'id,title,subtitle:s0,updatedAt:so,conversationId:so,agentId:so,runId:so,path:so,kind:e:agent|conversation|knowledge|server|skill|plugin|output',
);
export type SearchItem = Inf<typeof searchItemSchema>;
export const searchQuerySchema = T('q:tne:128,limit:ci:1..20=5');
export type SearchQuery = Inf<typeof searchQuerySchema>;
export const searchResponseSchema = obj({ items: arr(searchItemSchema) });
export type SearchResponse = Inf<typeof searchResponseSchema>;

export const notificationKindSchema = E(
  'approval,question,run_failed,schedule_failed,budget_alert,ops_alert,policy_approval,policy_violation',
);
export type NotificationKind = Inf<typeof notificationKindSchema>;
const notificationSchema = T(
  'id,title,body,link,readAt:ison,createdAt:iso,kind:e:approval|question|run_failed|schedule_failed|budget_alert|ops_alert|policy_approval|policy_violation',
);
export type Notification = Inf<typeof notificationSchema>;
export const notificationListQuerySchema = cursorQuerySchema({ default: 30 }).extend({
  unreadOnly: E('true,false')
    .default('false')
    .transform((v) => v === 'true'),
});
export const notificationListSchema = T('nextCursor:sn,unreadCount:ni', {
  items: arr(notificationSchema),
});
export type NotificationList = Inf<typeof notificationListSchema>;
export const notificationUnreadCountSchema = T('unreadCount:ni');
export type NotificationUnreadCount = Inf<typeof notificationUnreadCountSchema>;
