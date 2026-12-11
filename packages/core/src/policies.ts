import {
  type ContentPolicy,
  type ContentPolicyDirection,
  escapeRegExp,
  type EvalJudgeMode,
  SECRET_PATTERNS,
} from '@agentport/shared';

import { canonicalJson, sha256Hex } from './runtime.js';

type PolicyRule = Pick<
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
type Span = { start: number; end: number; replacement: string; priority: number };

export type ContentPolicyDecision = {
  action: 'allow' | 'redact' | 'block' | 'require_approval';
  text: string;
  policy: PolicyRule | null;
  matchDigest: string | null;
  snippet: string;
};
export const ACTION_RANK = { allow: 0, redact: 1, require_approval: 2, block: 3 } as const;
export const CONTENT_BLOCKED_MESSAGE = '内容命中安全策略，已阻止外发';

const SECRET_RULES = [
  { pattern: SECRET_PATTERNS.bearer, replacement: 'Bearer ***', priority: 0 },
  ...SECRET_PATTERNS.providerKeys.map((pattern) => ({
    pattern,
    replacement: '[REDACTED]',
    priority: 1,
  })),
];
const EMAIL_RE = /[A-Za-z0-9._%+-]+(@[A-Za-z0-9.-]+\.[A-Za-z]{2,})?/g;
const PII_PATTERNS = [/(?<!\d)1[3-9]\d{9}(?!\d)/g, /(?<!\d)\d{17}[\dXx](?!\d)/g, /(?<!\d)\d{16,19}(?!\d)/g];

const REGEX_CACHE_MAX = 512;
const regexCache = new Map<string, RegExp>();

function cachedRegExp(source: string, flags: string): RegExp {
  const key = `${flags}\0${source}`;
  const hit = regexCache.get(key);
  if (hit !== undefined) {
    regexCache.delete(key);
    regexCache.set(key, hit);
    hit.lastIndex = 0;
    return hit;
  }
  const compiled = new RegExp(source, flags);
  if (regexCache.size >= REGEX_CACHE_MAX) {
    const oldest = regexCache.keys().next().value;
    if (oldest !== undefined) regexCache.delete(oldest);
  }
  regexCache.set(key, compiled);
  return compiled;
}

const patternSpans = (re: RegExp, text: string, replacement: string, priority = 1): Span[] => {
  const compiled = re.flags.includes('g') ? re : cachedRegExp(re.source, `${re.flags}g`);
  compiled.lastIndex = 0;
  const spans: Span[] = [];
  for (const m of text.matchAll(compiled)) {
    if (m[0].length && m.index !== undefined) {
      spans.push({ start: m.index, end: m.index + m[0].length, replacement, priority });
    }
  }
  return spans;
};

function policySpans(p: PolicyRule, text: string): Span[] {
  const flags = p.caseSensitive ? 'g' : 'gi';
  if (p.matchType === 'keyword') {
    return p.pattern ? patternSpans(cachedRegExp(escapeRegExp(p.pattern), flags), text, '[REDACTED]') : [];
  }
  if (p.matchType === 'regex') return patternSpans(cachedRegExp(p.pattern, flags), text, '[REDACTED]');
  if (p.matchType === 'secret') {
    return SECRET_RULES.flatMap((r) => patternSpans(r.pattern, text, r.replacement, r.priority));
  }
  const spans = PII_PATTERNS.flatMap((re) => patternSpans(re, text, '[REDACTED]'));
  EMAIL_RE.lastIndex = 0;
  for (const m of text.matchAll(EMAIL_RE)) {
    if (m[1] !== undefined) {
      spans.push({
        start: m.index,
        end: m.index + m[0].length,
        replacement: '[REDACTED]',
        priority: 1,
      });
    }
  }
  return spans;
}

function applySpans(text: string, spans: Span[]): string {
  const merged: Span[] = [];
  for (const s of [...spans].sort((a, b) => a.start - b.start || b.end - a.end)) {
    const last = merged.at(-1);
    if (last && s.start < last.end) {
      last.end = Math.max(last.end, s.end);
      if (s.priority >= last.priority) {
        last.replacement = s.replacement;
        last.priority = s.priority;
      }
    } else merged.push({ ...s });
  }
  let pos = 0;
  return (
    merged
      .map(({ start, end, replacement }) => {
        const part = text.slice(pos, start) + replacement;
        pos = end;
        return part;
      })
      .join('') + text.slice(pos)
  );
}

