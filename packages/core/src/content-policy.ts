import {
  type ContentPolicy,
  type ContentPolicyDirection,
  escapeRegExp,
  SECRET_PATTERNS,
} from '@agentport/shared';
import { canonicalJson, sha256Hex } from './mcp-json.js';

type ContentPolicyRule = Pick<
  ContentPolicy,
  | 'id'
  | 'name'
  | 'version'
  | 'direction'
  | 'action'
  | 'matchType'
  | 'pattern'
  | 'caseSensitive'
  | 'agentId'
  | 'priority'
  | 'enabled'
>;
export type ContentPolicyDecision = {
  action: 'allow' | 'redact' | 'block' | 'require_approval';
  text: string;
  policy: ContentPolicyRule | null;
  matchDigest: string | null;
  snippet: string;
};
type Span = { start: number; end: number; replacement: string; priority: number };

export const ACTION_RANK = { allow: 0, redact: 1, require_approval: 2, block: 3 } as const;
export const CONTENT_BLOCKED_MESSAGE = '内容命中安全策略，已阻止外发';
const SNIPPET_LENGTH = 160;
const SECRET_RULES = [
  { pattern: SECRET_PATTERNS.bearer, replacement: 'Bearer ***', priority: 0 },
  ...SECRET_PATTERNS.providerKeys.map((pattern) => ({
    pattern,
    replacement: '[REDACTED]',
    priority: 1,
  })),
];
const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+(@[A-Za-z0-9.-]+\.[A-Za-z]{2,})?/g;
const PII_PATTERNS = [
  /(?<!\d)1[3-9]\d{9}(?!\d)/g,
  /(?<!\d)\d{17}[\dXx](?!\d)/g,
  /(?<!\d)\d{16,19}(?!\d)/g,
];

function patternSpans(pattern: RegExp, text: string, replacement: string, priority = 1): Span[] {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  return [...text.matchAll(new RegExp(pattern.source, flags))].flatMap((m) =>
    m[0].length === 0 || m.index === undefined
      ? []
      : [{ start: m.index, end: m.index + m[0].length, replacement, priority }],
  );
}

function policySpans(policy: ContentPolicyRule, text: string): Span[] {
  const flags = policy.caseSensitive ? 'g' : 'gi';
  if (policy.matchType === 'keyword')
    return policy.pattern.length === 0
      ? []
      : patternSpans(new RegExp(escapeRegExp(policy.pattern), flags), text, '[REDACTED]');
  if (policy.matchType === 'regex')
    return patternSpans(new RegExp(policy.pattern, flags), text, '[REDACTED]');
  if (policy.matchType === 'secret')
    return SECRET_RULES.flatMap((r) => patternSpans(r.pattern, text, r.replacement, r.priority));
  const spans = PII_PATTERNS.flatMap((p) => patternSpans(p, text, '[REDACTED]'));
  for (const m of text.matchAll(EMAIL_PATTERN))
    if (m[1] !== undefined)
      spans.push({
        start: m.index,
        end: m.index + m[0].length,
        replacement: '[REDACTED]',
        priority: 1,
      });
  return spans;
}

function applySpans(text: string, spans: Span[]) {
  const merged: Span[] = [];
  for (const span of [...spans].sort((a, b) => a.start - b.start || b.end - a.end)) {
    const last = merged.at(-1);
    if (last !== undefined && span.start < last.end) {
      last.end = Math.max(last.end, span.end);
      if (span.priority >= last.priority)
        [last.replacement, last.priority] = [span.replacement, span.priority];
    } else merged.push({ ...span });
  }
  let lastEnd = 0;
  return (
    merged
      .map(({ start, end, replacement }) => {
        const part = text.slice(lastEnd, start) + replacement;
        lastEnd = end;
        return part;
      })
      .join('') + text.slice(lastEnd)
  );
}

