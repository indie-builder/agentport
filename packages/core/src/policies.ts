import * as S from '@agentport/shared';
import { LRUCache } from 'lru-cache';

import { canonicalJson, sha256Hex } from './runtime.js';

type PolicyRule = Omit<S.ContentPolicy, 'createdAt' | 'updatedAt' | 'description'>;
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
  { pattern: S.SECRET_PATTERNS.bearer, replacement: 'Bearer ***', priority: 0 },
  ...S.SECRET_PATTERNS.providerKeys.map((pattern) => ({ pattern, replacement: '[REDACTED]', priority: 1 })),
];
const EMAIL_RE = /[A-Za-z0-9._%+-]+(@[A-Za-z0-9.-]+\.[A-Za-z]{2,})?/g;
const PII_PATTERNS = [/(?<!\d)1[3-9]\d{9}(?!\d)/g, /(?<!\d)\d{17}[\dXx](?!\d)/g, /(?<!\d)\d{16,19}(?!\d)/g];
const regexCache = new LRUCache<string, RegExp>({ max: 512 });

function cachedRegExp(source: string, flags: string): RegExp {
  const key = `${flags}\0${source}`;
  const compiled = regexCache.get(key) ?? new RegExp(source, flags);
  regexCache.set(key, compiled);
  compiled.lastIndex = 0;
  return compiled;
}
function patternSpans(re: RegExp, text: string, replacement = '[REDACTED]', priority = 1): Span[] {
  const compiled = re.flags.includes('g') ? re : cachedRegExp(re.source, `${re.flags}g`);
  compiled.lastIndex = 0;
  return [...text.matchAll(compiled)].flatMap((m) =>
    m[0].length && m.index !== undefined ? [{ start: m.index, end: m.index + m[0].length, replacement, priority }] : [],
  );
}
function policySpans(p: PolicyRule, text: string): Span[] {
  const flags = p.caseSensitive ? 'g' : 'gi';
  if (p.matchType === 'keyword')
    return p.pattern ? patternSpans(cachedRegExp(S.escapeRegExp(p.pattern), flags), text) : [];
  if (p.matchType === 'regex') return patternSpans(cachedRegExp(p.pattern, flags), text);
  if (p.matchType === 'secret')
    return SECRET_RULES.flatMap((r) => patternSpans(r.pattern, text, r.replacement, r.priority));
  EMAIL_RE.lastIndex = 0;
  return [
    ...PII_PATTERNS.flatMap((re) => patternSpans(re, text)),
    ...[...text.matchAll(EMAIL_RE)].flatMap((m) =>
      m[1] !== undefined
        ? [{ start: m.index, end: m.index + m[0].length, replacement: '[REDACTED]', priority: 1 }]
        : [],
    ),
  ];
}
function applySpans(text: string, spans: Span[]): string {
  const merged: Span[] = [];
  for (const s of [...spans].sort((a, b) => a.start - b.start || b.end - a.end)) {
    const last = merged.at(-1);
    if (last && s.start < last.end) {
      last.end = Math.max(last.end, s.end);
      if (s.priority >= last.priority) Object.assign(last, { replacement: s.replacement, priority: s.priority });
    } else merged.push({ ...s });
  }
  let pos = 0;
  const out = merged.map(({ start, end, replacement }) => {
    const p = text.slice(pos, start) + replacement;
    pos = end;
    return p;
  });
  return out.join('') + text.slice(pos);
}

export function evaluateContentPolicy(i: {
  text: string;
  policies: PolicyRule[];
  direction?: S.ContentPolicyDirection;
  agentId?: string | null;
}): ContentPolicyDecision {
  const matches = i.policies.flatMap((policy) => {
    if (
      !policy.enabled ||
      (i.direction !== undefined && policy.direction !== i.direction) ||
      (policy.agentId !== null && policy.agentId !== i.agentId)
    )
      return [];
    const spans = policySpans(policy, i.text);
    return spans.length ? [{ policy, spans }] : [];
  });
  if (!matches.length)
    return { action: 'allow', text: i.text, policy: null, matchDigest: null, snippet: i.text.slice(0, 160) };
  const top = matches.reduce((a, b) => (ACTION_RANK[b.policy.action] > ACTION_RANK[a.policy.action] ? b : a));
  const allSpans = matches.flatMap((m) => m.spans);
  const redacted = applySpans(i.text, allSpans);
  const redactOnly =
    top.policy.action === 'require_approval'
      ? matches.flatMap((m) => (m.policy.action === 'redact' ? m.spans : []))
      : null;
  const digestSrc = allSpans
    .map((s) => i.text.slice(s.start, s.end))
    .sort()
    .join('\n');
  return {
    action: top.policy.action,
    text: redactOnly ? applySpans(i.text, redactOnly) : redacted,
    policy: top.policy,
    matchDigest: sha256Hex(digestSrc).slice(0, 32),
    snippet: redacted.slice(0, 160),
  };
}