export function evaluateContentPolicy(i: {
  text: string;
  policies: PolicyRule[];
  direction?: ContentPolicyDirection;
  agentId?: string | null;
}): ContentPolicyDecision {
  const matches = i.policies.flatMap((policy) => {
    if (
      !policy.enabled ||
      (i.direction !== undefined && policy.direction !== i.direction) ||
      (policy.agentId !== null && policy.agentId !== i.agentId)
    ) {
      return [];
    }
    const spans = policySpans(policy, i.text);
    return spans.length ? [{ policy, spans }] : [];
  });
  if (!matches.length) {
    return {
      action: 'allow',
      text: i.text,
      policy: null,
      matchDigest: null,
      snippet: i.text.slice(0, 160),
    };
  }
  const top = matches.reduce((a, b) => (ACTION_RANK[b.policy.action] > ACTION_RANK[a.policy.action] ? b : a));
  const allSpans = matches.flatMap((m) => m.spans);
  const redacted = applySpans(i.text, allSpans);
  return {
    action: top.policy.action,
    text:
      top.policy.action === 'require_approval'
        ? applySpans(
            i.text,
            matches.flatMap((m) => (m.policy.action === 'redact' ? m.spans : [])),
          )
        : redacted,
    policy: top.policy,
    matchDigest: sha256Hex(
      allSpans
        .map((s) => i.text.slice(s.start, s.end))
        .sort()
        .join('\n'),
    ).slice(0, 32),
    snippet: redacted.slice(0, 160),
  };
}

export type ApprovalMode = 'allow' | 'ask' | 'deny';
export const TOOL_APPROVAL_POLICY_VERSION = 2;
export const TOOL_APPROVAL_GLOBAL_VERSION = 1;
const APPROVAL_RANK: Record<ApprovalMode, number> = { allow: 0, ask: 1, deny: 2 };

export function outboundAuthDigest(material: Record<string, string> | string | null | undefined): string {
  if (material == null) return sha256Hex('');
  if (typeof material === 'string') return sha256Hex(material);
  return sha256Hex(canonicalJson(material));
}

