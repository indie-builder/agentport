import { z } from 'zod';
import * as h from './schema-helpers.js';

const { runStatusSchema } = h;

const { strictObj: so, obj: o, str: s, bool: b, int: i, reqStr: rs, nullStr: ns } = h;
const { arr: a, en, lit, nonNegInt: nn, strList: sl, sf, nsf, intf } = h;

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

/** 官方启动只读 MEMORY.md 的前 200 行或 25KB，先到者为准；超限拒绝而非截断。 */
export const AGENT_MEMORY_MAX_LINES = 200;
export const AGENT_MEMORY_MAX_BYTES = 25 * 1024;
export const MEMORY_FILE_MAX_BYTES = 200_000;
export const MEMORY_FILE_TOO_LARGE_MESSAGE = `记忆文件不能超过 ${MEMORY_FILE_MAX_BYTES} 字节`;
export const MEMORY_TOPIC_STALE_DAYS = 60;

export const memoryPolicySchema = so({
  enabled: b.default(true),
  writeMode: en(['native_auto', 'proposal_only']).default('native_auto'),
  injectPersonalMemory: b.default(true),
  injectRules: b.default(true),
  topicLimit: i.min(3).max(48).default(20),
});
export type MemoryPolicy = z.infer<typeof memoryPolicySchema>;
export const DEFAULT_MEMORY_POLICY: MemoryPolicy = memoryPolicySchema.parse({});
export const memoryWritable = (policy: MemoryPolicy) =>
  policy.enabled && policy.writeMode === 'native_auto';
export const resolveMemoryPolicy = (value: unknown): MemoryPolicy => {
  const parsed = memoryPolicySchema.safeParse(value ?? {});
  return parsed.success ? parsed.data : { ...DEFAULT_MEMORY_POLICY };
};

/** 9000 Unicode 码点上限：官方 UserPromptSubmit additionalContext 上限 10,000 字符。 */
export const PERSONAL_MEMORY_MAX_CHARS = 9000;
export const PERSONAL_MEMORY_MAX_BYTES = 36 * 1024;
export const PERSONAL_MEMORY_FILENAME = 'CLAUDE.md';

export const memoryReviewTargetSchema = z.discriminatedUnion('kind', [
  so({ kind: lit('personal') }),
  so({ kind: lit('agent_memory'), agentId: rs, name: memoryFileNameSchema }),
  so({ kind: lit('agent_rule'), agentId: rs, slug: h.slugSchema }),
]);
export type MemoryReviewTarget = z.infer<typeof memoryReviewTargetSchema>;
export const memoryIndexSnapshotSchema = so({ content: ns });
export const memoryContentSnapshotSchema = so({
  ...nsf('content globs'),
  index: memoryIndexSnapshotSchema.nullable(),
});
export type MemoryContentSnapshot = z.infer<typeof memoryContentSnapshotSchema>;
export const memoryReviewSourceSchema = so({
  conversationId: rs,
  fromMessageId: rs.optional(),
  throughMessageId: rs.optional(),
});
export type MemoryReviewSource = z.infer<typeof memoryReviewSourceSchema>;
export const createMemoryReviewInputSchema = so({
  modelAgentId: rs,
  target: memoryReviewTargetSchema,
  sources: a(memoryReviewSourceSchema).min(1).max(10),
  instruction: s.max(4000).default(''),
});
export type CreateMemoryReviewInput = z.infer<typeof createMemoryReviewInputSchema>;
export const memoryReviewEvidenceKindSchema = en([
  'user_fact',
  'confirmed_decision',
  'assistant_suggestion',
]);
export type MemoryReviewEvidenceKind = z.infer<typeof memoryReviewEvidenceKindSchema>;
export const memoryReviewEvidenceSchema = so({
  messageId: rs,
  quote: rs,
  kind: memoryReviewEvidenceKindSchema,
});
export type MemoryReviewEvidence = z.infer<typeof memoryReviewEvidenceSchema>;
export const memoryReviewProposalSchema = so({
  summary: rs,
  proposedContent: ns,
  evidence: a(memoryReviewEvidenceSchema),
});
export type MemoryReviewProposal = z.infer<typeof memoryReviewProposalSchema>;

export const INDEX_FILE_NAME = 'MEMORY.md';
export const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const memoryIndexLinksFile = (indexContent: string, name: string) =>
  new RegExp(
    `(?<!!)\\[[^\\]\\n]*\\]\\(\\s*(?:\\./)?${escapeRegExp(name)}(?:\\s+(?:"[^"\\n]*"|'[^'\\n]*'|\\([^)\\n]*\\)))?\\s*\\)`,
  ).test(indexContent);