type ApprovalMode = 'allow' | 'ask' | 'deny';
const APPROVAL_RANK: Record<ApprovalMode, number> = { allow: 0, ask: 1, deny: 2 };
export const outboundAuthDigest = (material: Record<string, string> | string | null | undefined): string =>
  sha256Hex(material == null ? '' : typeof material === 'string' ? material : canonicalJson(material));

export function evaluateToolApproval(
  baseline: ApprovalMode,
  rules: readonly ({ id: string; version: number; approvalMode: ApprovalMode; enabled: boolean } & Record<
    'agentId' | 'serverId' | 'toolId' | 'role' | 'httpMethod' | 'pathTemplate',
    string | null
  >)[],
  ctx: Record<'serverId' | 'toolId' | 'method' | 'pathTemplate' | 'baseUrl' | 'paramsIn', string> & {
    agentId: string | null;
    authDigest?: string | null;
    globalPolicyVersion?: number;
    roles: readonly string[];
  },
) {
  const matchedRules = rules
    .filter(
      (r) =>
        r.enabled &&
        (['agentId', 'serverId', 'toolId', 'pathTemplate'] as const).every((k) => r[k] === null || r[k] === ctx[k]) &&
        (r.role === null || ctx.roles.includes(r.role)) &&
        (r.httpMethod === null || r.httpMethod === ctx.method),
    )
    .map(({ id, version, approvalMode }) => ({ id, version, approvalMode }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const effectiveMode = matchedRules.reduce<ApprovalMode>(
    (acc, r) => (APPROVAL_RANK[r.approvalMode] > APPROVAL_RANK[acc] ? r.approvalMode : acc),
    baseline,
  );
  const { serverId, toolId, method, pathTemplate, baseUrl, paramsIn, agentId } = ctx;
  const payload = {
    v: 2,
    globalPolicyVersion: ctx.globalPolicyVersion ?? 1,
    serverId,
    toolId,
    method,
    pathTemplate,
    baseUrl,
    paramsIn,
    authDigest: ctx.authDigest ?? null,
    agentId,
    roles: [...ctx.roles].sort(),
    baseline,
    effectiveMode,
    matched: matchedRules,
  };
  return { effectiveMode, baseline, matchedRules, decisionHash: sha256Hex(canonicalJson(payload)) };
}

export type EvalCaseSnapshot = Record<'id' | 'name' | 'prompt' | 'expectation', string> & {
  judgeMode: S.EvalJudgeMode;
  expectedTools?: string[] | null;
  forbiddenTools?: string[] | null;
};
export type EvalComparisonRow = S.EvalComparison['rows'][number];
export type EvalComparisonStatus = EvalComparisonRow['status'];
export type EvalResultRow = NonNullable<EvalComparisonRow['base']>;
export type StoredEvalResult = EvalResultRow & { id: string; caseSnapshot: EvalCaseSnapshot | null };
export const toPublicResult = ({ id: _id, caseSnapshot: _snap, ...rest }: StoredEvalResult): EvalResultRow => rest;

const snapKey = (s: EvalCaseSnapshot | null) =>
  s &&
  JSON.stringify({
    prompt: s.prompt,
    expectation: s.expectation,
    judgeMode: s.judgeMode ?? 'contains',
    expectedTools: [...new Set(s.expectedTools ?? [])].sort(),
    forbiddenTools: [...new Set(s.forbiddenTools ?? [])].sort(),
  });

export function compareResults(baseRows: StoredEvalResult[], headRows: StoredEvalResult[]): EvalComparisonRow[] {
  const group = (rows: StoredEvalResult[]) => {
    const [map, loose] = [new Map<string, StoredEvalResult[]>(), [] as StoredEvalResult[]];
    for (const r of rows) {
      const k = r.caseSnapshot?.id ?? r.caseId;
      if (k === null) loose.push(r);
      else (map.get(k) ?? map.set(k, []).get(k))?.push(r);
    }
    return { map, loose };
  };
  const [base, head] = [group(baseRows), group(headRows)];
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
      const [b, h] = [bg[0], hg[0]];
      if (!h) {
        solo('base', b, 'base_only', k);
        continue;
      }
      const [bi, hi] = [snapKey(b.caseSnapshot), snapKey(h.caseSnapshot)];
      const status: EvalComparisonStatus =
        !bi || !hi
          ? 'unverified'
          : bi !== hi
            ? 'changed_inputs'
            : b.passed === h.passed
              ? 'unchanged'
              : h.passed
                ? 'improved'
                : 'regressed';
      out.push({ key: k, status, base: toPublicResult(b), head: toPublicResult(h) });
    }
  }
  for (const r of head.loose) solo('head', r, 'unverified');
  for (const [k, hg] of head.map) {
    if (!base.map.has(k))
      for (const r of hg)
        solo('head', r, hg.length > 1 ? 'unverified' : 'head_only', hg.length > 1 ? `head:${r.id}` : k);
  }
  return out;
}