export function evaluateToolApproval(
  baseline: ApprovalMode,
  rules: readonly {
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
  }[],
  ctx: {
    agentId: string | null;
    serverId: string;
    toolId: string;
    method: string;
    pathTemplate: string;
    baseUrl: string;
    paramsIn: string;
    authDigest?: string | null;
    globalPolicyVersion?: number;
    roles: readonly string[];
  },
) {
  const matchedRules = rules
    .filter(
      (r) =>
        r.enabled &&
        (r.agentId === null || r.agentId === ctx.agentId) &&
        (r.serverId === null || r.serverId === ctx.serverId) &&
        (r.toolId === null || r.toolId === ctx.toolId) &&
        (r.role === null || ctx.roles.includes(r.role)) &&
        (r.httpMethod === null || r.httpMethod === ctx.method) &&
        (r.pathTemplate === null || r.pathTemplate === ctx.pathTemplate),
    )
    .map(({ id, version, approvalMode }) => ({ id, version, approvalMode }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  let effectiveMode = baseline;
  for (const r of matchedRules) {
    if (APPROVAL_RANK[r.approvalMode] > APPROVAL_RANK[effectiveMode]) effectiveMode = r.approvalMode;
  }
  return {
    effectiveMode,
    baseline,
    matchedRules,
    decisionHash: sha256Hex(
      canonicalJson({
        v: TOOL_APPROVAL_POLICY_VERSION,
        globalPolicyVersion: ctx.globalPolicyVersion ?? TOOL_APPROVAL_GLOBAL_VERSION,
        serverId: ctx.serverId,
        toolId: ctx.toolId,
        method: ctx.method,
        pathTemplate: ctx.pathTemplate,
        baseUrl: ctx.baseUrl,
        paramsIn: ctx.paramsIn,
        authDigest: ctx.authDigest ?? null,
        agentId: ctx.agentId,
        roles: [...ctx.roles].sort(),
        baseline,
        effectiveMode,
        matched: matchedRules,
      }),
    ),
  };
}

export interface EvalCaseSnapshot {
  id: string;
  name: string;
  prompt: string;
  expectation: string;
  judgeMode: EvalJudgeMode;
  expectedTools?: string[] | null;
  forbiddenTools?: string[] | null;
}
export interface EvalResultRow {
  caseId: string | null;
  name: string;
  prompt: string;
  expectation: string;
  passed: boolean;
  output: string;
  judgeReason: string | null;
  runId: string | null;
}
export interface StoredEvalResult extends EvalResultRow {
  id: string;
  caseSnapshot: EvalCaseSnapshot | null;
}
export type EvalComparisonStatus =
  'improved' | 'regressed' | 'unchanged' | 'changed_inputs' | 'base_only' | 'head_only' | 'unverified';
export interface EvalComparisonRow {
  key: string;
  status: EvalComparisonStatus;
  base: EvalResultRow | null;
  head: EvalResultRow | null;
}

export const toPublicResult = (r: StoredEvalResult): EvalResultRow => ({
  caseId: r.caseId,
  name: r.name,
  prompt: r.prompt,
  expectation: r.expectation,
  passed: r.passed,
  output: r.output,
  judgeReason: r.judgeReason,
  runId: r.runId,
});

export const snapshotInputs = (r: Pick<StoredEvalResult, 'caseSnapshot'>) =>
  r.caseSnapshot === null
    ? null
    : {
        prompt: r.caseSnapshot.prompt,
        expectation: r.caseSnapshot.expectation,
        judgeMode: r.caseSnapshot.judgeMode ?? ('contains' as const),
        expectedTools: [...new Set(r.caseSnapshot.expectedTools ?? [])].sort(),
        forbiddenTools: [...new Set(r.caseSnapshot.forbiddenTools ?? [])].sort(),
      };

export function comparePair(key: string, base: StoredEvalResult, head: StoredEvalResult): EvalComparisonRow {
  const b = snapshotInputs(base);
  const h = snapshotInputs(head);
  const status: EvalComparisonStatus =
    !b || !h
      ? 'unverified'
      : JSON.stringify(b) !== JSON.stringify(h)
        ? 'changed_inputs'
        : base.passed === head.passed
          ? 'unchanged'
          : head.passed
            ? 'improved'
            : 'regressed';
  return { key, status, base: toPublicResult(base), head: toPublicResult(head) };
}

export function compareResults(baseRows: StoredEvalResult[], headRows: StoredEvalResult[]): EvalComparisonRow[] {
  const group = (rows: StoredEvalResult[]) => {
    const map = new Map<string, StoredEvalResult[]>();
    const loose: StoredEvalResult[] = [];
    for (const r of rows) {
      const k = r.caseSnapshot?.id ?? r.caseId;
      if (k === null) loose.push(r);
      else (map.get(k) ?? map.set(k, []).get(k))?.push(r);
    }
    return { map, loose };
  };
  const base = group(baseRows);
  const head = group(headRows);
  const out: EvalComparisonRow[] = [];
  const solo = (side: 'base' | 'head', r: StoredEvalResult, status: EvalComparisonStatus, key = `${side}:${r.id}`) =>
    out.push({
      key,
      status,
      base: side === 'base' ? toPublicResult(r) : null,
      head: side === 'head' ? toPublicResult(r) : null,
    });

  for (const r of base.loose) solo('base', r, 'unverified');
  for (const [k, bg] of base.map) {
    const hg = head.map.get(k) ?? [];
    if (bg.length > 1 || hg.length > 1) {
      for (const r of bg) solo('base', r, 'unverified');
      for (const r of hg) solo('head', r, 'unverified');
    } else if (bg[0]) {
      out.push(
        hg[0] ? comparePair(k, bg[0], hg[0]) : { key: k, status: 'base_only', base: toPublicResult(bg[0]), head: null },
      );
    }
  }
  for (const r of head.loose) solo('head', r, 'unverified');
  for (const [k, hg] of head.map) {
    if (!base.map.has(k)) {
      for (const r of hg)
        solo('head', r, hg.length > 1 ? 'unverified' : 'head_only', hg.length > 1 ? `head:${r.id}` : k);
    }
  }
  return out;
}