export function memoryIndexContentAfter(
  name: string,
  content: string | null,
  indexContent: string | null,
) {
  if (
    content === null ||
    name === INDEX_FILE_NAME ||
    memoryIndexLinksFile(indexContent ?? '', name)
  )
    return indexContent;
  const index = indexContent ?? '';
  return `${index}${index === '' || index.endsWith('\n') ? '' : '\n'}- [${name}](${name})\n`;
}

export const memoryReviewAfter = (
  target: MemoryReviewTarget,
  before: MemoryContentSnapshot,
  proposedContent: string | null,
): MemoryContentSnapshot =>
  proposedContent === null
    ? before
    : {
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

export function memoryReviewHasChanges(
  target: MemoryReviewTarget,
  before: MemoryContentSnapshot,
  proposal: MemoryReviewProposal,
) {
  if (proposal.proposedContent === null) return false;
  const after = memoryReviewAfter(target, before, proposal.proposedContent);
  return (
    after.content !== before.content ||
    after.globs !== before.globs ||
    before.index?.content !== after.index?.content
  );
}

export const countMemoryLines = (content: string) =>
  content === '' ? 0 : (content.endsWith('\n') ? content.slice(0, -1) : content).split('\n').length;

export function validateMemoryContent(name: string, content: string) {
  const bytes = h.utf8Bytes(content);
  if (bytes > MEMORY_FILE_MAX_BYTES)
    return `记忆文件不能超过 ${MEMORY_FILE_MAX_BYTES} 字节（UTF-8）`;
  if (name !== INDEX_FILE_NAME) return null;
  if (bytes > AGENT_MEMORY_MAX_BYTES)
    return `MEMORY.md 不能超过 ${AGENT_MEMORY_MAX_BYTES} 字节（UTF-8）；请把详细内容移到主题文件`;
  return countMemoryLines(content) > AGENT_MEMORY_MAX_LINES
    ? `MEMORY.md 不能超过 ${AGENT_MEMORY_MAX_LINES} 行；请把详细内容移到主题文件`
    : null;
}

export const memoryReviewDecisionValueSchema = en(['pending', 'applied', 'rejected']);
export type MemoryReviewDecision = z.infer<typeof memoryReviewDecisionValueSchema>;
export const memoryChangeStateSchema = lit('applied');
export const memoryReviewSchema = o({
  ...sf('runId modelAgentId createdAt'),
  ...nsf('appliedChangeId costUsd error'),
  target: memoryReviewTargetSchema,
  status: runStatusSchema,
  decision: memoryReviewDecisionValueSchema,
  sources: a(o({ ...sf('conversationId title'), messageCount: nn })),
  before: memoryContentSnapshotSchema,
  proposal: memoryReviewProposalSchema.nullable(),
});
export type MemoryReview = z.infer<typeof memoryReviewSchema>;
export const personalMemorySchema = o({ content: s, revision: nn, updatedAt: ns });
export type PersonalMemory = z.infer<typeof personalMemorySchema>;
export const writePersonalMemoryInputSchema = so({ content: s, expectedRevision: nn });
export type WritePersonalMemoryInput = z.infer<typeof writePersonalMemoryInputSchema>;
export const memoryChangeSchema = o({
  id: s,
  target: memoryReviewTargetSchema,
  before: memoryContentSnapshotSchema,
  after: memoryContentSnapshotSchema,
  ...nsf('sourceReviewRunId reversesChangeId'),
  state: memoryChangeStateSchema,
  createdAt: s,
});
export type MemoryChange = z.infer<typeof memoryChangeSchema>;
export const memoryHealthSchema = so({
  ...sf('code title detail'),
  level: en(['ok', 'warn', 'danger']),
});
export type MemoryHealth = z.infer<typeof memoryHealthSchema>;

export const agentMemoryOverviewSchema = so({
  policy: memoryPolicySchema,
  index: so({ present: b, ...intf('lines bytes maxLines maxBytes') }),
  topics: so({ ...intf('count bytes'), unlinked: sl, stale: sl }),
  rules: so(intf('count bytes')),
  personal: so(intf('chars maxChars')),
  unaccounted: so({ count: i, names: sl }),
  health: a(memoryHealthSchema),
  recentChanges: a(so(sf('name createdAt summary'))),
  changesTotal: i,
});
export type AgentMemoryOverview = z.infer<typeof agentMemoryOverviewSchema>;

export const agentMemoryAssemblySchema = so({
  blocks: a(
    so({
      kind: en(['personal', 'index', 'rule', 'topic']),
      ...sf('name path'),
      chars: i,
      lines: i.nullable(),
      trigger: en(['every-run', 'on-demand', 'skipped']),
      ...nsf('reason globs'),
    }),
  ),
  totals: so(intf('personalChars indexBytes rulesBytes topicBytes')),
  notes: sl,
});
export type AgentMemoryAssembly = z.infer<typeof agentMemoryAssemblySchema>;