export function evaluateContentPolicy(input: {
  text: string;
  policies: ContentPolicyRule[];
  direction?: ContentPolicyDirection;
  agentId?: string | null;
}): ContentPolicyDecision {
  const matches = input.policies.flatMap((policy) => {
    if (
      !policy.enabled ||
      (input.direction !== undefined && policy.direction !== input.direction) ||
      (policy.agentId !== null && policy.agentId !== input.agentId)
    )
      return [];
    const spans = policySpans(policy, input.text);
    return spans.length === 0 ? [] : [{ policy, spans }];
  });
  if (matches.length === 0)
    return {
      action: 'allow',
      text: input.text,
      policy: null,
      matchDigest: null,
      snippet: input.text.slice(0, SNIPPET_LENGTH),
    };
  const strongest = matches.reduce((best, cur) =>
    ACTION_RANK[cur.policy.action] > ACTION_RANK[best.policy.action] ? cur : best,
  );
  const allSpans = matches.flatMap((m) => m.spans);
  const redacted = applySpans(input.text, allSpans);
  const text =
    strongest.policy.action === 'require_approval'
      ? applySpans(
          input.text,
          matches.flatMap((m) => (m.policy.action === 'redact' ? m.spans : [])),
        )
      : redacted;
  const matched = allSpans.map((span) => input.text.slice(span.start, span.end)).sort();
  return {
    action: strongest.policy.action,
    text,
    policy: strongest.policy,
    matchDigest: sha256Hex(matched.join('\n')).slice(0, 32),
    snippet: redacted.slice(0, SNIPPET_LENGTH),
  };
}

export type ApprovalMode = 'allow' | 'ask' | 'deny';
export interface ApprovalRuleSelector {
  id: string;
  version: number;
  approvalMode: ApprovalMode;
  agentId: string | null;
  serverId: string | null;
  toolId: string | null;
  role: string | null;
  httpMethod: string | null;
  pathTemplate: string | null;
  enabled: boolean;
}
export interface ApprovalContext {
  agentId: string | null;
  serverId: string;
  toolId: string;
  method: string;
  pathTemplate: string;
  baseUrl: string;
  paramsIn: string;
  roles: readonly string[];
}
export interface ApprovalDecision {
  effectiveMode: ApprovalMode;
  baseline: ApprovalMode;
  matchedRules: Array<{ id: string; version: number; approvalMode: ApprovalMode }>;
  decisionHash: string;
}

const APPROVAL_RANK: Record<ApprovalMode, number> = { allow: 0, ask: 1, deny: 2 };
const matchesApprovalRule = (r: ApprovalRuleSelector, ctx: ApprovalContext) =>
  r.enabled &&
  (r.agentId === null || r.agentId === ctx.agentId) &&
  (r.serverId === null || r.serverId === ctx.serverId) &&
  (r.toolId === null || r.toolId === ctx.toolId) &&
  (r.role === null || ctx.roles.includes(r.role)) &&
  (r.httpMethod === null || r.httpMethod === ctx.method) &&
  (r.pathTemplate === null || r.pathTemplate === ctx.pathTemplate);

export function evaluateToolApproval(
  baseline: ApprovalMode,
  rules: readonly ApprovalRuleSelector[],
  ctx: ApprovalContext,
): ApprovalDecision {
  const matchedRules = rules
    .filter((r) => matchesApprovalRule(r, ctx))
    .map(({ id, version, approvalMode }) => ({ id, version, approvalMode }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  let effectiveMode = baseline;
  for (const r of matchedRules)
    if (APPROVAL_RANK[r.approvalMode] > APPROVAL_RANK[effectiveMode])
      effectiveMode = r.approvalMode;
  const decisionHash = sha256Hex(
    canonicalJson({
      v: 1,
      serverId: ctx.serverId,
      toolId: ctx.toolId,
      method: ctx.method,
      pathTemplate: ctx.pathTemplate,
      baseUrl: ctx.baseUrl,
      paramsIn: ctx.paramsIn,
      agentId: ctx.agentId,
      roles: [...ctx.roles].sort(),
      baseline,
      effectiveMode,
      matched: matchedRules,
    }),
  );
  return { effectiveMode, baseline, matchedRules, decisionHash };
}
