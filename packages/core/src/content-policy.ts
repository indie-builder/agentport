import {
  type ContentPolicy,
  type ContentPolicyDirection,
  escapeRegExp,
  SECRET_PATTERNS,
} from '@agentport/shared';
import { sha256Hex } from './hash.js';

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

interface Span {
  start: number;
  end: number;
  replacement: string;
  priority: number;
}

export const ACTION_RANK = { allow: 0, redact: 1, require_approval: 2, block: 3 } as const;
export const CONTENT_BLOCKED_MESSAGE = '内容命中安全策略，已阻止外发';
const SNIPPET_LENGTH = 160;

const SECRET_RULES: ReadonlyArray<{ pattern: RegExp; replacement: string; priority: number }> = [
  { pattern: SECRET_PATTERNS.bearer, replacement: 'Bearer ***', priority: 0 },
  ...SECRET_PATTERNS.providerKeys.map((pattern) => ({
    pattern,
    replacement: '[REDACTED]',
    priority: 1,
  })),
];
const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+(@[A-Za-z0-9.-]+\.[A-Za-z]{2,})?/g;
const PII_PATTERNS: ReadonlyArray<RegExp> = [
  /(?<!\d)1[3-9]\d{9}(?!\d)/g,
  /(?<!\d)\d{17}[\dXx](?!\d)/g,
  /(?<!\d)\d{16,19}(?!\d)/g,
];

function patternSpans(pattern: RegExp, text: string, replacement: string, priority = 1): Span[] {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  return [...text.matchAll(new RegExp(pattern.source, flags))].flatMap((match) =>
    match[0].length === 0 || match.index === undefined
      ? []
      : [{ start: match.index, end: match.index + match[0].length, replacement, priority }],
  );
}

function policySpans(policy: ContentPolicyRule, text: string): Span[] {
  const flags = policy.caseSensitive ? 'g' : 'gi';
  switch (policy.matchType) {
    case 'keyword':
      return policy.pattern.length === 0
        ? []
        : patternSpans(new RegExp(escapeRegExp(policy.pattern), flags), text, '[REDACTED]');
    case 'regex':
      return patternSpans(new RegExp(policy.pattern, flags), text, '[REDACTED]');
    case 'secret':
      return SECRET_RULES.flatMap((r) => patternSpans(r.pattern, text, r.replacement, r.priority));
    case 'pii': {
      const spans = PII_PATTERNS.flatMap((p) => patternSpans(p, text, '[REDACTED]'));
      for (const match of text.matchAll(EMAIL_PATTERN)) {
        if (match[1] !== undefined) {
          spans.push({
            start: match.index,
            end: match.index + match[0].length,
            replacement: '[REDACTED]',
            priority: 1,
          });
        }
      }
      return spans;
    }
  }
}

function applySpans(text: string, spans: Span[]): string {
  const merged: Span[] = [];
  for (const span of [...spans].sort((a, b) => a.start - b.start || b.end - a.end)) {
    const last = merged.at(-1);
    if (last !== undefined && span.start < last.end) {
      last.end = Math.max(last.end, span.end);
      if (span.priority >= last.priority) {
        last.replacement = span.replacement;
        last.priority = span.priority;
      }
    } else {
      merged.push({ ...span });
    }
  }
  let lastEnd = 0;
  const parts = merged.map(({ start, end, replacement }) => {
    const part = text.slice(lastEnd, start) + replacement;
    lastEnd = end;
    return part;
  });
  return parts.join('') + text.slice(lastEnd);
}

export function evaluateContentPolicy(input: {
  text: string;
  policies: ContentPolicyRule[];
  direction?: ContentPolicyDirection;
  agentId?: string | null;
}): ContentPolicyDecision {
  const matches = input.policies.flatMap((policy) => {
    if (!policy.enabled || (input.direction !== undefined && policy.direction !== input.direction))
      return [];
    if (policy.agentId !== null && policy.agentId !== input.agentId) return [];
    const spans = policySpans(policy, input.text);
    return spans.length === 0 ? [] : [{ policy, spans }];
  });
  if (matches.length === 0) {
    return {
      action: 'allow',
      text: input.text,
      policy: null,
      matchDigest: null,
      snippet: input.text.slice(0, SNIPPET_LENGTH),
    };
  }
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
